package ar.tacometro;

import android.Manifest;
import android.app.Activity;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * Pantalla única: la interfaz es una página (WebView, fondo transparente) y debajo,
 * en el lugar exacto que la página indica, va la vista previa real de la cámara
 * (TextureView). La cámara y el flash se manejan en Java (CamCtl, Strobe); el cálculo
 * de las RPM lo hace el motor en JavaScript, igual que en la versión web probada.
 */
public class MainActivity extends Activity {
    static final int REQ_CAM = 7;

    FrameLayout root;
    WebView web;
    TextureView tex;
    FrameLayout camBox;
    Overlay ov;
    CamCtl cam;
    Strobe strobe;
    final Handler ui = new Handler(Looper.getMainLooper());
    String pendingCfg = null;
    boolean pageReady = false;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.rgb(14, 16, 19));

        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(14, 16, 19));
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        // la vista previa va ENCIMA de la página, en el recuadro que indica la página
        camBox = new FrameLayout(this);
        camBox.setBackgroundColor(Color.BLACK);
        tex = new TextureView(this);
        camBox.addView(tex, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(camBox, new FrameLayout.LayoutParams(2, 2));
        camBox.setVisibility(View.INVISIBLE);
        setContentView(root);

        // de borde a borde (Android 15+): se respetan las barras del sistema
        root.setOnApplyWindowInsetsListener((v, ins) -> {
            int l, t, r, bt;
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets in = ins.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                l = in.left; t = in.top; r = in.right; bt = in.bottom;
            } else {
                l = ins.getSystemWindowInsetLeft(); t = ins.getSystemWindowInsetTop();
                r = ins.getSystemWindowInsetRight(); bt = ins.getSystemWindowInsetBottom();
            }
            v.setPadding(l, t, r, bt);
            return ins;
        });

        WebSettings ws = web.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setAllowFileAccess(false);
        ws.setMediaPlaybackRequiresUserGesture(false);
        ws.setTextZoom(100);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) { pageReady = true; }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                android.util.Log.d("Tacometro", m.message() + " @" + m.lineNumber());
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "Native");

        cam = new CamCtl(this, tex, this::emit);
        strobe = new Strobe(this, this::emit);
        ov = new Overlay(this, cam, this::emit);
        cam.ov = ov;
        camBox.addView(ov, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        String html = readAsset("index.html");
        // origen https propio: así funcionan el almacenamiento local y los Workers
        web.loadDataWithBaseURL("https://tacometro.app/", html, "text/html", "utf-8", null);
    }

    String readAsset(String name) {
        try (InputStream in = getAssets().open(name)) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
            return new String(bo.toByteArray(), StandardCharsets.UTF_8);
        } catch (Exception e) {
            return "<html><body style='color:#fff;background:#000'>Error al cargar la interfaz: " + e + "</body></html>";
        }
    }

    /** Evento hacia la página: window.__nat(nombre, datos) */
    void emit(String ev, String json) {
        ui.post(() -> {
            if (web == null) return;
            String js = "window.__nat&&window.__nat(" + JSONObject.quote(ev) + "," + (json == null ? "null" : json) + ")";
            web.evaluateJavascript(js, null);
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        // la cámara y el flash se liberan siempre al salir de la app
        boolean was = cam.isOpen() || strobe.isRunning();
        cam.close();
        strobe.stop();
        camBox.setVisibility(View.INVISIBLE);
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (was) emit("paused", "{}");
    }

    @Override
    protected void onDestroy() {
        cam.close();
        strobe.stop();
        cam.quit();
        if (web != null) { web.destroy(); web = null; }
        super.onDestroy();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        // la página cierra primero sus paneles abiertos
        web.evaluateJavascript("window.__back?window.__back():false", v -> {
            if (!"true".equals(v)) MainActivity.super.onBackPressed();
        });
    }

    @Override
    public void onRequestPermissionsResult(int req, String[] perms, int[] res) {
        super.onRequestPermissionsResult(req, perms, res);
        if (req != REQ_CAM) return;
        boolean ok = res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED;
        String cfg = pendingCfg;
        pendingCfg = null;
        if (ok && cfg != null) cam.open(cfg);
        else if (!ok) emit("error", "{\"code\":\"perm\",\"msg\":\"Sin permiso de cámara\"}");
    }

    boolean hasCamPerm() {
        return checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
    }

    /** Lo que la página puede pedirle al teléfono */
    class Bridge {
        @JavascriptInterface
        public String info() {
            return cam.infoJson();
        }

        @JavascriptInterface
        public void start(String cfg) {
            ui.post(() -> {
                strobe.stop();
                if (!hasCamPerm()) {
                    pendingCfg = cfg;
                    emit("permAsk", "{}");
                    requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAM);
                    return;
                }
                cam.open(cfg);
            });
        }

        @JavascriptInterface
        public void stop() {
            ui.post(() -> cam.close());
        }

        @JavascriptInterface
        public void configure(String cfg) {
            cam.configure(cfg);
        }

        @JavascriptInterface
        public void setRoi(double x, double y, double s) {
            cam.setRoi(x, y, s);
        }

        @JavascriptInterface
        public String takeFrames() {
            return cam.takeFrames();
        }

        @JavascriptInterface
        public void setViewRect(double x, double y, double w, double h) {
            ui.post(() -> {
                float d = getResources().getDisplayMetrics().density;
                // la página puede estar escalada respecto de los dp
                float sc = web != null ? web.getScale() : d;
                if (!(sc > 0)) sc = d;
                FrameLayout.LayoutParams p = new FrameLayout.LayoutParams(Math.max(2, (int) Math.round(w * sc)), Math.max(2, (int) Math.round(h * sc)));
                p.leftMargin = (int) Math.round(x * sc);
                p.topMargin = (int) Math.round(y * sc);
                camBox.setLayoutParams(p);
                final float rad = 22 * sc;
                camBox.setOutlineProvider(new android.view.ViewOutlineProvider() {
                    @Override
                    public void getOutline(View v, android.graphics.Outline o) {
                        o.setRoundRect(0, 0, v.getWidth(), v.getHeight(), rad);
                    }
                });
                camBox.setClipToOutline(true);
                cam.onViewSize(p.width, p.height);
            });
        }

        /** muestra u oculta la vista previa (encima de la página) */
        @JavascriptInterface
        public void showPreview(boolean on) {
            ui.post(() -> {
                camBox.setVisibility(on ? View.VISIBLE : View.INVISIBLE);
                if (on) { camBox.bringToFront(); ov.invalidate(); }
            });
        }

        /** datos para el dibujo encima de la cámara */
        @JavascriptInterface
        public void overlay(String pill, double cx, double cy, boolean auto) {
            ov.setInfo(pill, cx, cy, auto);
        }

        @JavascriptInterface
        public void strobeStart(double hz) {
            ui.post(() -> {
                cam.close();
                strobe.start(hz, cam.cameraIdWithFlash());
            });
        }

        @JavascriptInterface
        public void strobeSet(double hz) {
            strobe.setHz(hz);
        }

        @JavascriptInterface
        public void strobeStop() {
            strobe.stop();
        }

        @JavascriptInterface
        public void keepOn(boolean on) {
            ui.post(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void vibrate(int ms) {
            try {
                Vibrator v = (Vibrator) getSystemService(VIBRATOR_SERVICE);
                if (v != null) v.vibrate(VibrationEffect.createOneShot(Math.max(10, Math.min(1000, ms)), VibrationEffect.DEFAULT_AMPLITUDE));
            } catch (Exception ignored) { }
        }

        @JavascriptInterface
        public String version() {
            return "1.2";
        }
    }

    View rootView() { return root; }
}
