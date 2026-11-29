package ar.tacometro;

import android.app.Activity;
import android.content.Context;
import android.graphics.ImageFormat;
import android.graphics.Matrix;
import android.graphics.SurfaceTexture;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CameraMetadata;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.CaptureResult;
import android.hardware.camera2.TotalCaptureResult;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Range;
import android.util.Size;
import android.view.Surface;
import android.view.TextureView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;

/**
 * Cámara trasera con control manual: cuadros por segundo exactos (cada cuadro es un
 * «destello» del estroboscopio), exposición corta (congela el giro), ISO y linterna.
 * De cada cuadro se toma la zona elegida (cuadrado) reducida a 128×128 en escala de
 * grises, con la marca de tiempo del sensor (exacta), y se pasa a la página.
 */
class CamCtl {
    interface Emitter { void emit(String ev, String json); }

    static final int OUT = 128;

    final Activity act;
    final TextureView tex;
    final Emitter em;
    final CameraManager mgr;
    final HandlerThread thr;
    final Handler h;

    // características (se leen una vez)
    boolean inited = false;
    String camId, flashId;
    int orient = 90, hwLevel = 0;
    boolean manual = false, hasFlash = false, afVideo = false, afPicture = false;
    Size prev, ana;
    long minFrameNs = 33_333_333L, maxFrameNs = 200_000_000L;
    Range<Long> expR;
    Range<Integer> isoR;
    Range<Integer>[] aeR;
    String initError = null;

    // estado
    CameraDevice dev;
    CameraCaptureSession ses;
    ImageReader reader;
    Surface prevSurf;
    volatile boolean wantOpen = false, texAvailable = false;
    int retries = 0;
    int gen = 0;            // solo se toca en el hilo de la cámara
    boolean opening = false;

    // configuración pedida por la página
    volatile double fps = 30, expMs = 1, iso = 800;
    volatile boolean torch = true, manualExp = true;
    volatile double roiX = 0.5, roiY = 0.5, roiS = 0.5;
    volatile int roiVer = 1;
    volatile int cfgVer = 0;

    // tabla de muestreo de la zona
    int[] lut;
    int lutVer = -1, lutW, lutH, lutRs, lutPs, lutLim;

    final ArrayDeque<byte[]> q = new ArrayDeque<>();

    // estadísticas
    volatile long resExp, resDur;
    volatile int resIso, resFlash = -1;
    volatile long resSkew = 0;
    long statT0 = 0;
    int statN = 0;
    long firstTs = 0, lastTs = 0;

    CamCtl(Activity a, TextureView t, Emitter e) {
        act = a;
        tex = t;
        em = e;
        mgr = (CameraManager) a.getSystemService(Context.CAMERA_SERVICE);
        thr = new HandlerThread("camara");
        thr.start();
        h = new Handler(thr.getLooper());
        tex.setSurfaceTextureListener(new TextureView.SurfaceTextureListener() {
            @Override
            public void onSurfaceTextureAvailable(SurfaceTexture st, int w, int hh) {
                texAvailable = true;
                updateTransform();
                if (wantOpen) h.post(CamCtl.this::doOpen);
            }

            @Override
            public void onSurfaceTextureSizeChanged(SurfaceTexture st, int w, int hh) {
                if (prev != null) st.setDefaultBufferSize(prev.getWidth(), prev.getHeight());
                updateTransform();
            }

            @Override
            public boolean onSurfaceTextureDestroyed(SurfaceTexture st) {
                texAvailable = false;
                return true;
            }

            @Override
            public void onSurfaceTextureUpdated(SurfaceTexture st) { }
        });
    }

    void quit() {
        thr.quitSafely();
    }

    // ---------------- características ----------------
    @SuppressWarnings("unchecked")
    synchronized void init() {
        if (inited) return;
        inited = true;
        try {
            String back = null;
            long bestArea = -1;
            for (String id : mgr.getCameraIdList()) {
                CameraCharacteristics c = mgr.getCameraCharacteristics(id);
                Integer f = c.get(CameraCharacteristics.LENS_FACING);
                Boolean fl = c.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
                if (f == null || f != CameraCharacteristics.LENS_FACING_BACK) continue;
                if (flashId == null && fl != null && fl) flashId = id;
                // la cámara principal: compatible y con el sensor más grande (no la macro de 2 MP)
                int[] cp = c.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES);
                boolean bc = false;
                if (cp != null) for (int x : cp) if (x == CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_BACKWARD_COMPATIBLE) bc = true;
                if (!bc) continue;
                Size pa = c.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE);
                long area = pa == null ? 0 : (long) pa.getWidth() * pa.getHeight();
                if (area > bestArea || (area == bestArea && "0".equals(id))) { bestArea = area; back = id; }
            }
            if (back == null) {
                String[] ids = mgr.getCameraIdList();
                if (ids.length == 0) { initError = "No hay cámara"; return; }
                back = ids[0];
            }
            camId = back;
            CameraCharacteristics ch = mgr.getCameraCharacteristics(camId);
            Integer so = ch.get(CameraCharacteristics.SENSOR_ORIENTATION);
            orient = so == null ? 90 : so;
            Integer lv = ch.get(CameraCharacteristics.INFO_SUPPORTED_HARDWARE_LEVEL);
            hwLevel = lv == null ? 0 : lv;
            Boolean fl = ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE);
            hasFlash = fl != null && fl;
            if (flashId == null && hasFlash) flashId = camId;
            int[] caps = ch.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES);
            boolean man = false;
            if (caps != null) for (int c : caps) if (c == CameraMetadata.REQUEST_AVAILABLE_CAPABILITIES_MANUAL_SENSOR) man = true;
            expR = ch.get(CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE);
            isoR = ch.get(CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE);
            manual = man && hwLevel != CameraMetadata.INFO_SUPPORTED_HARDWARE_LEVEL_LEGACY && expR != null && isoR != null;
            aeR = ch.get(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES);
            Long mfd = ch.get(CameraCharacteristics.SENSOR_INFO_MAX_FRAME_DURATION);
            if (mfd != null && mfd > 0) maxFrameNs = Math.min(mfd, 1_000_000_000L);
            int[] af = ch.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES);
            if (af != null) for (int m : af) {
                if (m == CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO) afVideo = true;
                if (m == CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE) afPicture = true;
            }

            StreamConfigurationMap map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
            if (map == null) { initError = "Cámara sin configuraciones"; return; }
            Size[] ys = map.getOutputSizes(ImageFormat.YUV_420_888);
            Size[] ps = map.getOutputSizes(SurfaceTexture.class);
            if (ys == null || ys.length == 0 || ps == null || ps.length == 0) { initError = "Cámara sin tamaños"; return; }
            // análisis: 4:3 cerca de 640×480, el que permita más cuadros por segundo
            ana = null;
            long anaDur = Long.MAX_VALUE;
            for (Size s : ys) {
                if (!is43(s) || s.getWidth() < 320 || s.getWidth() > 1280) continue;
                long d = map.getOutputMinFrameDuration(ImageFormat.YUV_420_888, s);
                if (ana == null || d < anaDur - 1_000_000L || (Math.abs(d - anaDur) <= 1_000_000L && Math.abs(s.getWidth() - 640) < Math.abs(ana.getWidth() - 640))) {
                    ana = s;
                    anaDur = d;
                }
            }
            if (ana == null) {
                for (Size s : ys) if (ana == null || Math.abs(s.getWidth() - 640) < Math.abs(ana.getWidth() - 640)) ana = s;
                anaDur = map.getOutputMinFrameDuration(ImageFormat.YUV_420_888, ana);
            }
            // vista previa: misma forma, lo más nítida posible sin pasar 1440 de ancho
            prev = null;
            double ar = (double) ana.getWidth() / ana.getHeight();
            for (Size s : ps) {
                double a2 = (double) s.getWidth() / s.getHeight();
                if (Math.abs(a2 - ar) > 0.02 || s.getWidth() > 1440) continue;
                long d = map.getOutputMinFrameDuration(SurfaceTexture.class, s);
                if (anaDur > 0 && d > anaDur + 1_000_000L) continue; // que no limite los cuadros por segundo
                if (prev == null || s.getWidth() > prev.getWidth()) prev = s;
            }
            if (prev == null) prev = ana;
            long md = anaDur == Long.MAX_VALUE ? 0 : anaDur;
            minFrameNs = md > 0 ? md : 33_333_333L;
            if (minFrameNs < 16_666_666L) minFrameNs = 16_666_666L; // como mucho 60 cuadros/s
        } catch (Exception e) {
            initError = "No se pudo leer la cámara: " + e.getMessage();
        }
    }

    static boolean is43(Size s) {
        return Math.abs(s.getWidth() * 3 - s.getHeight() * 4) <= 8;
    }

    String cameraIdWithFlash() {
        init();
        return flashId;
    }

    boolean swapped() {
        return orient % 180 != 0;
    }

    String infoJson() {
        init();
        try {
            JSONObject o = new JSONObject();
            o.put("ok", initError == null);
            if (initError != null) o.put("error", initError);
            o.put("manual", manual);
            o.put("torch", hasFlash);
            o.put("strobe", flashId != null);
            o.put("fpsMax", minFrameNs > 0 ? 1e9 / minFrameNs : 30);
            o.put("fpsMin", maxFrameNs > 0 ? Math.max(1, 1e9 / maxFrameNs) : 5);
            if (expR != null) { o.put("expMin", expR.getLower() / 1e6); o.put("expMax", expR.getUpper() / 1e6); }
            if (isoR != null) { o.put("isoMin", isoR.getLower()); o.put("isoMax", isoR.getUpper()); }
            JSONArray rr = new JSONArray();
            if (aeR != null) for (Range<Integer> r : aeR) rr.put(new JSONArray().put(r.getLower()).put(r.getUpper()));
            o.put("ranges", rr);
            if (ana != null) {
                o.put("w", swapped() ? ana.getHeight() : ana.getWidth());
                o.put("h", swapped() ? ana.getWidth() : ana.getHeight());
                o.put("anaW", ana.getWidth());
                o.put("anaH", ana.getHeight());
            }
            if (prev != null) { o.put("prevW", prev.getWidth()); o.put("prevH", prev.getHeight()); }
            o.put("orient", orient);
            o.put("camId", camId);
            o.put("level", hwLevel);
            o.put("model", Build.MANUFACTURER + " " + Build.MODEL);
            o.put("android", Build.VERSION.SDK_INT);
            return o.toString();
        } catch (Exception e) {
            return "{\"ok\":false,\"error\":\"info\"}";
        }
    }

    // ---------------- abrir / cerrar ----------------
    void parseCfg(String json) {
        try {
            JSONObject o = new JSONObject(json);
            if (o.has("fps")) fps = o.getDouble("fps");
            if (o.has("expMs")) expMs = o.getDouble("expMs");
            if (o.has("iso")) iso = o.getDouble("iso");
            if (o.has("torch")) torch = o.getBoolean("torch");
            if (o.has("manualExp")) manualExp = o.getBoolean("manualExp");
            if (o.has("roi")) {
                JSONObject r = o.getJSONObject("roi");
                roiX = r.getDouble("x");
                roiY = r.getDouble("y");
                roiS = r.getDouble("s");
                roiVer++;
            }
            cfgVer++;
        } catch (Exception ignored) { }
    }

    boolean isOpen() {
        return wantOpen || dev != null;
    }

    void open(String cfg) {
        parseCfg(cfg);
        wantOpen = true;
        retries = 0;
        h.post(() -> {
            if (dev != null && ses != null) { applyRequest(); em.emit("opened", infoJson()); return; }
            doOpen();
        });
    }

    void doOpen() {
        if (!wantOpen || dev != null || opening) return;
        init();
        if (initError != null) { em.emit("error", err("init", initError)); wantOpen = false; return; }
        try {
            if (reader != null) reader.close();
            reader = ImageReader.newInstance(ana.getWidth(), ana.getHeight(), ImageFormat.YUV_420_888, 6);
            reader.setOnImageAvailableListener(this::onImage, h);
            synchronized (q) { q.clear(); }
            prevJpeg = null;
            statT0 = 0;
            opening = true;
            final int g = ++gen;
            mgr.openCamera(camId, new CameraDevice.StateCallback() {
                @Override
                public void onOpened(CameraDevice d) {
                    opening = false;
                    if (!wantOpen || g != gen) { d.close(); return; }
                    dev = d;
                    createSession(g);
                }

                @Override
                public void onDisconnected(CameraDevice d) {
                    opening = false;
                    d.close();
                    if (dev == d) { dev = null; ses = null; }
                    if (g != gen) return;
                    if (wantOpen) em.emit("error", err("disc", "Otra app tomó la cámara"));
                    wantOpen = false;
                }

                @Override
                public void onError(CameraDevice d, int e) {
                    opening = false;
                    d.close();
                    if (dev == d) { dev = null; ses = null; }
                    if (g != gen) return;
                    // recién cerrada (por el flash u otra toma): reintentar un poco después
                    if (wantOpen && retries < 4 && (e == ERROR_CAMERA_IN_USE || e == ERROR_MAX_CAMERAS_IN_USE)) {
                        retries++;
                        h.postDelayed(CamCtl.this::doOpen, 350);
                        return;
                    }
                    if (wantOpen) em.emit("error", err("cam" + e, "Error de cámara " + e));
                    wantOpen = false;
                }
            }, h);
        } catch (SecurityException se) {
            opening = false;
            wantOpen = false;
            em.emit("error", err("perm", "Sin permiso de cámara"));
        } catch (CameraAccessException ce) {
            opening = false;
            if (wantOpen && retries < 4) { retries++; h.postDelayed(this::doOpen, 350); return; }
            wantOpen = false;
            em.emit("error", err("access", "No se pudo abrir la cámara: " + ce.getMessage()));
        } catch (Exception ex) {
            opening = false;
            wantOpen = false;
            em.emit("error", err("open", "No se pudo abrir la cámara: " + ex.getMessage()));
        }
    }

    @SuppressWarnings("deprecation")
    void createSession(final int g) {
        try {
            // una sola salida: de cada foto sale el análisis Y la vista previa (JPEG) que dibuja
            // la página. Así la imagen se ve sí o sí, sin depender de capas de pantalla.
            dev.createCaptureSession(Arrays.asList(reader.getSurface()), new CameraCaptureSession.StateCallback() {
                @Override
                public void onConfigured(CameraCaptureSession s) {
                    if (dev == null || !wantOpen || g != gen) { s.close(); return; }
                    ses = s;
                    applyRequest();
                    updateTransform();
                    em.emit("opened", infoJson());
                }

                @Override
                public void onConfigureFailed(CameraCaptureSession s) {
                    try { s.close(); } catch (Exception ignored) { }
                    if (g != gen) return;
                    try { if (dev != null) dev.close(); } catch (Exception ignored) { }
                    dev = null;
                    wantOpen = false;
                    em.emit("error", err("session", "La cámara no aceptó la configuración"));
                }
            }, h);
        } catch (Exception e) {
            em.emit("error", err("session", "No se pudo configurar la cámara: " + e.getMessage()));
        }
    }

    void close() {
        wantOpen = false;
        h.post(() -> {
            gen++;
            opening = false;
            try { if (ses != null) { ses.stopRepeating(); ses.abortCaptures(); } } catch (Exception ignored) { }
            try { if (ses != null) ses.close(); } catch (Exception ignored) { }
            ses = null;
            try { if (dev != null) dev.close(); } catch (Exception ignored) { }
            dev = null;
            try { if (reader != null) reader.close(); } catch (Exception ignored) { }
            reader = null;
            try { if (prevSurf != null) prevSurf.release(); } catch (Exception ignored) { }
            prevSurf = null;
            synchronized (q) { q.clear(); }
        });
    }

    void configure(String cfg) {
        parseCfg(cfg);
        h.post(this::applyRequest);
    }

    void setRoi(double x, double y, double s) {
        roiX = x;
        roiY = y;
        roiS = s;
        roiVer++;
    }

    Range<Integer> bestRange(double f) {
        if (aeR == null || aeR.length == 0) return null;
        Range<Integer> best = null;
        double bs = 1e9;
        for (Range<Integer> r : aeR) {
            // preferir rangos fijos (mínimo = máximo) que coincidan con lo pedido
            double sc = Math.abs(r.getUpper() - f) * 10 + (r.getUpper() - r.getLower());
            if (sc < bs) { bs = sc; best = r; }
        }
        return best;
    }

    /** el rango más amplio que incluye estos cuadros/s (p. ej. [15,30]) */
    Range<Integer> rangeCovering(double f) {
        if (aeR == null) return null;
        Range<Integer> best = null;
        for (Range<Integer> r : aeR) {
            if (r.getUpper() + 0.5 < f || r.getLower() - 0.5 > f) continue;
            if (best == null || (r.getUpper() - r.getLower()) > (best.getUpper() - best.getLower())) best = r;
        }
        return best;
    }

    void applyRequest() {
        if (dev == null || ses == null || reader == null) return;
        try {
            CaptureRequest.Builder b = dev.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            b.addTarget(reader.getSurface());
            b.set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO);
            if (afVideo) b.set(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_VIDEO);
            else if (afPicture) b.set(CaptureRequest.CONTROL_AF_MODE, CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            b.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_OFF);
            b.set(CaptureRequest.CONTROL_AE_ANTIBANDING_MODE, CameraMetadata.CONTROL_AE_ANTIBANDING_MODE_OFF);
            // sin reducción de ruido ni realce: algunos procesadores mezclan fotos seguidas
            // y borronean lo que gira
            b.set(CaptureRequest.NOISE_REDUCTION_MODE, CameraMetadata.NOISE_REDUCTION_MODE_OFF);
            b.set(CaptureRequest.EDGE_MODE, CameraMetadata.EDGE_MODE_OFF);
            long frameNs = (long) (1e9 / Math.max(1, fps));
            frameNs = Math.max(minFrameNs, Math.min(maxFrameNs, frameNs));
            if (manual && manualExp) {
                b.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_OFF);
                b.set(CaptureRequest.SENSOR_FRAME_DURATION, frameNs);
                long e = (long) (expMs * 1e6);
                e = Math.min(e, (long) (frameNs * 0.9));
                e = Math.max(expR.getLower(), Math.min(expR.getUpper(), e));
                b.set(CaptureRequest.SENSOR_EXPOSURE_TIME, e);
                int s = (int) Math.round(iso);
                s = Math.max(isoR.getLower(), Math.min(isoR.getUpper(), s));
                b.set(CaptureRequest.SENSOR_SENSITIVITY, s);
                // algunos MediaTek eligen el modo del sensor según este rango aun en manual
                Range<Integer> rc = rangeCovering(1e9 / frameNs);
                if (rc != null) b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, rc);
            } else {
                b.set(CaptureRequest.CONTROL_AE_MODE, CameraMetadata.CONTROL_AE_MODE_ON);
                Range<Integer> r = bestRange(fps);
                if (r != null) b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, r);
            }
            b.set(CaptureRequest.FLASH_MODE, torch && hasFlash ? CameraMetadata.FLASH_MODE_TORCH : CameraMetadata.FLASH_MODE_OFF);
            ses.setRepeatingRequest(b.build(), new CameraCaptureSession.CaptureCallback() {
                @Override
                public void onCaptureCompleted(CameraCaptureSession s, CaptureRequest r, TotalCaptureResult res) {
                    Long ex = res.get(CaptureResult.SENSOR_EXPOSURE_TIME);
                    Long du = res.get(CaptureResult.SENSOR_FRAME_DURATION);
                    Integer is = res.get(CaptureResult.SENSOR_SENSITIVITY);
                    Integer fs = res.get(CaptureResult.FLASH_STATE);
                    Long sk = res.get(CaptureResult.SENSOR_ROLLING_SHUTTER_SKEW);
                    if (sk != null) resSkew = sk;
                    if (ex != null) resExp = ex;
                    if (du != null) resDur = du;
                    if (is != null) resIso = is;
                    if (fs != null) resFlash = fs;
                }
            }, h);
        } catch (Exception e) {
            em.emit("warn", err("request", "Ajuste de cámara rechazado: " + e.getMessage()));
        }
    }

    // ---------------- cuadros ----------------
    void buildLut(int w, int hh, int rs, int ps, int lim) {
        double Dw = swapped() ? hh : w, Dh = swapped() ? w : hh;
        double side = Math.max(16, roiS * Math.min(Dw, Dh));
        double x0 = Math.max(0, Math.min(Dw - side, roiX * Dw - side / 2));
        double y0 = Math.max(0, Math.min(Dh - side, roiY * Dh - side / 2));
        int[] L = new int[OUT * OUT * 4];
        double[] sub = {0.25, 0.25, 0.75, 0.25, 0.25, 0.75, 0.75, 0.75};
        double st = side / OUT;
        for (int oy = 0; oy < OUT; oy++) {
            for (int ox = 0; ox < OUT; ox++) {
                for (int k = 0; k < 4; k++) {
                    double dx = x0 + (ox + sub[2 * k]) * st;
                    double dy = y0 + (oy + sub[2 * k + 1]) * st;
                    int sx, sy;
                    switch (orient) {
                        case 90: sx = (int) dy; sy = (int) (hh - 1 - dx); break;
                        case 180: sx = (int) (w - 1 - dx); sy = (int) (hh - 1 - dy); break;
                        case 270: sx = (int) (w - 1 - dy); sy = (int) dx; break;
                        default: sx = (int) dx; sy = (int) dy; break;
                    }
                    sx = Math.max(0, Math.min(w - 1, sx));
                    sy = Math.max(0, Math.min(hh - 1, sy));
                    L[(oy * OUT + ox) * 4 + k] = Math.min(lim - 1, sy * rs + sx * ps);
                }
            }
        }
        lut = L;
        lutW = w; lutH = hh; lutRs = rs; lutPs = ps;
    }

    void onImage(ImageReader r) {
        Image im = null;
        try {
            im = r.acquireNextImage();
            if (im == null) return;
            long ts = im.getTimestamp();
            Image.Plane p = im.getPlanes()[0];
            ByteBuffer bb = p.getBuffer();
            int rs = p.getRowStride(), ps = p.getPixelStride();
            int w = im.getWidth(), hh = im.getHeight();
            int ver = roiVer;
            int lim = bb.limit();
            if (lut == null || ver != lutVer || w != lutW || hh != lutH || rs != lutRs || ps != lutPs || lim != lutLim) {
                buildLut(w, hh, rs, ps, lim);
                lutVer = ver;
                lutLim = lim;
            }
            int[] L = lut;
            byte[] out = new byte[8 + OUT * OUT];
            long bits = Double.doubleToLongBits(ts / 1e9);
            for (int k = 0; k < 8; k++) out[k] = (byte) (bits >>> (8 * k));
            for (int i = 0, j = 0; i < OUT * OUT; i++, j += 4) {
                int a = L[j], b = L[j + 1], c = L[j + 2], d = L[j + 3];
                int s = (bb.get(a) & 255) + (bb.get(b) & 255) + (bb.get(c) & 255) + (bb.get(d) & 255);
                out[8 + i] = (byte) ((s + 2) >> 2);
            }
            synchronized (q) {
                q.addLast(out);
                while (q.size() > 300) q.pollFirst();
            }
            makePreview(im);
            // estadísticas cada ~1 s
            long now = SystemClock.elapsedRealtime();
            if (statT0 == 0) { statT0 = now; statN = 0; firstTs = ts; }
            statN++;
            lastTs = ts;
            if (now - statT0 >= 1000) {
                double fpsReal = statN > 1 ? (statN - 1) / ((lastTs - firstTs) / 1e9) : 0;
                JSONObject o = new JSONObject();
                o.put("fps", fpsReal);
                o.put("expMs", resExp / 1e6);
                o.put("frameMs", resDur / 1e6);
                o.put("iso", resIso);
                o.put("flash", resFlash);
                o.put("skewMs", resSkew / 1e6);
                em.emit("stat", o.toString());
                statT0 = now;
                statN = 0;
                firstTs = ts;
            }
        } catch (Exception ex) {
            android.util.Log.w("Tacometro", "onImage", ex);
        } finally {
            if (im != null) im.close();
        }
    }

    // ---------- vista previa: JPEG de la foto completa, ~12 por segundo ----------
    volatile String prevJpeg = null;
    volatile int prevSeq = 0;
    int prevTaken = 0;
    long prevLastMs = 0;
    byte[] nv21;

    void makePreview(Image im) {
        long now = SystemClock.elapsedRealtime();
        if (now - prevLastMs < 80) return;
        prevLastMs = now;
        try {
            int w = im.getWidth(), hh = im.getHeight();
            Image.Plane[] pl = im.getPlanes();
            int ySize = w * hh;
            if (nv21 == null || nv21.length != ySize + ySize / 2) nv21 = new byte[ySize + ySize / 2];
            ByteBuffer yb = pl[0].getBuffer();
            int yRs = pl[0].getRowStride();
            for (int r = 0; r < hh; r++) {
                int base = r * yRs;
                if (base + w > yb.limit()) break;
                yb.position(base);
                yb.get(nv21, r * w, w);
            }
            yb.rewind();
            ByteBuffer ub = pl[1].getBuffer(), vb = pl[2].getBuffer();
            int uRs = pl[1].getRowStride(), uPs = pl[1].getPixelStride();
            int vRs = pl[2].getRowStride(), vPs = pl[2].getPixelStride();
            int uLim = ub.limit(), vLim = vb.limit();
            int o = ySize;
            for (int r = 0; r < hh / 2; r++) {
                for (int c = 0; c < w / 2; c++) {
                    int vi = r * vRs + c * vPs, ui = r * uRs + c * uPs;
                    nv21[o++] = vi < vLim ? vb.get(vi) : (byte) 128;
                    nv21[o++] = ui < uLim ? ub.get(ui) : (byte) 128;
                }
            }
            android.graphics.YuvImage yi = new android.graphics.YuvImage(nv21, ImageFormat.NV21, w, hh, null);
            java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream(40000);
            yi.compressToJpeg(new android.graphics.Rect(0, 0, w, hh), 60, bo);
            prevJpeg = Base64.encodeToString(bo.toByteArray(), Base64.NO_WRAP);
            prevSeq++;
        } catch (Exception ex) {
            android.util.Log.w("Tacometro", "preview", ex);
        }
    }

    String takePreview() {
        int s = prevSeq;
        if (s == prevTaken || prevJpeg == null) return "";
        prevTaken = s;
        return prevJpeg;
    }

    String takeFrames() {
        ArrayList<byte[]> l;
        synchronized (q) {
            if (q.isEmpty()) return "";
            l = new ArrayList<>(q);
            q.clear();
        }
        int n = 0;
        for (byte[] b : l) n += b.length;
        byte[] all = new byte[n];
        int o = 0;
        for (byte[] b : l) { System.arraycopy(b, 0, all, o, b.length); o += b.length; }
        return Base64.encodeToString(all, Base64.NO_WRAP);
    }

    // ---------------- vista previa ----------------
    void onViewSize(int w, int hh) {
        updateTransform();
    }

    /** La vista previa llena el recuadro sin deformarse (se recorta lo que sobra) */
    void updateTransform() {
        act.runOnUiThread(() -> {
            if (!inited) init();
            int vw = tex.getWidth(), vh = tex.getHeight();
            if (vw <= 0 || vh <= 0 || prev == null) return;
            double cw = swapped() ? prev.getHeight() : prev.getWidth();
            double chh = swapped() ? prev.getWidth() : prev.getHeight();
            double s = Math.max(vw / cw, vh / chh);
            Matrix m = new Matrix();
            m.setScale((float) (s * cw / vw), (float) (s * chh / vh), vw / 2f, vh / 2f);
            tex.setTransform(m);
        });
    }

    static String err(String code, String msg) {
        try {
            return new JSONObject().put("code", code).put("msg", msg == null ? "" : msg).toString();
        } catch (Exception e) {
            return "{\"code\":\"x\"}";
        }
    }
}
