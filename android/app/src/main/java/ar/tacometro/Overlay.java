package ar.tacometro;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.DashPathEffect;
import android.graphics.Paint;
import android.graphics.RectF;
import android.view.MotionEvent;
import android.view.View;

/**
 * Se dibuja ENCIMA de la vista previa de la cámara: círculo de medición, cruz,
 * centro detectado, línea de estado (cuadros/s, exposición, linterna) y la miniatura
 * de lo que analiza la app. Tocar la imagen mueve el círculo.
 */
class Overlay extends View {
    final CamCtl cam;
    final CamCtl.Emitter em;
    final float dp;
    final Paint dash = new Paint(Paint.ANTI_ALIAS_FLAG), line = new Paint(Paint.ANTI_ALIAS_FLAG),
            dot = new Paint(Paint.ANTI_ALIAS_FLAG), pillBg = new Paint(Paint.ANTI_ALIAS_FLAG),
            pillTx = new Paint(Paint.ANTI_ALIAS_FLAG), border = new Paint(Paint.ANTI_ALIAS_FLAG),
            hintTx = new Paint(Paint.ANTI_ALIAS_FLAG);
    volatile String pill = "";
    volatile float pcx = -1, pcy = -1;
    volatile boolean pAuto = false;
    final int[] px = new int[CamCtl.OUT * CamCtl.OUT];
    Bitmap thumb;
    float downX, downY;

    Overlay(Context c, CamCtl cam, CamCtl.Emitter em) {
        super(c);
        this.cam = cam;
        this.em = em;
        dp = c.getResources().getDisplayMetrics().density;
        dash.setStyle(Paint.Style.STROKE);
        dash.setStrokeWidth(2 * dp);
        dash.setColor(Color.argb(235, 255, 255, 255));
        dash.setPathEffect(new DashPathEffect(new float[]{9 * dp, 7 * dp}, 0));
        dash.setShadowLayer(2 * dp, 0, 0, Color.argb(160, 0, 0, 0));
        line.setStyle(Paint.Style.STROKE);
        line.setStrokeWidth(2 * dp);
        line.setColor(Color.WHITE);
        line.setShadowLayer(2 * dp, 0, 0, Color.argb(160, 0, 0, 0));
        dot.setStyle(Paint.Style.STROKE);
        dot.setStrokeWidth(2.5f * dp);
        dot.setColor(Color.rgb(242, 194, 0));
        pillBg.setColor(Color.argb(140, 0, 0, 0));
        pillTx.setColor(Color.rgb(230, 233, 237));
        pillTx.setTextSize(12 * dp);
        border.setStyle(Paint.Style.STROKE);
        border.setStrokeWidth(2 * dp);
        border.setColor(Color.argb(200, 255, 255, 255));
        hintTx.setColor(Color.rgb(200, 204, 210));
        hintTx.setTextSize(14 * dp);
        hintTx.setTextAlign(Paint.Align.CENTER);
        thumb = Bitmap.createBitmap(CamCtl.OUT, CamCtl.OUT, Bitmap.Config.ARGB_8888);
        setLayerType(LAYER_TYPE_SOFTWARE, null); // para las sombras del trazo
    }

    void setInfo(String p, double cx, double cy, boolean auto) {
        if (p != null) pill = p;
        pcx = (float) cx;
        pcy = (float) cy;
        pAuto = auto;
        postInvalidate();
    }

    /** encaje «cubrir» de la imagen (vertical) en la vista: igual que la vista previa */
    double[] fit() {
        if (cam.ana == null) return null;
        double iw = cam.swapped() ? cam.ana.getHeight() : cam.ana.getWidth();
        double ih = cam.swapped() ? cam.ana.getWidth() : cam.ana.getHeight();
        double W = getWidth(), H = getHeight();
        double sc = Math.max(W / iw, H / ih);
        return new double[]{iw, ih, sc, (W - iw * sc) / 2, (H - ih * sc) / 2};
    }

    @Override
    protected void onDraw(Canvas c) {
        double[] f = fit();
        if (f == null) return;
        double iw = f[0], ih = f[1], sc = f[2], ox = f[3], oy = f[4];
        double side = Math.max(16, cam.roiS * Math.min(iw, ih));
        double sx = Math.max(0, Math.min(iw - side, cam.roiX * iw - side / 2));
        double sy = Math.max(0, Math.min(ih - side, cam.roiY * ih - side / 2));
        float cx = (float) (ox + (sx + side / 2) * sc), cy = (float) (oy + (sy + side / 2) * sc);
        float rad = (float) (0.46 * side * sc);
        c.drawCircle(cx, cy, rad, dash);
        float a = 12 * dp;
        c.drawLine(cx - a, cy, cx + a, cy, line);
        c.drawLine(cx, cy - a, cx, cy + a, line);
        if (pAuto && pcx >= 0) {
            c.drawCircle((float) (ox + (sx + pcx * side) * sc), (float) (oy + (sy + pcy * side) * sc), 7 * dp, dot);
        }
        // miniatura: lo que analiza la app (con brillo realzado)
        byte[] tb = cam.thumbBuf;
        float ts = 72 * dp, m = 10 * dp;
        if (tb != null) {
            int mx = 1;
            for (int i = 0; i < px.length; i += 13) mx = Math.max(mx, tb[i] & 255);
            float g = Math.min(8f, 230f / mx);
            for (int i = 0; i < px.length; i++) {
                int v = Math.min(255, (int) ((tb[i] & 255) * g));
                px[i] = 0xFF000000 | (v << 16) | (v << 8) | v;
            }
            thumb.setPixels(px, 0, CamCtl.OUT, 0, 0, CamCtl.OUT, CamCtl.OUT);
            RectF dst = new RectF(getWidth() - m - ts, m, getWidth() - m, m + ts);
            c.drawBitmap(thumb, null, dst, null);
            c.drawRoundRect(dst, 6 * dp, 6 * dp, border);
        }
        // línea de estado
        String p = pill;
        if (p != null && !p.isEmpty()) {
            float tw = pillTx.measureText(p);
            float maxW = getWidth() - 3 * m - ts;
            while (tw > maxW && p.length() > 4) { p = p.substring(0, p.length() - 2); tw = pillTx.measureText(p + "…"); }
            if (tw > maxW) p = "";
            else if (!p.equals(pill)) p = p + "…";
            RectF r = new RectF(m, m, m + tw + 20 * dp, m + 26 * dp);
            c.drawRoundRect(r, 13 * dp, 13 * dp, pillBg);
            c.drawText(p, m + 10 * dp, m + 17.5f * dp, pillTx);
        }
        if (cam.previewFrames == 0) {
            c.drawText("Esperando la imagen de la cámara…", getWidth() / 2f, getHeight() - 24 * dp, hintTx);
        }
    }

    @Override
    public boolean onTouchEvent(MotionEvent e) {
        if (e.getAction() == MotionEvent.ACTION_DOWN) { downX = e.getX(); downY = e.getY(); return true; }
        if (e.getAction() == MotionEvent.ACTION_UP) {
            if (Math.hypot(e.getX() - downX, e.getY() - downY) > 24 * dp) return true;
            double[] f = fit();
            if (f == null) return true;
            double vx = (e.getX() - f[3]) / f[2], vy = (e.getY() - f[4]) / f[2];
            double x = Math.max(0, Math.min(1, vx / f[0])), y = Math.max(0, Math.min(1, vy / f[1]));
            em.emit("tap", "{\"x\":" + x + ",\"y\":" + y + "}");
            performClick();
            return true;
        }
        return true;
    }

    @Override
    public boolean performClick() {
        return super.performClick();
    }
}
