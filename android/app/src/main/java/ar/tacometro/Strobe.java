package ar.tacometro;

import android.app.Activity;
import android.content.Context;
import android.hardware.camera2.CameraManager;
import android.os.Process;

import org.json.JSONObject;

import java.util.concurrent.locks.LockSupport;

/**
 * Estroboscopio con el LED del flash: destellos cortos a la frecuencia pedida.
 * Se mide lo que de verdad se logra (frecuencia real, retraso del LED y destellos
 * perdidos), porque cada teléfono responde distinto.
 */
class Strobe {
    final Activity act;
    final CamCtl.Emitter em;
    final CameraManager mgr;
    volatile double hz = 25;
    volatile boolean run = false;
    Thread t;

    Strobe(Activity a, CamCtl.Emitter e) {
        act = a;
        em = e;
        mgr = (CameraManager) a.getSystemService(Context.CAMERA_SERVICE);
    }

    boolean isRunning() {
        return run;
    }

    void setHz(double f) {
        if (f > 0.2 && f < 500) hz = f;
    }

    synchronized void start(double f, String id) {
        setHz(f);
        if (run) return;
        if (id == null) { em.emit("strobe", "{\"error\":\"Este teléfono no tiene flash\"}"); return; }
        run = true;
        t = new Thread(() -> loop(id), "estrobo");
        t.start();
    }

    synchronized void stop() {
        run = false;
        Thread th = t;
        t = null;
        if (th != null) {
            try { th.join(400); } catch (InterruptedException ignored) { }
        }
    }

    static void waitUntil(long target) {
        while (true) {
            long d = target - System.nanoTime();
            if (d <= 0) return;
            if (d > 2_000_000L) LockSupport.parkNanos(d - 1_000_000L);
        }
    }

    boolean torch(String id, boolean on) {
        try {
            mgr.setTorchMode(id, on);
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    void loop(String id) {
        try { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO); } catch (Exception ignored) { }
        // la cámara recién se cerró: esperar a que el flash quede libre
        long until = System.nanoTime() + 1_500_000_000L;
        boolean ok = false;
        while (run && System.nanoTime() < until) {
            if (torch(id, false)) { ok = true; break; }
            LockSupport.parkNanos(100_000_000L);
        }
        if (!ok) {
            run = false;
            em.emit("strobe", "{\"error\":\"El flash está ocupado por otra app\"}");
            return;
        }
        long next = System.nanoTime() + 50_000_000L;
        long statT = System.nanoTime();
        int pulses = 0, missed = 0;
        long latSum = 0, latMax = 0, firstOn = 0, lastOn = 0;
        try {
            while (run) {
                double f = hz;
                long per = (long) (1e9 / f);
                // destello corto: 1/6 del período, entre 1 y 6 ms
                long on = Math.max(1_000_000L, Math.min(6_000_000L, per / 6));
                waitUntil(next);
                long t0 = System.nanoTime();
                if (!torch(id, true)) { missed++; }
                long t1 = System.nanoTime();
                waitUntil(t1 + on);
                torch(id, false);
                long lat = t1 - t0;
                latSum += lat;
                if (lat > latMax) latMax = lat;
                if (pulses == 0) firstOn = t0;
                lastOn = t0;
                pulses++;
                next += per;
                long now = System.nanoTime();
                if (now > next) {
                    // no da el tiempo: se pierde el destello y se vuelve a enganchar
                    long late = (now - next) / per + 1;
                    missed += (int) late;
                    next += late * per;
                }
                if (now - statT > 600_000_000L) {
                    double real = pulses > 1 ? (pulses - 1) / ((lastOn - firstOn) / 1e9) : 0;
                    JSONObject o = new JSONObject();
                    o.put("on", true);
                    o.put("target", f);
                    o.put("real", real);
                    o.put("latMs", pulses > 0 ? latSum / 1e6 / pulses : 0);
                    o.put("latMaxMs", latMax / 1e6);
                    o.put("missed", missed);
                    o.put("pulses", pulses);
                    em.emit("strobe", o.toString());
                    statT = now;
                    pulses = 0; missed = 0; latSum = 0; latMax = 0;
                }
            }
        } catch (Exception e) {
            em.emit("strobe", "{\"error\":\"Falló el flash\"}");
        } finally {
            torch(id, false);
            run = false;
            em.emit("strobe", "{\"on\":false}");
        }
    }
}
