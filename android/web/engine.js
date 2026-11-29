/* RPM engine: análisis estroboscópico por cámara + análisis de sonido.
   Sin dependencias. Funciona en navegador y en Node (para pruebas). */
(function (root) {
  'use strict';
  const TAU = 2 * Math.PI;
  // movimiento aparente mínimo creíble (Hz): por debajo se confunde con el temblor de la mano
  const MIN_APPARENT = 0.6;

  // ---------- Tiempos: reconstruir la grilla real de captura ----------
  // La cámara captura a intervalos regulares (reloj del sensor); los timestamps
  // que entrega el navegador tienen ruido y a veces faltan cuadros. Se estima el
  // período base y se asigna a cada cuadro su índice entero de grilla.
  // Período base de captura: el intervalo MÁS CORTO que se repite (al menos 10 % de
  // los intervalos, ±12 %). Si se pierden cuadros, los demás son múltiplos de él.
  function basePeriod(dts) {
    const s = dts.filter(d => d > 0).sort((a, b) => a - b);
    if (s.length < 5) return 0;
    for (let i = 0; i < s.length; i++) {
      const lo = s[i] * 0.88, hi = s[i] * 1.12;
      let j = i, c = [];
      while (j < s.length && s[j] <= hi) { if (s[j] >= lo) c.push(s[j]); j++; }
      if (c.length >= Math.max(3, 0.1 * s.length)) return c[c.length >> 1];
    }
    return s[s.length >> 1];
  }
  // Tramo más largo con ritmo de fotos constante (si la cámara cambió de fps en medio
  // de la toma, o hubo pausas raras, no se mezclan ritmos distintos).
  function steadySegment(times) {
    const n = times.length, dts = [];
    for (let i = 1; i < n; i++) dts.push(times[i] - times[i - 1]);
    const sorted = dts.filter(d => d > 0).sort((a, b) => a - b);
    // candidatos a período: los grupos de intervalos con al menos 10 %
    const cands = [];
    for (let i = 0; i < sorted.length; i++) {
      const v = sorted[i];
      if (cands.some(c => Math.abs(v - c) / c < 0.12)) continue;
      const cnt = sorted.filter(d => Math.abs(d - v) / v < 0.12).length;
      if (cnt >= Math.max(3, 0.1 * sorted.length)) cands.push(v);
    }
    let best = { i0: 0, i1: n - 1, b: cands[0] || sorted[sorted.length >> 1], len: -1 };
    for (const b of cands) {
      let i0 = 0;
      for (let i = 1; i <= n; i++) {
        let ok = i < n;
        if (ok) { const r = (times[i] - times[i - 1]) / b, k = Math.round(r); ok = k >= 1 && k <= 4 && Math.abs(r - k) < 0.12; }
        if (!ok) {
          const len = times[i - 1] - times[i0];
          if (len > best.len + 1e-9) best = { i0, i1: i - 1, b, len };
          i0 = i;
        }
      }
    }
    return best;
  }

  function idealizeTimes(times) {
    const n = times.length;
    if (n < 8) return null;
    const dts = [];
    for (let i = 1; i < n; i++) dts.push(times[i] - times[i - 1]);
    const base = basePeriod(dts);
    if (!(base > 0)) return null;
    // Primera pasada: índices de grilla
    const k = new Float64Array(n);
    let acc = 0;
    for (let i = 1; i < n; i++) { acc += Math.max(1, Math.round(dts[i - 1] / base)); k[i] = acc; }
    // Regresión lineal t = a + b*k
    let sk = 0, st = 0, skk = 0, skt = 0;
    for (let i = 0; i < n; i++) { sk += k[i]; st += times[i]; skk += k[i] * k[i]; skt += k[i] * times[i]; }
    const den = n * skk - sk * sk;
    if (!(den > 0)) return null;
    const b = (n * skt - sk * st) / den;
    const a = (st - b * sk) / n;
    let r2 = 0;
    const ideal = new Float64Array(n);
    for (let i = 0; i < n; i++) { ideal[i] = a + b * k[i]; const r = times[i] - ideal[i]; r2 += r * r; }
    const jitter = Math.sqrt(r2 / n);
    const irregular = jitter > 0.2 * b;
    return {
      t: irregular ? Float64Array.from(times) : ideal,
      period: b, fsBase: 1 / b,
      fsEff: (n - 1) / (times[n - 1] - times[0]),
      dropped: k[n - 1] - (n - 1),
      jitter, irregular
    };
  }

  // ---------- Preparar series de los píxeles más "vivos" ----------
  function prepare(frames, t, K) {
    const n = frames.length, P = frames[0].length;
    const t0 = t[0], T = t[n - 1] - t0;
    let tm = 0;
    for (let i = 0; i < n; i++) tm += t[i];
    tm /= n;
    let Su2 = 0;
    for (let i = 0; i < n; i++) { const u = t[i] - tm; Su2 += u * u; }
    const sx = new Float64Array(P), sxu = new Float64Array(P), sxx = new Float64Array(P);
    for (let i = 0; i < n; i++) {
      const f = frames[i], u = t[i] - tm;
      for (let p = 0; p < P; p++) { const x = f[p]; sx[p] += x; sxu[p] += x * u; sxx[p] += x * x; }
    }
    const mean = new Float64Array(P), slope = new Float64Array(P), rv = new Float64Array(P);
    for (let p = 0; p < P; p++) {
      mean[p] = sx[p] / n;
      slope[p] = Su2 > 0 ? sxu[p] / Su2 : 0;
      rv[p] = Math.max(0, sxx[p] / n - mean[p] * mean[p] - slope[p] * slope[p] * Su2 / n);
    }
    const order = Array.from({ length: P }, (_, i) => i).sort((a, b) => rv[b] - rv[a]);
    K = Math.min(K, P);
    let idx = order.slice(0, K);
    if (P > 2 * K && T > 0) {
      const sel = selectPeriodic(frames, t, mean, slope, tm, order, K, T);
      if (sel) idx = sel;
    }
    const X = new Float64Array(n * K), Xr = new Float64Array(n * K);
    const w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = T > 0 ? 0.5 - 0.5 * Math.cos(TAU * (t[i] - t0) / T) : 1;
    for (let i = 0; i < n; i++) {
      const f = frames[i], u = t[i] - tm;
      for (let k = 0; k < K; k++) {
        const p = idx[k];
        const v = f[p] - mean[p] - slope[p] * u;
        Xr[i * K + k] = v;
        X[i * K + k] = w[i] * v;
      }
    }
    const rel = new Float64Array(n);
    for (let i = 0; i < n; i++) rel[i] = t[i] - t0;
    const sorted = rv.slice().sort();
    return { X, Xr, K, n, t: rel, T, idx, topVar: rv[idx[0]], medVar: sorted[Math.floor(P / 2)] };
  }

  // ---------- Elegir los píxeles que siguen un ritmo (no los que más cambian) ----------
  // Con el pulso de la mano, los bordes de alto contraste (carcasa, eje) son los que más
  // varían, pero su variación es irregular. La pieza que gira produce una variación
  // periódica. Cada píxel "vota" por las frecuencias donde se destaca sobre lo típico;
  // se elige la frecuencia más votada y los píxeles que la siguen.
  function selectPeriodic(frames, t, mean, slope, tm, order, K, T) {
    const n = frames.length;
    const C = Math.min(order.length, 320);
    const cand = order.slice(0, C);
    const t0 = t[0];
    const fs = (n - 1) / T;
    const fA = Math.max(MIN_APPARENT, 1.5 / T), fB = 0.5 * fs, dfc = 1 / (2 * T);
    const nC = Math.floor((fB - fA) / dfc) + 1;
    if (nC < 4) return null;
    const Y = new Float64Array(n * C);
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos(TAU * (t[i] - t0) / T), f = frames[i], u = t[i] - tm;
      for (let c = 0; c < C; c++) { const p = cand[c]; Y[i * C + c] = w * (f[p] - mean[p] - slope[p] * u); }
    }
    const Q = new Float64Array(nC * C);
    const re = new Float64Array(C), im = new Float64Array(C);
    for (let j = 0; j < nC; j++) {
      const f = fA + j * dfc;
      re.fill(0); im.fill(0);
      for (let i = 0; i < n; i++) {
        const ph = TAU * f * (t[i] - t0), a = Math.cos(ph), b = Math.sin(ph), base = i * C;
        for (let c = 0; c < C; c++) { const y = Y[base + c]; re[c] += y * a; im[c] -= y * b; }
      }
      for (let c = 0; c < C; c++) Q[j * C + c] = re[c] * re[c] + im[c] * im[c];
    }
    // forma del espectro de cada píxel (independiente de cuánto varía)
    for (let c = 0; c < C; c++) {
      let sm = 0;
      for (let j = 0; j < nC; j++) sm += Q[j * C + c];
      if (sm > 0) for (let j = 0; j < nC; j++) Q[j * C + c] /= sm;
    }
    const M = new Float64Array(nC), col = new Float64Array(C);
    for (let j = 0; j < nC; j++) {
      for (let c = 0; c < C; c++) col[c] = Q[j * C + c];
      M[j] = median(col) || 1e-12;
    }
    const V = new Float64Array(nC);
    for (let j = 0; j < nC; j++) for (let c = 0; c < C; c++) { const z = Math.log(Q[j * C + c] / M[j] + 1e-12) - 1.5; if (z > 0) V[j] += z; }
    let bj = 0;
    for (let j = 1; j < nC; j++) if (V[j] > V[bj]) bj = j;
    if (!(V[bj] > 0)) return null;
    const score = new Float64Array(C);
    for (let c = 0; c < C; c++) {
      let m = 0;
      for (let d = -1; d <= 1; d++) { const j = bj + d; if (j >= 0 && j < nC) m = Math.max(m, Q[j * C + c] / M[j]); }
      score[c] = m;
    }
    const best = Array.from({ length: C }, (_, c) => c).sort((a, b) => score[b] - score[a]);
    if (score[best[0]] < 4) return null; // nada se destaca: dejar la elección por varianza
    // solo los que realmente siguen el ritmo (para no diluir la señal con ruido)
    const thr = Math.max(4, 0.25 * score[best[0]]);
    let k = 0;
    while (k < K && k < best.length && score[best[k]] >= thr) k++;
    return best.slice(0, K).map(c => cand[c]);
  }

  // ---------- Espectro (DFT no uniforme, suma de potencias de varios píxeles) ----------
  function spectrum(prep, fLo, df, nF) {
    const { X, K, n, t } = prep;
    const c = new Float64Array(n), s = new Float64Array(n), cr = new Float64Array(n), sr = new Float64Array(n);
    const setPhase = (f) => { for (let i = 0; i < n; i++) { const ph = TAU * f * t[i]; c[i] = Math.cos(ph); s[i] = Math.sin(ph); } };
    for (let i = 0; i < n; i++) { const ph = TAU * df * t[i]; cr[i] = Math.cos(ph); sr[i] = Math.sin(ph); }
    setPhase(fLo);
    const out = new Float64Array(nF);
    const re = new Float64Array(K), im = new Float64Array(K);
    for (let j = 0; j < nF; j++) {
      if (j > 0 && j % 128 === 0) setPhase(fLo + j * df);
      re.fill(0); im.fill(0);
      for (let i = 0; i < n; i++) {
        const a = c[i], b = s[i], base = i * K;
        for (let k = 0; k < K; k++) { const x = X[base + k]; re[k] += x * a; im[k] -= x * b; }
      }
      let pw = 0;
      for (let k = 0; k < K; k++) pw += re[k] * re[k] + im[k] * im[k];
      out[j] = pw;
      for (let i = 0; i < n; i++) { const a = c[i], b = s[i]; c[i] = a * cr[i] - b * sr[i]; s[i] = a * sr[i] + b * cr[i]; }
    }
    return out;
  }

  function median(arr) {
    const s = Array.from(arr).sort((a, b) => a - b);
    return s.length ? s[Math.floor(s.length / 2)] : 0;
  }

  function refinePeak(sp, j, fLo, df) {
    if (j <= 0 || j >= sp.length - 1) return { f: fLo + j * df, v: sp[j] };
    const e = 1e-300;
    const y0 = Math.log(sp[j - 1] + e), y1 = Math.log(sp[j] + e), y2 = Math.log(sp[j + 1] + e);
    const d = y0 - 2 * y1 + y2;
    let delta = d < 0 ? 0.5 * (y0 - y2) / d : 0;
    delta = Math.max(-0.5, Math.min(0.5, delta));
    return { f: fLo + (j + delta) * df, v: Math.exp(y1 - 0.25 * (y0 - y2) * delta) };
  }

  function localMaxima(sp) {
    const out = [], n = sp.length;
    if (n > 1 && sp[0] > sp[1]) out.push(0);
    for (let j = 1; j < n - 1; j++) if (sp[j] >= sp[j - 1] && sp[j] > sp[j + 1]) out.push(j);
    if (n > 1 && sp[n - 1] > sp[n - 2]) out.push(n - 1); // pico justo en fs/2
    return out;
  }

  function maxNear(sp, fLo, df, f, halfWidth) {
    const j0 = Math.max(0, Math.floor((f - halfWidth - fLo) / df));
    const j1 = Math.min(sp.length - 1, Math.ceil((f + halfWidth - fLo) / df));
    let bj = -1, bv = -1;
    for (let j = j0; j <= j1; j++) if (sp[j] > bv) { bv = sp[j]; bj = j; }
    return { j: bj, v: bv };
  }

  // ---------- Plegado de fase (PDM) ----------
  // Se "pliega" la señal con el período candidato: si es el período real, todos los
  // ciclos se superponen formando un perfil limpio (puntaje cercano a 1).
  // Distingue la frecuencia real de armónicos que el muestreo hizo aparecer.
  function pdmEval(prep, f) {
    const { Xr, K, n, t } = prep;
    const B = n >= 216 ? 18 : 12; // divisible por 2 y por 3
    const cnt = new Float64Array(B), sum = new Float64Array(B * K);
    let tot = 0;
    for (let i = 0; i < n; i++) {
      let ph = f * t[i]; ph -= Math.floor(ph);
      const b = Math.min(B - 1, Math.floor(ph * B));
      cnt[b]++;
      for (let k = 0; k < K; k++) { const x = Xr[i * K + k]; sum[b * K + k] += x; tot += x * x; }
    }
    let between = 0, e = 0, d2 = 0, d3 = 0;
    for (let b = 0; b < B; b++) {
      if (!cnt[b]) continue;
      for (let k = 0; k < K; k++) {
        const m = sum[b * K + k] / cnt[b];
        between += m * m * cnt[b];
        e += m * m;
        const b2 = (b + B / 2) % B, b3 = (b + B / 3) % B;
        if (cnt[b2]) { const q = m - sum[b2 * K + k] / cnt[b2]; d2 += q * q; }
        if (cnt[b3]) { const q = m - sum[b3 * K + k] / cnt[b3]; d3 += q * q; }
      }
    }
    const s = tot > 0 ? between / tot : 0;
    // p2≈0: el perfil plegado se repite 2 veces por vuelta (frecuencia falsa: la mitad
    // o un "eco" del muestreo). p3≈0: se repite 3 veces.
    const p2 = e > 0 ? d2 / (2 * e) : 0, p3 = e > 0 ? d3 / (2 * e) : 0;
    const pen = Math.min(1, p2 / 0.25) * Math.min(1, p3 / 0.25);
    return { s, p2, p3, score: s * pen };
  }
  function pdmScore(prep, f) { return pdmEval(prep, f).s; }

  // ---------- Ajuste por mínimos cuadrados de un modelo periódico ----------
  // Energía de la señal que explica una onda periódica de frecuencia f con H
  // armónicos (estimador de máxima verosimilitud; sin ventana, sin sesgo).
  function harmonicEnergy(prep, f, H) {
    const { Xr, K, n, t } = prep;
    const M = 2 * H;
    const G = new Float64Array(M * M), bvec = new Float64Array(M * K), phi = new Float64Array(M);
    for (let i = 0; i < n; i++) {
      for (let h = 0; h < H; h++) { const ph = TAU * (h + 1) * f * t[i]; phi[2 * h] = Math.cos(ph); phi[2 * h + 1] = Math.sin(ph); }
      for (let a = 0; a < M; a++) { const pa = phi[a]; for (let c = a; c < M; c++) G[a * M + c] += pa * phi[c]; }
      const base = i * K;
      for (let a = 0; a < M; a++) { const pa = phi[a]; for (let k = 0; k < K; k++) bvec[a * K + k] += pa * Xr[base + k]; }
    }
    let tr = 0;
    for (let a = 0; a < M; a++) { for (let c = 0; c < a; c++) G[a * M + c] = G[c * M + a]; tr += G[a * M + a]; }
    for (let a = 0; a < M; a++) G[a * M + a] += 1e-6 * tr / M + 1e-12;
    // Cholesky
    const L = new Float64Array(M * M);
    for (let a = 0; a < M; a++) {
      for (let c = 0; c <= a; c++) {
        let sm = G[a * M + c];
        for (let q = 0; q < c; q++) sm -= L[a * M + q] * L[c * M + q];
        if (a === c) { if (sm <= 0) return 0; L[a * M + a] = Math.sqrt(sm); }
        else L[a * M + c] = sm / L[c * M + c];
      }
    }
    // energía = Σ_k |L^-1 b_k|²
    let E = 0;
    const y = new Float64Array(M);
    for (let k = 0; k < K; k++) {
      for (let a = 0; a < M; a++) {
        let sm = bvec[a * K + k];
        for (let q = 0; q < a; q++) sm -= L[a * M + q] * y[q];
        y[a] = sm / L[a * M + a];
        E += y[a] * y[a];
      }
    }
    return E;
  }

  // Búsqueda fina alrededor de f0 (±span) maximizando la energía explicada
  function refineFreq(preps, f0, span, H) {
    const steps = 40;
    const ev = (f) => { let e = 0; for (const p of preps) e += harmonicEnergy(p, f, H); return e; };
    let bf = f0, be = -1;
    const h = span / steps;
    for (let i = -steps; i <= steps; i++) {
      const f = f0 + i * h;
      if (f <= 0) continue;
      const e = ev(f);
      if (e > be) { be = e; bf = f; }
    }
    const a = ev(bf - h), c = ev(bf + h), d = a - 2 * be + c;
    if (d < 0) bf += Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d)) * h;
    return bf;
  }

  // Ajuste fino de una frecuencia candidata maximizando el plegado
  function pdmOptimize(prep, f0, span) {
    const steps = 24;
    let bf = f0, be = pdmEval(prep, f0);
    for (let i = -steps; i <= steps; i++) {
      const f = f0 + span * i / steps;
      if (f <= 0) continue;
      const e = pdmEval(prep, f);
      if (e.s > be.s) { be = e; bf = f; }
    }
    // parábola sobre s para afinar
    const h = span / steps;
    const a = pdmEval(prep, bf - h).s, c = pdmEval(prep, bf + h).s, d = a - 2 * be.s + c;
    if (d < 0) { const delta = Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d)); bf += delta * h; }
    return Object.assign({ f: bf }, be);
  }

  // ---------- Medición con UNA velocidad de cuadros (frecuencia aparente) ----------
  // Devuelve la frecuencia aparente (0..fs/2): es lo que "ve" un estroboscopio
  // que destella fs veces por segundo.
  function measureWindow(frames, times, opt) {
    opt = opt || {};
    const n = frames.length;
    if (n < 24) return { ok: false, reason: 'pocos cuadros' };
    const tm = idealizeTimes(times);
    if (!tm) return { ok: false, reason: 'tiempos inválidos' };
    // trustTimes: los tiempos vienen del sensor (captureTime) y son exactos aunque
    // el navegador descarte cuadros de forma irregular → se usan tal cual.
    // Si vienen del reloj de la página tienen ruido → se reconstruye la grilla.
    const tt = opt.trustTimes ? Float64Array.from(times) : tm.t;
    const r = measureCore(frames, tt, tm, opt);
    r.rawTimes = !!opt.trustTimes || tm.irregular;
    return r;
  }

  function measureCore(frames, tt, tm, opt) {
    const n = frames.length;
    const prep = prepare(frames, tt, opt.K || 20);
    const T = prep.T;
    if (T < 1) return { ok: false, reason: 'ventana corta' };
    const fs = tm.fsBase;
    const fLo = Math.max(opt.fMin || 0, 1.5 / T);
    const fHi = Math.min(opt.fMax || Infinity, 0.5 * fs);
    if (fHi <= fLo) return { ok: false, reason: 'rango vacío' };
    const df = 1 / (5 * T);
    const nF = Math.floor((fHi - fLo) / df) + 1;
    const sp = spectrum(prep, fLo, df, nF);
    let bj = 0;
    for (let j = 1; j < nF; j++) if (sp[j] > sp[bj]) bj = j;
    let pk = refinePeak(sp, bj, fLo, df);
    const med = median(sp) || 1e-12;
    const snr = pk.v / med;
    // Candidatos: picos fuertes del espectro. Se elige el que mejor pliega.
    const cands = localMaxima(sp).filter(j => sp[j] >= 0.2 * sp[bj])
      .sort((a, b) => sp[b] - sp[a]).slice(0, 6)
      .map(j => { const r = refinePeak(sp, j, fLo, df); const o = pdmOptimize(prep, r.f, 1.5 * df); o.v = r.v; o.f = Math.min(fHi, Math.max(fLo, o.f)); return o; });
    let bestS = 0;
    for (const c of cands) if (c.score > bestS) bestS = c.score;
    // a igual calidad de plegado gana la frecuencia más alta (un subarmónico pliega igual)
    const near = cands.filter(c => c.score >= 0.95 * bestS).sort((a, b) => b.f - a.f);
    let fold = 0, alts = [];
    if (near.length) {
      pk = { f: near[0].f, v: near[0].v }; fold = near[0].s;
      // Otras frecuencias que explican igual de bien lo que se vio: con un solo fps
      // no se pueden descartar (pasa cuando el giro y los fps guardan una relación simple)
      alts = cands.filter(c => c.score >= 0.9 * bestS && Math.abs(c.f - pk.f) > 2 / T).map(c => c.f);
      pk.f = refineFreq([prep], pk.f, 0.6 / T, 3);
    }
    // cerca de una relación simple con los fps (fs/2, fs/3, 2fs/5...) se ven muy pocas
    // posiciones distintas de la marca y la precisión cae
    let nearSync = false;
    for (let q = 1; q <= 5 && !nearSync; q++) for (let p = 1; p < q; p++) {
      if (Math.abs(pk.f - fs * p / q) < 0.5 / T) { nearSync = true; break; }
    }
    // contraste: varianza de los mejores píxeles frente al ruido típico
    return {
      // válida: pico claro Y la señal se pliega en un período limpio (descarta ruido,
      // parpadeos y escenas quietas)
      valid: snr >= 25 && fold >= 0.35,
      ok: true, f: pk.f, snr, fold, alts, ambiguous: alts.length > 0, nearSync, fs, fsEff: tm.fsEff, T, n, df, fLo, sp, prep, timing: tm,
      motion: prep.topVar, irregular: tm.irregular
    };
  }

  // Frecuencia aparente que produce el parpadeo de lámparas (100 Hz en redes de 50 Hz,
  // 120 Hz en redes de 60 Hz) al muestrear a fs.
  function aliasOf(f, fs) { const r = f - fs * Math.round(f / fs); return Math.abs(r); }
  // flickerHz: 100 para redes de 50 Hz (Argentina), 120 para redes de 60 Hz
  function looksLikeFlicker(m, flickerHz) {
    const tol = Math.max(0.15, 1.5 / m.T);
    return Math.abs(m.f - aliasOf(flickerHz || 100, m.fs)) < tol;
  }

  // ---------- Combinar mediciones a distintos fps (resuelve el alias) ----------
  // Cada medición es como mirar con un estroboscopio a otra frecuencia de destello.
  // Solo la velocidad real queda "quieta" (coincide) en todas.
  function solveMulti(meas, fLo, fHi, flickerHz) {
    const valid = meas.filter(m => m && m.ok);
    // Solo mediciones donde se ve un giro de verdad (pico claro y plegado limpio).
    let good = valid.filter(m => m.valid !== false && m.snr >= 25 && (m.fold == null || m.fold >= 0.35));
    // una medición cuyo movimiento aparente coincide con el del parpadeo de la luz es
    // sospechosa (puede ser el giro "congelado" + parpadeo): se usa solo si no hay otra
    const clean = good.filter(m => !looksLikeFlicker(m, flickerHz));
    if (clean.length) good = clean;
    // Imagen "casi congelada": el giro coincide (casi) con los fps, el movimiento aparente
    // es tan lento que no se distingue de un temblor de la mano. Si se buscan
    // velocidades que no son bajísimas, esa medición no sirve.
    {
      const moving = good.filter(m => m.f >= Math.max(MIN_APPARENT, 2.5 / m.T));
      if (good.length && !moving.length) return { ok: false, reason: 'congelado' };
      good = moving;
    }
    if (!good.length) return { ok: false, reason: 'sin señal' };
    const Tmin = Math.min(...good.map(m => m.T));
    const bandLo = Math.max(fLo, 1.5 / Tmin), bandHi = fHi;
    if (bandHi <= bandLo) return { ok: false, reason: 'rango vacío' };
    // grilla un poco más ancha que la banda: un pico solo cuenta si su máximo cae adentro
    const df = 1 / (5 * Tmin);
    const gLo = Math.max(0.05, bandLo - 3 / Tmin);
    const nF = Math.floor((bandHi + 3 / Tmin - gLo) / df) + 1;
    // 1) Media geométrica de espectros normalizados: una frecuencia solo puntúa alto
    //    si TODAS las mediciones la ven.
    const comb = new Float64Array(nF);
    const floor = 1e-4;
    for (const m of good) {
      const sp = spectrum(m.prep, gLo, df, nF);
      let mx = 0;
      for (let j = 0; j < nF; j++) if (sp[j] > mx) mx = sp[j];
      for (let j = 0; j < nF; j++) comb[j] += Math.log((mx > 0 ? sp[j] / mx : 0) + floor) / good.length;
    }
    for (let j = 0; j < nF; j++) comb[j] = Math.exp(comb[j]);
    // 2) Picos dentro de la banda. Ganador = mayor coincidencia; otros casi igual de
    //    altos = ambigüedad.
    const inBand = [];
    for (let j = 1; j < nF - 1; j++) {
      if (!(comb[j] >= comb[j - 1] && comb[j] > comb[j + 1])) continue;
      const r = refinePeak(comb, j, gLo, df);
      if (r.f >= bandLo && r.f <= bandHi) inBand.push(r);
    }
    if (!inBand.length) return { ok: false, reason: 'sin pico en el rango' };
    inBand.sort((x, y) => y.v - x.v);
    let best = inBand[0];
    // un pico muy débil (las mediciones no coinciden en nada) no es una lectura
    if (best.v < 0.05) return { ok: false, reason: 'no coinciden' };
    let rivals = inBand.slice(1).filter(c => c.v >= 0.6 * best.v && Math.abs(c.f - best.f) > 2.5 / Tmin).slice(0, 8);
    // 3) Desempate entre múltiplos (×2, ×3) con plegado de fase: la velocidad real deja
    //    un perfil limpio de una marca por vuelta en cada medición. Solo se decide si
    //    la diferencia es clara; si no, queda como ambigüedad.
    if (rivals.length) {
      const span = 0.6 / Tmin;
      const pdm = (c) => { if (c.pdm == null) { let t = 0; for (const m of good) t += pdmOptimize(m.prep, c.f, span).score; c.pdm = t / good.length; } return c.pdm; };
      const related = (x, y) => { const r = Math.max(x.f, y.f) / Math.min(x.f, y.f), k = Math.round(r); return (k === 2 || k === 3) && Math.abs(r - k) * Math.min(x.f, y.f) < 2 / Tmin; };
      for (const c of rivals) if (related(c, best) && pdm(c) >= 1.3 * pdm(best)) { rivals = rivals.filter(x => x !== c).concat([best]); best = c; }
      rivals = rivals.filter(c => !(related(c, best) && pdm(best) >= 1.3 * pdm(c)));
    }
    const ambiguous = rivals.length > 0;
    const others = rivals;
    const fRef = refineFreq(good.map(m => m.prep), best.f, 1.5 * df, 3);
    best = { f: Math.min(bandHi, Math.max(bandLo, fRef)), v: best.v };
    const fsList = good.map(m => m.fs);
    // para graficar: solo la banda pedida
    const j0 = Math.max(0, Math.round((bandLo - gLo) / df)), j1 = Math.min(nF - 1, Math.round((bandHi - gLo) / df));
    return {
      ok: true, f: best.f, v: best.v, ambiguous,
      candidates: [best, ...others].slice(0, 5).map(c => c.f).sort((a, b) => a - b),
      comb: comb.slice(j0, j1 + 1), fLo: gLo + j0 * df, df, nUsed: good.length, nRates: distinctRates(good).length, fsList
    };
  }

  // ---------- Vibración (acelerómetro apoyado sobre la máquina) ----------
  // samples: {t:[s], x:[], y:[], z:[]}. El navegador entrega ~60 lecturas/s: hasta
  // ~1800 RPM la lectura es directa; por encima hay alias (se resuelve con la banda).
  // Se descartan las frecuencias que coinciden con la vibración eléctrica (50 y 100 Hz).
  function vibAnalyze(smp, fLo, fHi, opt) {
    opt = opt || {};
    const n = smp.t.length;
    if (n < 60) return { ok: false, reason: 'pocas lecturas' };
    const tm = idealizeTimes(smp.t);
    if (!tm) return { ok: false, reason: 'tiempos inválidos' };
    const tt = Float64Array.from(smp.t);
    // Restar la vibración eléctrica (50, 100, 150 y 200 Hz, que son exactas salvo ±0,1 Hz
    // de la red). Si las lecturas no llegan parejas, esa vibración fuerte se "desparrama"
    // y tapa la del giro: hay que sacarla antes.
    const ax = [Float64Array.from(smp.x), Float64Array.from(smp.y), Float64Array.from(smp.z)];
    for (const A of ax) { let m = 0; for (let i = 0; i < n; i++) m += A[i]; m /= n; for (let i = 0; i < n; i++) A[i] -= m; }
    const mainsHz = opt.mainsHz || 50;
    const tc = tt[0];
    // Con lecturas desparejas las cuatro líneas NO son independientes (el ajuste de
    // 100 Hz "devuelve" parte de la de 50 Hz, que con 62,5 lect/s cae en 12,5 Hz = 750 RPM).
    // Por eso: se estima cada frecuencia sobre el resto ya limpio y al final se ajustan
    // las cuatro juntas (mínimos cuadrados conjuntos) sobre los datos originales.
    const orig = ax.map(A => Float64Array.from(A));
    const basis = (fr) => fr.map(f => {
      const co = new Float64Array(n), si = new Float64Array(n);
      for (let i = 0; i < n; i++) { const ph = TAU * f * (tt[i] - tc); co[i] = Math.cos(ph); si[i] = Math.sin(ph); }
      return [co, si];
    }).flat();
    // ajuste conjunto; devuelve false (sin tocar nada) si las líneas son casi iguales
    // entre sí con estas lecturas (mal condicionado)
    const jointFit = (fr, dry) => {
      const B = basis(fr), P = B.length;
      const G = []; for (let a = 0; a < P; a++) { G.push(new Float64Array(P)); for (let b = 0; b <= a; b++) { let s = 0; for (let i = 0; i < n; i++) s += B[a][i] * B[b][i]; G[a][b] = s; G[b][a] = s; } }
      const res = [];
      for (let q = 0; q < 3; q++) {
        const y = orig[q];
        const M = G.map((r, a) => { let s = 0; for (let i = 0; i < n; i++) s += B[a][i] * y[i]; return [...r, s]; });
        for (let c = 0; c < P; c++) {
          let pv = c; for (let r = c + 1; r < P; r++) if (Math.abs(M[r][c]) > Math.abs(M[pv][c])) pv = r;
          [M[c], M[pv]] = [M[pv], M[c]];
          if (!(Math.abs(M[c][c]) > 0.05 * n / 2)) return false;
          for (let r = 0; r < P; r++) if (r !== c) { const fct = M[r][c] / M[c][c]; if (fct) for (let k = c; k <= P; k++) M[r][k] -= fct * M[c][k]; }
        }
        const A = Float64Array.from(y);
        for (let a = 0; a < P; a++) { const w = M[a][P] / M[a][a]; for (let i = 0; i < n; i++) A[i] -= w * B[a][i]; }
        res.push(A);
      }
      if (dry) { let e = 0; for (const A of res) for (let i = 0; i < n; i++) e += A[i] * A[i]; return e; }
      for (let q = 0; q < 3; q++) ax[q] = res[q];
      return true;
    };
    // la red tiene UNA frecuencia (50 Hz ± 0,15); sus armónicas son múltiplos exactos
    const linePow = (A, f) => { let c = 0, sn = 0; for (let i = 0; i < n; i++) { const ph = TAU * f * (tt[i] - tc); c += A[i] * Math.cos(ph); sn += A[i] * Math.sin(ph); } return c * c + sn * sn; };
    // frecuencia de la red: la que deja MENOS resto al restar 50+100 juntas
    const resid = (f) => { const e = jointFit([f, 2 * f], true); return e === false ? Infinity : e; };
    let f1 = mainsHz, be = Infinity;
    for (let f = mainsHz - 0.15; f <= mainsHz + 0.15 + 1e-9; f += 0.002) { const e = resid(f); if (e < be) { be = e; f1 = f; } }
    for (let step = 0.0005; step >= 0.00002; step /= 4) {
      const c = f1;
      for (let j = -4; j <= 4; j++) { const f = c + j * step; const e = resid(f); if (e < be) { be = e; f1 = f; } }
    }
    const lines = [f1, 2 * f1];
    if (!jointFit(lines)) jointFit([2 * f1]);
    // 150 y 200 Hz solo si están de verdad y se pueden separar de las otras
    for (const k of [3, 4]) {
      let rms = 0, p = 0;
      for (const A of ax) { for (let i = 0; i < n; i++) rms += A[i] * A[i]; p += linePow(A, k * f1); }
      const amp = 2 * Math.sqrt(p / 3) / n, floor = 2 * Math.sqrt(rms / (3 * n)) / Math.sqrt(n);
      if (amp > 6 * floor && jointFit([...lines, k * f1])) lines.push(k * f1);
    }
    const frames = [];
    for (let i = 0; i < n; i++) frames.push(Float32Array.of(ax[0][i], ax[1][i], ax[2][i]));
    const prep = prepare(frames, tt, 3);
    const T = prep.T, fs = tm.fsEff;
    if (T < 2) return { ok: false, reason: 'ventana corta' };
    const lo = Math.max(fLo, 1.5 / T), hi = fHi;
    const df = 1 / (6 * T);
    const gLo = Math.max(0.05, lo - 3 / T);
    const nF = Math.floor((hi + 3 / T - gLo) / df) + 1;
    if (nF < 3) return { ok: false, reason: 'rango vacío' };
    const sp = spectrum(prep, gLo, df, nF);
    const mains = opt.mainsHz || 50;
    const tolE = Math.max(0.35, 1.2 / T), tolD = Math.max(0.5, 2 / T);
    // el ritmo "de grilla" solo vale si las lecturas son de verdad regulares (con huecos)
    const fsSet = [fs]; if (tm.fsBase > 0 && !tm.irregular && tm.jitter < 0.08 * tm.period && Math.abs(tm.fsBase - fs) > 0.3) fsSet.push(tm.fsBase);
    const banned = (f) => {
      const a = aliasOf(f, fs);
      if (a < tolD) return true;                                   // deriva / casi congelado
      // red eléctrica: con el ritmo promedio y con el ritmo real de las lecturas
      // (si se pierden lecturas, el promedio baja pero el alias sigue el ritmo real)
      for (const fr of fsSet) {
        const af = aliasOf(f, fr);
        for (const k of [1, 2]) if (Math.abs(af - aliasOf(k * mains, fr)) < tolE) return true;
      }
      return false;
    };
    // ruido de referencia: espectro aparente completo (0..fs/2)
    const nA = Math.floor((fs / 2 - 0.3) / df);
    const spA = nA > 10 ? spectrum(prep, 0.3, df, nA) : sp;
    const ref = median(Array.from(spA).filter((v, j) => !banned(0.3 + j * df))) || 1e-12;
    const all = [];
    for (let j = 1; j < nF - 1; j++) {
      if (!(sp[j] >= sp[j - 1] && sp[j] > sp[j + 1])) continue;
      const r = refinePeak(sp, j, gLo, df);
      r.banned = banned(r.f);
      all.push(r);
    }
    // un pico al lado de otro más fuerte que cae en zona prohibida es solo su "falda":
    // tampoco sirve (si no, se leería una velocidad corrida)
    const peaks = all.filter(r => !r.banned && r.f >= lo && r.f <= hi &&
      !all.some(b => b.banned && b.v > r.v && Math.abs(b.f - r.f) < 4 / T));
    if (!peaks.length) return { ok: false, reason: 'sin pico', fs, T, sp, fLo: gLo, df };
    peaks.sort((a, b) => b.v - a.v);
    const best = peaks[0];
    const rivals = peaks.slice(1).filter(c => c.v >= 0.6 * best.v && Math.abs(c.f - best.f) > 2.5 / T);
    // ¿El pico elegido puede ser el 2× o 3× de otro pico fuerte, "plegado" por las
    // pocas lecturas por segundo? Entonces no es confiable.
    const apPeaks = [];
    for (let j = 1; j < spA.length - 1; j++) if (spA[j] >= spA[j - 1] && spA[j] > spA[j + 1]) apPeaks.push({ a: 0.3 + j * df, v: spA[j] });
    const aBest = aliasOf(best.f, fs), vBest = spA.length > 2 ? spA[Math.min(spA.length - 1, Math.max(0, Math.round((aBest - 0.3) / df)))] : best.v;
    let harmonicOf = null;
    for (const p of apPeaks) {
      if (Math.abs(p.a - aBest) < 2 / T || p.v < 0.3 * vBest) continue;
      // solo importa si ese otro pico podría ser la velocidad real DENTRO del rango buscado
      let fits = false;
      for (let k = 0; k <= Math.ceil(hi / fs) + 1 && !fits; k++) for (const sg of [1, -1]) {
        const f = Math.abs(sg * p.a + k * fs);
        if (f >= lo && f <= hi && Math.abs(f - best.f) > 2 / T) { fits = true; break; }
      }
      if (!fits || p.v < 8 * ref) continue;
      for (const h of [2, 3]) if (Math.abs(aliasOf(h * p.a, fs) - aBest) < 2 / T) { harmonicOf = { a: p.a, h, banned: banned(p.a) }; break; }
      if (harmonicOf) break;
    }
    const f = refineFreq([prep], best.f, 1.5 * df, 1);
    return {
      ok: true, f: Math.min(hi, Math.max(lo, f)), snr: best.v / ref, fs, T, n, apparent: aliasOf(f, fs),
      model: { prep, T },
      ambiguous: rivals.length > 0 || !!harmonicOf, harmonicOf,
      candidates: [best, ...rivals].slice(0, 5).map(c => c.f).sort((a, b) => a - b),
      sp, fLo: gLo, df, valid: best.v / ref >= 15 && !(harmonicOf && harmonicOf.banned)
    };
  }

  // ¿Las frecuencias de muestreo son lo bastante distintas para aportar información?
  function distinctRates(meas) {
    const out = [];
    for (const m of meas) {
      if (!m || !m.ok) continue;
      if (!out.some(r => Math.abs(r - m.fs) / r < 0.025)) out.push(m.fs);
    }
    return out;
  }


  // ================= Seguimiento de ÁNGULO (anillos alrededor del eje) =================
  // Se muestrean anillos alrededor del centro de giro (donde tocó el usuario). Entre dos
  // fotos seguidas se busca cuánto rotó el patrón (correlación circular): es lo mismo
  // que ve el ojo con un estroboscopio (la pieza "avanza" o "retrocede" despacio).
  function makePolarLUT(size, NR, NA, r0, r1) {
    const c = (size - 1) / 2, M = NR * NA;
    const idx = new Int32Array(M), w = new Float32Array(M * 4);
    for (let r = 0; r < NR; r++) {
      const rad = (r0 + (r1 - r0) * (NR > 1 ? r / (NR - 1) : 0)) * size;
      for (let a = 0; a < NA; a++) {
        const ang = TAU * a / NA;
        const x = Math.min(size - 1.001, Math.max(0, c + rad * Math.cos(ang)));
        const y = Math.min(size - 1.001, Math.max(0, c + rad * Math.sin(ang)));
        const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, m = r * NA + a;
        idx[m] = y0 * size + x0;
        w[4 * m] = (1 - fx) * (1 - fy); w[4 * m + 1] = fx * (1 - fy); w[4 * m + 2] = (1 - fx) * fy; w[4 * m + 3] = fx * fy;
      }
    }
    return { size, NR, NA, idx, w };
  }
  // L: luminancia size×size. Devuelve el perfil de cada anillo (sin su media).
  function samplePolar(L, lut) {
    const { size, NR, NA, idx, w } = lut, out = new Float32Array(NR * NA);
    for (let m = 0; m < NR * NA; m++) {
      const i = idx[m];
      out[m] = L[i] * w[4 * m] + L[i + 1] * w[4 * m + 1] + L[i + size] * w[4 * m + 2] + L[i + size + 1] * w[4 * m + 3];
    }
    for (let r = 0; r < NR; r++) {
      let s = 0;
      for (let a = 0; a < NA; a++) s += out[r * NA + a];
      const mu = s / NA;
      for (let a = 0; a < NA; a++) out[r * NA + a] -= mu;
    }
    return out;
  }
  // frames: perfiles polares; N: marcas por vuelta (simetría del patrón).
  // Devuelve la frecuencia aparente CON SIGNO (positivo = horario en la imagen).
  function polarMeasure(frames, times, opt) {
    opt = opt || {};
    const n = frames.length, NA = opt.NA, NR = opt.NR;
    if (n < 20) return { ok: false, reason: 'pocos cuadros' };
    const tm = idealizeTimes(times);
    if (!tm) return { ok: false, reason: 'tiempos inválidos' };
    const t = opt.trustTimes ? Float64Array.from(times) : tm.t;
    const per = tm.period;
    // 0) Cada anillo se descompone en armónicos angulares (cuántas veces se repite el
    //    dibujo en una vuelta). Se conservan del 2 al MMAX:
    //    - el 0 es el brillo medio (cambia con la luz),
    //    - el 1 es lo que produce el TEMBLOR de la mano (desplazar algo redondo hace un
    //      lado más claro y el otro más oscuro),
    //    - los muy altos son detalle fino: alambres de la rejilla, textura, ruido.
    //    Todo lo que sigue (comparar fotos, alinearlas) se hace sobre estos números:
    //    girar el dibujo un ángulo θ multiplica el armónico m por e^(−i·m·θ).
    const MMAX = Math.min(24, Math.floor(NA / 4)), MM = MMAX + 1;
    const cosT = [], sinT = [];
    for (let m = 0; m <= MMAX; m++) {
      const c = new Float64Array(NA), sn = new Float64Array(NA);
      for (let a = 0; a < NA; a++) { c[a] = Math.cos(TAU * m * a / NA); sn[a] = Math.sin(TAU * m * a / NA); }
      cosT.push(c); sinT.push(sn);
    }
    const ZR = [], ZI = [];   // z = cr − i·ci  (dibujo = Re(z·e^(i·m·a)))
    for (let i = 0; i < n; i++) {
      const f = frames[i], zr = new Float64Array(NR * MM), zi = new Float64Array(NR * MM);
      for (let r = 0; r < NR; r++) for (let m = 2; m <= MMAX; m++) {
        let cr = 0, ci = 0;
        const ct = cosT[m], st = sinT[m];
        for (let a = 0; a < NA; a++) { const v = f[r * NA + a]; cr += v * ct[a]; ci += v * st[a]; }
        zr[r * MM + m] = cr * 2 / NA; zi[r * MM + m] = -ci * 2 / NA;
      }
      ZR.push(zr); ZI.push(zi);
    }
    // 1) quitar lo que NO gira (promedio de la ventana: rejilla, logo fijo, carcasa…)
    {
      const mr = new Float64Array(NR * MM), mi = new Float64Array(NR * MM);
      for (let i = 0; i < n; i++) for (let k = 0; k < mr.length; k++) { mr[k] += ZR[i][k] / n; mi[k] += ZI[i][k] / n; }
      for (let i = 0; i < n; i++) for (let k = 0; k < mr.length; k++) { ZR[i][k] -= mr[k]; ZI[i][k] -= mi[k]; }
    }
    // 2) energía por armónico de lo que se mueve
    const Pm = new Float64Array(MM);
    for (let i = 0; i < n; i++) for (let r = 0; r < NR; r++) for (let m = 2; m <= MMAX; m++) {
      const k = r * MM + m; Pm[m] += ZR[i][k] ** 2 + ZI[i][k] ** 2;
    }
    let Ptot = 0; for (let m = 2; m <= MMAX; m++) Ptot += Pm[m];
    if (!(Ptot > 0)) return { ok: false, reason: 'sin detalle' };
    if (opt.debugPm) opt.debugPm.push(Array.from(Pm).map(v => +(v / Ptot).toFixed(3)));

    // --- seguimiento suponiendo que lo que gira tiene N piezas iguales ---
    const t0 = t[0], Ttot = t[n - 1] - t0;
    const cache = {};
    const track = (N, lookHidden) => {
      if (cache[N] && !lookHidden) return cache[N];
      const ms = []; for (let m = 2; m <= MMAX; m++) if (m % N === 0) ms.push(m);
      if (!ms.length) return { ok: false, reason: 'sin detalle', N };
      // anillos con detalle que se mueve (cada uno pesa lo mismo; los lisos no cuentan)
      const Er = new Float64Array(NR);
      for (let i = 0; i < n; i++) for (let r = 0; r < NR; r++) for (const m of ms) { const k = r * MM + m; Er[r] += ZR[i][k] ** 2 + ZI[i][k] ** 2; }
      const Emax = Math.max(...Er);
      if (!(Emax > 0)) return { ok: false, reason: 'sin detalle', N };
      const w2 = Array.from(Er, e => e >= 0.15 * Emax ? n / e : 0);
      const rings = [];
      for (let r = 0; r < NR; r++) if (w2[r] > 0) rings.push(r);
      const Ei = new Float64Array(n);
      for (let i = 0; i < n; i++) { let e = 0; for (const r of rings) for (const m of ms) { const k = r * MM + m; e += w2[r] * (ZR[i][k] ** 2 + ZI[i][k] ** 2); } Ei[i] = e; }
      // correlación entre fotos seguidas para giros de −medio patrón a +medio patrón
      const S = Math.floor(NA / (2 * N)), J = 2 * S + 1;
      const cj = new Float64Array(J * ms.length), sj = new Float64Array(J * ms.length);
      for (let j = 0; j < J; j++) for (let q = 0; q < ms.length; q++) { const ph = TAU * ms[q] * (j - S) / NA; cj[j * ms.length + q] = Math.cos(ph); sj[j * ms.length + q] = Math.sin(ph); }
      const Xr = new Float64Array(ms.length), Xi = new Float64Array(ms.length), cs = new Float64Array(J);
      const cyc = [], qs = [], dts = [];
      let pairs = 0, secPairs = 0;
      const kVotes = {};
      for (let i = 1; i < n; i++) {
        const dt = t[i] - t[i - 1];
        if (Math.abs(dt / per - 1) > 0.12) continue;     // cuadro perdido o ritmo distinto: ese par no sirve
        pairs++;
        if (!(Ei[i] > 0 && Ei[i - 1] > 0)) continue;
        Xr.fill(0); Xi.fill(0);
        for (const r of rings) for (let q = 0; q < ms.length; q++) {
          const k = r * MM + ms[q], ar = ZR[i][k], ai = ZI[i][k], br = ZR[i - 1][k], bi = ZI[i - 1][k];
          Xr[q] += w2[r] * (ar * br + ai * bi); Xi[q] += w2[r] * (ai * br - ar * bi);
        }
        for (let j = 0; j < J; j++) { let acc = 0; const o = j * ms.length; for (let q = 0; q < ms.length; q++) acc += Xr[q] * cj[o + q] - Xi[q] * sj[o + q]; cs[j] = acc; }
        let bi = 0;
        for (let k = 1; k < J; k++) if (cs[k] > cs[bi]) bi = k;
        let sh = bi - S;
        if (bi > 0 && bi < J - 1) {
          const y0 = cs[bi - 1], y1 = cs[bi], y2 = cs[bi + 1], d = y0 - 2 * y1 + y2;
          if (d < 0) sh += Math.max(-0.5, Math.min(0.5, 0.5 * (y0 - y2) / d));
        }
        const q = cs[bi] / Math.sqrt(Ei[i] * Ei[i - 1]);
        // ¿otra coincidencia casi igual de buena en otro ángulo? → piezas iguales no detectadas
        if (lookHidden && cs[bi] > 0) {
          let bj = -1;
          for (let k = 1; k < J - 1; k++) {
            let d = Math.abs(k - bi); d = Math.min(d, NA - d);
            if (d < NA / 24 || !(cs[k] >= cs[k - 1] && cs[k] >= cs[k + 1])) continue;
            if (bj < 0 || cs[k] > cs[bj]) bj = k;
          }
          if (bj >= 0 && cs[bj] >= 0.7 * cs[bi]) {
            secPairs++;
            let d = Math.abs(bj - bi); d = Math.min(d, NA - d);
            const kk = Math.round(NA / d);
            if (kk >= 2 && kk <= 12) kVotes[kk] = (kVotes[kk] || 0) + 1;
          }
        }
        if (q < 0.3) continue;
        cyc.push(sh * N / NA);                           // ciclos del patrón por cuadro (−0,5..0,5)
        qs.push(q); dts.push(dt);
      }
      if (lookHidden && pairs >= 10 && secPairs >= 0.35 * pairs) {
        const ks = Object.keys(kVotes).map(Number).sort((a, b) => kVotes[b] - kVotes[a]);
        const k = ks.length && kVotes[ks[0]] >= 0.5 * secPairs ? ks[0] : 0;
        return { ok: false, reason: k ? 'simetría oculta' : 'simetría dudosa', hiddenN: k, N };
      }
      if (pairs < 10 || cyc.length < 0.6 * pairs) return (cache[N] = { ok: false, reason: 'no se puede seguir el giro', q: qs.length ? median(qs) : 0, validFrac: pairs ? cyc.length / pairs : 0, N, coherence: 0 });
      // media circular (+0,49 y −0,49 ciclos están cerca)
      let sc = 0, ss = 0;
      for (const c of cyc) { sc += Math.cos(TAU * c); ss += Math.sin(TAU * c); }
      const cm = Math.atan2(ss, sc) / TAU;
      const dev = cyc.map(c => { let d = c - cm; d -= Math.round(d); return d; });
      const ad = dev.map(Math.abs).sort((a, b) => a - b);
      const lim = Math.max(0.02, 3 * ad[Math.floor(ad.length / 2)] * 1.4826);
      let sd = 0, sd2 = 0, sdt = 0, kept = 0;
      for (let i = 0; i < dev.length; i++) if (Math.abs(dev[i]) <= lim) { sd += dev[i]; sd2 += dev[i] * dev[i]; sdt += dts[i]; kept++; }
      if (kept < 8) return (cache[N] = { ok: false, reason: 'seguimiento inestable', N, coherence: 0 });
      const cBar = cm + sd / kept, dtBar = sdt / kept;
      const sdev = Math.sqrt(Math.max(0, sd2 / kept - (sd / kept) * (sd / kept)));
      let fa = cBar / dtBar;                             // ciclos del patrón por segundo, con signo
      let sigma = 3 * sdev / Math.sqrt(kept) / dtBar;
      // 3) Ajuste global: «des-rotar» todas las fotos con una velocidad de prueba y ver con
      //    cuál quedan todas alineadas (como girar la perilla del estroboscopio hasta que
      //    la imagen se congela, pero usando toda la ventana)
      const ar = new Float64Array(NR * ms.length), ai = new Float64Array(NR * ms.length);
      const coh = (f, i0, i1) => {
        ar.fill(0); ai.fill(0);
        for (let i = i0; i < i1; i++) {
          const th = TAU * (f / N) * (t[i] - t0);
          for (let q = 0; q < ms.length; q++) {
            const c = Math.cos(ms[q] * th), sn = Math.sin(ms[q] * th);
            for (const r of rings) {
              const k = r * MM + ms[q], zr = ZR[i][k], zi = ZI[i][k], o = r * ms.length + q;
              ar[o] += zr * c - zi * sn; ai[o] += zr * sn + zi * c;
            }
          }
        }
        let e = 0;
        for (const r of rings) for (let q = 0; q < ms.length; q++) { const o = r * ms.length + q; e += w2[r] * (ar[o] ** 2 + ai[o] ** 2); }
        return e;
      };
      const refine = (f0, span, i0, i1, steps) => {
        const h = 2 * span / steps;
        let bf = f0, be = -1;
        for (let i = 0; i <= steps; i++) { const f = f0 - span + i * h, e = coh(f, i0, i1); if (e > be) { be = e; bf = f; } }
        const h2 = h / 10;
        let bf2 = bf, be2 = be;
        for (let i = -10; i <= 10; i++) { const f = bf + i * h2, e = coh(f, i0, i1); if (e > be2) { be2 = e; bf2 = f; } }
        const ya = coh(bf2 - h2, i0, i1), yc = coh(bf2 + h2, i0, i1), dd = ya - 2 * be2 + yc;
        if (dd < 0) bf2 += Math.max(-0.5, Math.min(0.5, 0.5 * (ya - yc) / dd)) * h2;
        return { f: bf2, e: be2 };
      };
      const span = Math.max(3 * sigma, 0.3);
      const full = refine(fa, span, 0, n, 60);
      let et = 0; for (let i = 0; i < n; i++) et += Ei[i];
      const coherence = et > 0 ? full.e / (n * et) : 0;
      if (Math.abs(full.f - fa) <= span) {
        // incertidumbre medida con los datos: cuatro cuartos de la ventana por separado
        const sub = [];
        for (let qq = 0; qq < 4; qq++) {
          const i0 = Math.floor(qq * n / 4), i1 = Math.floor((qq + 1) * n / 4);
          if (i1 - i0 >= 6) sub.push(refine(full.f, Math.max(1.2 / Ttot, 0.1), i0, i1, 30).f);
        }
        fa = full.f;
        let sq = 0;
        if (sub.length >= 2) { const mu = sub.reduce((x, y) => x + y, 0) / sub.length; for (const v of sub) sq += (v - mu) ** 2; sq = Math.sqrt(sq / (sub.length - 1)); }
        // un cuarto tiene 1/4 del tiempo: su error es ~8 veces el de la ventana entera
        sigma = Math.max(0.05 / Ttot, sq / 4);
      }
      return (cache[N] = {
        ok: true, kind: 'polar', fa, sigma, q: median(qs), validFrac: kept / pairs, fs: 1 / per, T: Ttot, n,
        cyclesPerFrame: fa * dtBar, spread: sdev, rings: rings.length, coherence, N
      });
    };

    // 4) ¿Cuántas piezas iguales tiene lo que gira?
    //    Suponer MÁS de las que hay es seguro (solo agrega velocidades posibles); suponer
    //    MENOS da lecturas equivocadas. Regla:
    //    - simetría clara (3 aspas nítidas, 4 rayos) → esa;
    //    - ninguna simetría y el seguimiento con 1 pieza es bueno → 1;
    //    - si hay duda → se siguen las hipótesis 1…6 y se informan TODAS las velocidades
    //      que permiten (la real queda incluida; Vibración o el dato de chapa eligen).
    const gcd = (x, y) => y ? gcd(y, x % y) : x, lcm = (x, y) => x / gcd(x, y) * y;
    const valid = (r) => r && r.ok && r.q >= 0.45 && r.validFrac >= 0.6 && r.coherence >= 0.18;
    const pack = (hyps, sure, info) => {
      const ok = hyps.filter(valid);
      if (!ok.length) {
        const any = hyps.find(h => h && h.ok) || hyps[0] || { ok: false, reason: 'no se puede seguir el giro' };
        return Object.assign({}, any, { ok: false, reason: any.ok ? 'seguimiento débil' : (any.reason || 'no se puede seguir el giro'), hyps: [], symSure: sure }, info);
      }
      ok.sort((x, y) => y.coherence - x.coherence);
      return Object.assign({}, ok[0], { hyps: ok, symSure: sure && ok.length === 1 }, info);
    };
    if (opt.N > 0) return pack([track(opt.N, false)], true, {});
    //  a) energía: ¿los armónicos múltiplos de k se destacan sobre sus VECINOS? (comparar
    //     con los vecinos cancela que los armónicos bajos siempre tengan más energía)
    const lc = (k) => {
      let sw = 0, sl = 0;
      for (let m = Math.max(k, 3); m < MMAX; m += k) {
        if (!(Pm[m] > 0)) continue;
        const nb = (Pm[m - 1] + Pm[m + 1]) / 2;
        sw += Pm[m]; sl += Pm[m] * Math.log(Pm[m] / Math.max(nb, 1e-9 * Ptot));
      }
      return sw > 0 ? Math.exp(sl / sw) : 0;
    };
    const meanOn = (d, k) => { let p = 0, c = 0; for (let m = Math.max(d, 2); m <= MMAX; m += d) if (m % k) { p += Pm[m]; c++; } return c ? p / c : 0; };
    const meanK = (k) => { let p = 0, c = 0; for (let m = k; m <= MMAX; m += k) { p += Pm[m]; c++; } return c ? p / c : 0; };
    const divisorOk = (k) => { for (let d = 2; d < k; d++) if (k % d === 0 && meanOn(d, k) >= 0.5 * meanK(k)) return false; return true; };
    // b) con simetría k de verdad, casi toda la energía está en los múltiplos de k.
    //    (sin esto, 3 aspas «parecen» 7: el armónico 21 es múltiplo de 3 y de 7)
    const cover = (k) => { let a = 0, t = 0; for (let m = 2; m <= MMAX; m++) { if (!(Pm[m] > 0)) continue; t += Pm[m]; if (m % k === 0) a += Pm[m]; } return t > 0 ? a / t : 0; };
    const R = {}, C = {};
    for (let k = 2; k <= 12; k++) { R[k] = lc(k); C[k] = cover(k); }
    const plaus = Object.keys(R).map(Number).filter(k => R[k] >= 1.6 && C[k] >= 0.35 && divisorOk(k));
    const info = { plaus, symR: R, symC: C };
    // simetría clara: la mayor k con contraste fuerte que además junta la energía
    let kStrong = 0;
    for (let k = 12; k >= 2; k--) if (R[k] >= 4 && C[k] >= 0.45 && divisorOk(k)) { kStrong = k; break; }
    if (kStrong) {
      const r = track(kStrong, false);
      if (valid(r)) return pack([r], true, info);
    }
    // sin ninguna señal de simetría: 1 pieza, si se sigue bien y sin coincidencias repetidas
    if (!plaus.length) {
      const r1 = track(1, true);
      if (r1.reason === 'simetría oculta' || r1.reason === 'simetría dudosa') info.hidden = r1.hiddenN || 0;
      else if (valid(r1) && r1.coherence >= 0.35) return pack([r1], true, info);
    }
    // duda: todas las hipótesis razonables
    const hyps = [];
    for (let k = 1; k <= 6; k++) hyps.push(track(k, false));
    if (kStrong > 6) hyps.push(track(kStrong, false));
    // una N que no es divisor ni múltiplo de la mejor y sigue mucho peor suele ser un
    // «fantasma» (lee el armónico N±1 de la mejor): da velocidades falsas N_b/N·f
    const okH = hyps.filter(valid);
    if (okH.length > 1) {
      const b = okH.reduce((x, y) => (y.coherence > x.coherence ? y : x));
      return pack(okH.filter(h => h === b || b.N % h.N === 0 || h.N % b.N === 0 || h.coherence >= 0.7 * b.coherence), false, info);
    }
    return pack(hyps, false, info);
  }

  // Centro de giro automático: el promedio de muchas fotos de algo que gira son círculos
  // concéntricos alrededor del centro real. Se busca el centro con anillos más parejos.
  function makePolarLUTAt(size, cx, cy, NR, NA, r0, r1) {
    const M = NR * NA, idx = new Int32Array(M), w = new Float32Array(M * 4);
    for (let r = 0; r < NR; r++) {
      const rad = (r0 + (r1 - r0) * (NR > 1 ? r / (NR - 1) : 0)) * size;
      for (let a = 0; a < NA; a++) {
        const ang = TAU * a / NA;
        const x = Math.min(size - 1.001, Math.max(0, cx + rad * Math.cos(ang)));
        const y = Math.min(size - 1.001, Math.max(0, cy + rad * Math.sin(ang)));
        const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, m = r * NA + a;
        idx[m] = y0 * size + x0;
        w[4 * m] = (1 - fx) * (1 - fy); w[4 * m + 1] = fx * (1 - fy); w[4 * m + 2] = (1 - fx) * fy; w[4 * m + 3] = fx * fy;
      }
    }
    return { size, NR, NA, idx, w };
  }
  // Obturador rodante: cada fila (o columna) de la foto se toma un poco más tarde que la
  // anterior, y lo que gira sale «torcido». Si el giro es f (vueltas/s, con signo) y la
  // lectura recorre la zona en tau segundos, un punto a distancia u del centro (en el eje
  // de lectura) quedó registrado con un ángulo corrido kap·u, kap = 2π·f·tau/size.
  // Esta tabla toma cada ángulo «verdadero» del lugar donde realmente quedó en la foto.
  function makePolarLUTRS(size, cx, cy, NR, NA, r0, r1, kap, axis) {
    const M = NR * NA, idx = new Int32Array(M), w = new Float32Array(M * 4);
    for (let r = 0; r < NR; r++) {
      const rad = (r0 + (r1 - r0) * (NR > 1 ? r / (NR - 1) : 0)) * size;
      for (let a = 0; a < NA; a++) {
        const ac = TAU * a / NA;
        let ang = ac;
        for (let it = 0; it < 20; it++) {
          const u = axis === 'x' ? Math.cos(ang) : Math.sin(ang), du = axis === 'x' ? -Math.sin(ang) : Math.cos(ang);
          const g = ang - kap * rad * u - ac, dg = 1 - kap * rad * du;
          if (!(Math.abs(dg) > 1e-6)) break;
          ang -= g / dg;
        }
        const x = Math.min(size - 1.001, Math.max(0, cx + rad * Math.cos(ang)));
        const y = Math.min(size - 1.001, Math.max(0, cy + rad * Math.sin(ang)));
        const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, m = r * NA + a;
        idx[m] = y0 * size + x0;
        w[4 * m] = (1 - fx) * (1 - fy); w[4 * m + 1] = fx * (1 - fy); w[4 * m + 2] = (1 - fx) * fy; w[4 * m + 3] = fx * fy;
      }
    }
    return { size, NR, NA, idx, w };
  }
  // Barrido de obturador rodante: se prueba corregir la torcedura para distintas
  // velocidades CON SIGNO (sin alias: la torcedura depende de la velocidad real) y se
  // queda la que deja el giro más rígido (mayor coherencia). Da la medición corregida
  // (cantidad de aspas bien contada) y una estimación gruesa de la velocidad real.
  function rsScan(imgs, size, times, opt) {
    const tau = opt.tau, fmax = opt.fmax, axis = opt.axis || 'x';
    const meas = (f) => {
      const m = polarFromImages(imgs, size, times, { trustTimes: opt.trustTimes, rs: { kap: TAU * f * tau / size, axis }, center: opt.center });
      return { f, coh: m.ok ? m.coherence : 0, m };
    };
    const step = (opt.stepDeg || 30) / 360 / tau;
    const nSt = Math.ceil(fmax / step);
    const all = [];
    for (let i = -nSt; i <= nSt; i++) all.push(meas(i * step));
    let best = all.reduce((x, y) => (y.coh > x.coh ? y : x));
    // afinar alrededor del mejor
    for (const df of [-step / 3, step / 3]) { const r = meas(best.f + df); all.push(r); if (r.coh > best.coh) best = r; }
    const at = (f) => { let b = null; for (const r of all) if (!b || Math.abs(r.f - f) < Math.abs(b.f - f)) b = r; return b.coh; };
    return { best, coh0: at(0), cohOpp: at(-best.f), n: all.length };
  }
  function findCenter(meanImg, size, r0, r1) {
    const c0 = (size - 1) / 2, NRc = 6, NAc = 48;
    const asym = (cx, cy) => {
      const lut = makePolarLUTAt(size, cx, cy, NRc, NAc, r0, r1);
      const p = samplePolar(meanImg, lut);
      let e = 0; for (let m = 0; m < p.length; m++) e += p[m] * p[m];
      return e;
    };
    let best = { x: c0, y: c0, e: asym(c0, c0) };
    const e0 = best.e;
    const R = Math.round(size * 0.1);
    for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
      const e = asym(c0 + dx, c0 + dy); if (e < best.e) best = { x: c0 + dx, y: c0 + dy, e };
    }
    for (let dy = -1.5; dy <= 1.5; dy += 0.5) for (let dx = -1.5; dx <= 1.5; dx += 0.5) {
      const e = asym(best.x + dx, best.y + dy); if (e < best.e) best = { x: best.x + dx, y: best.y + dy, e };
    }
    best.gain = e0 > 0 ? best.e / e0 : 1;
    return best;
  }
  // Medición completa desde imágenes de la zona (size×size, luminancia 0..255)
  function polarFromImages(imgs, size, times, opt) {
    opt = opt || {};
    const NR = opt.NR || 8, NA = opt.NA || 180, r0 = opt.r0 || 0.06, r1 = opt.r1 || 0.46;
    // solo el tramo con ritmo de fotos constante
    {
      const seg = steadySegment(times);
      if (seg.i1 - seg.i0 + 1 < imgs.length) {
        if (seg.i1 - seg.i0 + 1 < 20 || seg.len < 2) return { ok: false, reason: 'fps inestables' };
        imgs = imgs.slice(seg.i0, seg.i1 + 1); times = Array.prototype.slice.call(times, seg.i0, seg.i1 + 1);
      }
    }
    const n = imgs.length;
    if (n < 20) return { ok: false, reason: 'pocos cuadros' };
    // con corrección de obturador rodante: un solo centro (el ya elegido) y tabla corregida
    if (opt.rs) {
      const c0 = (size - 1) / 2;
      const cx = opt.center ? opt.center.x * size : c0, cy = opt.center ? opt.center.y * size : c0;
      const lut = makePolarLUTRS(size, cx, cy, NR, NA, r0, r1, opt.rs.kap, opt.rs.axis);
      const m = polarMeasure(imgs.map(im => samplePolar(im, lut)), times, { NA, NR, N: opt.N || 0, trustTimes: opt.trustTimes });
      m.center = { x: cx / size, y: cy / size, auto: !!(opt.center && opt.center.auto) };
      return m;
    }
    const meanImg = new Float32Array(size * size);
    for (const im of imgs) for (let i = 0; i < size * size; i++) meanImg[i] += im[i] / n;
    const c0 = (size - 1) / 2;
    const centers = [{ x: c0, y: c0, auto: false }];
    const fc = findCenter(meanImg, size, r0, r1);
    if (Math.hypot(fc.x - c0, fc.y - c0) > 1 && fc.gain < 0.8) centers.push({ x: fc.x, y: fc.y, auto: true });
    const polar = centers.map(c => imgs.map(im => samplePolar(im, makePolarLUTAt(size, c.x, c.y, NR, NA, r0, r1))));
    // 1) cuántas piezas iguales (aspas/rayos): se decide primero, con el centro que mejor
    //    muestra la simetría, y después se usa la MISMA N para comparar los centros
    //    (una medición con N=1 y otra con N=3 no son comparables)
    let best = null;
    centers.forEach((c, i) => {
      const m = polarMeasure(polar[i], times, { NA, NR, N: opt.N || 0, trustTimes: opt.trustTimes });
      m.center = { x: c.x / size, y: c.y / size, auto: c.auto };
      if (!best || (m.ok && (!best.ok || m.coherence > best.coherence))) best = m;
    });
    return best;
  }

  // Velocidades reales compatibles con lo que se vio en una o varias mediciones.
  // f = |fa + k·fs| (k entero). dir: +1 horario, -1 antihorario, 0 desconocido.
  function solvePolar(meas, lo, hi, dir) {
    // cada medición puede traer varias hipótesis de cantidad de piezas (N): vale la unión
    const expand = (m) => (m.hyps && m.hyps.length ? m.hyps : [m]);
    const good = meas.filter(m => m && m.ok).map(m => ({ m, hs: expand(m).filter(h => h.ok && h.q >= 0.45 && h.validFrac >= 0.6 && (h.coherence == null || h.coherence >= 0.18)) })).filter(x => x.hs.length);
    if (!good.length) return { ok: false, reason: 'sin seguimiento' };
    // casi congelado: el patrón casi no se mueve entre fotos (en ninguna hipótesis)
    for (const g of good) g.hs = g.hs.filter(h => Math.abs(h.fa) >= 0.06 && Math.abs(h.cyclesPerFrame) >= 0.004);
    const moving = good.filter(g => g.hs.length);
    if (!moving.length) return { ok: false, reason: 'quieto', fa: good[0].m.fa };
    // lo, hi: velocidad de giro (vueltas/s). La cámara ve el patrón, que se repite N
    // veces por vuelta: N·giro = |fa + k·fs|.  Cerca de medio patrón por foto no se sabe
    // el sentido: esa hipótesis aporta las dos posibilidades (sin signo).
    const candsOf = (h) => {
      const Nm = h.N || 1, out = [], nearNyq = Math.abs(h.cyclesPerFrame) > 0.42;
      const tol = Math.max(nearNyq ? 0.1 : 0.01, 4 * h.sigma) / Nm;
      const kMax = Math.ceil((hi * Nm + Math.abs(h.fa)) / h.fs) + 1;
      for (const sg of nearNyq ? [1, -1] : [1]) for (let k = -kMax; k <= kMax; k++) {
        const w = sg * h.fa + k * h.fs, f = Math.abs(w) / Nm, d = nearNyq ? 0 : Math.sign(w);
        if (dir && d && d !== dir) continue;
        if (f >= lo - tol && f <= hi + tol && f > 0) out.push({ f, d, tol: tol + Math.abs(k) * h.fs * 2e-4 / Nm, N: Nm });
      }
      return out;
    };
    const candsM = (g) => [].concat(...g.hs.map(candsOf));
    moving.sort((x, y) => Math.min(...x.hs.map(h => h.sigma)) - Math.min(...y.hs.map(h => h.sigma)));
    const dirOk = (a, b) => !a.d || !b.d || a.d === b.d;
    let base = candsM(moving[0]);
    for (const g of moving.slice(1)) {
      const cm = candsM(g);
      base = base.filter(c => cm.some(x => Math.abs(x.f - c.f) < c.tol + x.tol && dirOk(x, c)))
        .map(c => { const x = cm.find(x => Math.abs(x.f - c.f) < c.tol + x.tol && dirOk(x, c)); return { f: (c.f / c.tol ** 2 + x.f / x.tol ** 2) / (1 / c.tol ** 2 + 1 / x.tol ** 2), d: c.d || x.d, tol: Math.min(c.tol, x.tol), N: c.N }; });
    }
    base = base.filter(c => c.f >= lo && c.f <= hi);
    // juntar repetidos (la misma velocidad puede salir de varias hipótesis)
    base.sort((x, y) => x.f - y.f);
    const uniq = [];
    for (const c of base) {
      const u = uniq.find(u => Math.abs(u.f - c.f) < u.tol + c.tol && dirOk(u, c));
      if (u) { if (!u.d) u.d = c.d; continue; }
      uniq.push(Object.assign({}, c));
    }
    if (!uniq.length) return { ok: false, reason: 'sin pico en el rango' };
    return {
      ok: true, kind: 'polar', f: uniq[0].f, unc: uniq[0].tol / 4, ambiguous: uniq.length > 1, candidates: uniq.map(c => c.f),
      dirs: uniq.map(c => c.d), nRates: distinctRates(moving.map(g => g.hs[0])).length, nUsed: moving.length
    };
  }


  // ================= Combinar métodos (cámara, vibración, otro fps…) =================
  // Cada medición es como un estroboscopio que destella a su propio ritmo fs y vio un
  // movimiento aparente a. Cada una deja varias velocidades posibles; solo la real
  // coincide con todas. m: {a, fs, signed, tol, N, dir, harm}
  //  signed: a con signo (seguimiento de ángulo); si no, vale ±a.
  //  N: pulsos por vuelta que ve ese método. harm: también puede ser el 2× (vibración).
  // Medición tipo «espectro»: en vez de reducirla a un valor plegado (que supone
  // lecturas perfectamente regulares) se evalúa la potencia en cada velocidad candidata
  // con los tiempos reales de cada lectura. Sirve para cualquier ritmo de muestreo.
  function specTable(m, lo, hi) {
    const key = lo.toFixed(4) + '|' + hi.toFixed(4);
    if (m._c && m._c.key === key) return m._c;
    const T = m.model.T, df = 1 / (6 * T);
    const gLo = Math.max(0.3, lo - 2 / T), gHi = 2 * hi + 2 / T;
    const nF = Math.max(3, Math.floor((gHi - gLo) / df) + 1);
    const sp = spectrum(m.model.prep, gLo, df, nF);
    let mx = 0; for (let j = 0; j < nF; j++) if (sp[j] > mx) mx = sp[j];
    m._c = { key, sp, gLo, df, mx, T };
    return m._c;
  }
  function specValue(c, f) {
    const j0 = Math.max(0, Math.floor((f - 1 / c.T - c.gLo) / c.df)), j1 = Math.min(c.sp.length - 1, Math.ceil((f + 1 / c.T - c.gLo) / c.df));
    let v = 0; for (let j = j0; j <= j1; j++) if (c.sp[j] > v) v = c.sp[j];
    return c.mx > 0 ? v / c.mx : 0;
  }
  const SPEC_MIN = 0.35;
  function rotCandidates(m, lo, hi) {
    if (m.subs) return [].concat(...m.subs.map(x => rotCandidates(x, lo, hi)));
    const out = [];
    if (m.kind === 'spec') {
      const c = specTable(m, lo, hi), tol = Math.max(0.05, 0.5 / c.T);
      for (let j = 1; j < c.sp.length - 1; j++) {
        if (!(c.sp[j] >= c.sp[j - 1] && c.sp[j] > c.sp[j + 1]) || c.sp[j] < SPEC_MIN * c.mx) continue;
        const F = refinePeak(c.sp, j, c.gLo, c.df).f;
        if (F >= lo && F <= hi) out.push({ f: F, tol, h: 1 });
        if (F / 2 >= lo && F / 2 <= hi) out.push({ f: F / 2, tol: tol / 2, h: 2 });
      }
      return out;
    }
    const hs = m.harm ? [1, 2] : [1];
    for (const h of hs) {
      const NN = (m.N || 1) * h;
      const kMax = Math.ceil((hi * NN + Math.abs(m.a)) / m.fs) + 1;
      for (let k = -kMax; k <= kMax; k++) for (const sg of (m.signed ? [1] : [1, -1])) {
        const w = sg * m.a + k * m.fs;               // pulsos/s con signo
        if (m.signed && m.dir && Math.sign(w) !== m.dir) continue;
        const f = Math.abs(w) / NN;
        if (f >= lo && f <= hi) out.push({ f, tol: m.tol / NN + 2e-4 * f, h, tone: m.tone ? m : null });
      }
    }
    return out;
  }
  // ¿hay un pico del espectro justo en F? (se ubica el máximo con precisión, no basta
  // con estar en la "falda" de un pico vecino)
  function specPeakAt(c, F, extra) {
    const j0 = Math.max(1, Math.floor((F - 2 / c.T - c.gLo) / c.df)), j1 = Math.min(c.sp.length - 2, Math.ceil((F + 2 / c.T - c.gLo) / c.df));
    let bj = -1;
    for (let j = j0; j <= j1; j++) if (bj < 0 || c.sp[j] > c.sp[bj]) bj = j;
    if (bj < 0 || c.sp[bj] < SPEC_MIN * c.mx) return null;
    const P = refinePeak(c.sp, bj, c.gLo, c.df).f;
    return Math.abs(P - F) <= Math.max(Math.max(0.05, 0.5 / c.T) * (c.relax || 1), extra || 0) ? P : null;
  }
  // ftol: incertidumbre del candidato (p. ej. un tono de sonido medido con menos precisión)
  // tone: si el candidato sale de un tono de SONIDO, un pico de vibración que es ese
  // mismo tono (o su armónica, o su alias por las pocas lecturas/s) no prueba nada sobre
  // la velocidad: es el mismo fenómeno visto por dos sensores. No cuenta.
  function toneExplains(t, F, fsV) {
    if (!t || !(fsV > 0)) return false;
    for (const k of [0.5, 1, 1.5, 2, 3, 4]) if (Math.abs(aliasOf(F, fsV) - aliasOf(k * t.tone, fsV)) < 0.12 + k * 0.03) return true;
    return false;
  }
  function matches(m, f, lo, hi, ftol, tone) {
    if (m.subs) { for (const x of m.subs) { const r = matches(x, f, lo, hi, ftol, tone); if (r) return r; } return null; }
    if (m.kind === 'spec') {
      const c = specTable(m, lo, hi), tol = Math.max(0.05, 0.5 / c.T);
      let P = specPeakAt(c, f, ftol);
      if (P != null && toneExplains(tone, P, m.fs)) P = null;
      if (P != null) return { f: P, tol, h: 1 };
      P = specPeakAt(c, 2 * f, 2 * (ftol || 0));
      if (P != null && toneExplains(tone, P, m.fs)) P = null;
      if (P != null) return { f: P / 2, tol: tol / 2, h: 2 };
      return null;
    }
    const c = rotCandidates(m, f * 0.8, f * 1.25);
    return c.find(x => Math.abs(x.f - f) <= x.tol);
  }
  // Sonido + vibración: el mismo tono puede ser "3 aspas a X" o "6 aspas a X/2". Si X
  // tiene su propio pico de vibración (desbalanceo, 1 por vuelta) y X/2 solo coincide por
  // la armónica de ese mismo pico, X es la explicación correcta: se descarta X/2.
  function preferDirect(r) {
    if (!r || !r.ok || r.candidates.length < 2 || !r.viaHarm) return r;
    const keep = r.candidates.map((x, i) => !(r.viaHarm[i] && r.candidates.some((y, j) => j !== i && !r.viaHarm[j] && Math.abs(y - 2 * x) < 0.006 * y)));
    const c = r.candidates.filter((_, i) => keep[i]), v = r.viaHarm.filter((_, i) => keep[i]);
    if (c.length === r.candidates.length || !c.length) return r;
    return Object.assign({}, r, { candidates: c, viaHarm: v, unique: c.length === 1, dropped: r.candidates.filter((_, i) => !keep[i]) });
  }
  function combineSets(meas, lo, hi, allow) {
    // (una segunda pasada más tolerante daba a veces una velocidad equivocada: mejor
    // avisar que no coinciden que inventar)
    return combineCore(meas, lo, hi, allow, 1);
  }
  function combineCore(meas, lo, hi, allow, relax) {
    for (const m of meas) if (m && m.kind === 'spec') { specTable(m, lo, hi).relax = relax; }
    const ms = meas.filter(m => m && (m.subs || (m.kind === 'spec' && m.model) || (m.fs > 0 && isFinite(m.a))));
    if (ms.length < 1) return { ok: false };
    const sets = ms.map(m => rotCandidates(m, lo, hi).filter(c => !allow || allow(c.f)));
    let bi = -1;
    for (let i = 0; i < sets.length; i++) if (ms[i].kind !== 'spec' && (bi < 0 || sets[i].length < sets[bi].length)) bi = i;
    if (bi < 0) bi = 0;
    let out = [];
    for (const c of sets[bi]) {
      let ok = true, sum = c.f / c.tol ** 2, w = 1 / c.tol ** 2, h2 = c.h > 1;
      for (let i = 0; i < ms.length; i++) {
        if (i === bi) continue;
        const x = matches(ms[i], c.f, lo, hi, c.tol, c.tone);
        if (!x || Math.abs(x.f - c.f) > x.tol + c.tol) { ok = false; break; }
        sum += x.f / x.tol ** 2; w += 1 / x.tol ** 2; if (x.h > 1) h2 = true;
      }
      if (ok) out.push({ f: sum / w, viaHarm: h2 });
    }
    out.sort((a, b) => a.f - b.f);
    const uniq = [];
    for (const c of out) if (!uniq.some(u => Math.abs(u.f - c.f) < 0.004 * c.f + 0.02)) uniq.push(c);
    return { ok: uniq.length > 0, unique: uniq.length === 1, candidates: uniq.map(c => c.f), viaHarm: uniq.map(c => c.viaHarm) };
  }
  // Motor conectado directo a la red: no puede girar más rápido que su velocidad
  // sincrónica (3000/1500/1000/750… RPM en 50 Hz) ni mucho más lento que ~90 % de ella.
  function mainsMotorAllowed(rpm, hz) {
    hz = hz || 50;
    for (let p = 1; p <= 8; p++) { const sync = 60 * hz / p; if (rpm <= sync * 1.002 && rpm >= sync * 0.9) return true; }
    return false;
  }

  // ---------- Audio ----------
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -TAU / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k, b = a + half;
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
  }

  function powerSpectrum(samples) {
    const n = samples.length;
    const re = new Float64Array(n), im = new Float64Array(n);
    for (let i = 0; i < n; i++) re[i] = samples[i] * (0.5 - 0.5 * Math.cos(TAU * i / (n - 1)));
    fft(re, im);
    const P = new Float64Array(n >> 1);
    for (let i = 0; i < P.length; i++) P[i] = re[i] * re[i] + im[i] * im[i];
    return P;
  }

  // Busca la periodicidad dominante del sonido, sumando armónicos para no
  // confundir la fundamental con sus múltiplos.
  function audioPeak(P, binHz, fLo, fHi, opt) {
    opt = opt || {};
    const N = P.length;
    const Q = Float64Array.from(P);
    const jLo = Math.max(2, Math.ceil(fLo / binHz)), jHi = Math.min(N - 2, Math.floor(fHi / binHz));
    if (jHi <= jLo + 2) return { ok: false };
    const bandMed = median(Q.subarray(jLo, jHi + 1)) || 1e-20;
    if (opt.notchHz) {
      const w = opt.notchW || Math.max(1.2, 1.5 * binHz);
      for (let f = opt.notchHz; f < N * binHz; f += opt.notchHz) {
        const a = Math.max(0, Math.floor((f - w) / binHz)), b = Math.min(N - 1, Math.ceil((f + w) / binHz));
        for (let j = a; j <= b; j++) Q[j] = Math.min(Q[j], bandMed);
      }
    }
    const A = Q.map(Math.sqrt);
    const W = [1, 0.5, 0.33, 0.25];
    let bj = -1, bs = -1;
    for (let j = jLo; j <= jHi; j++) {
      let sc = 0;
      for (let h = 1; h <= 4; h++) {
        const c = Math.round(j * h);
        if (c + 1 >= N) break;
        sc += W[h - 1] * Math.max(A[c - 1], A[c], A[c + 1]);
      }
      if (sc > bs) { bs = sc; bj = j; }
    }
    // pico local real cerca de bj
    let pj = bj;
    for (const d of [-1, 1]) if (Q[bj + d] > Q[pj]) pj = bj + d;
    const r = refinePeak(Q, pj, 0, binHz);
    const med = median(Q.subarray(jLo, jHi + 1)) || 1e-20;
    // ¿es un pico de verdad en el espectro sin recortar? (si no, es el borde de un filtro)
    const realPeak = P[pj] >= P[pj - 1] && P[pj] >= P[pj + 1];
    if (opt.strict && !realPeak) return { ok: false, Q, jLo, jHi, reason: 'borde' };
    return { ok: true, f: r.f, snr: Q[pj] / med, Q, jLo, jHi, realPeak };
  }

  const api = { rsScan, makePolarLUTRS, preferDirect, basePeriod, steadySegment, combineSets, rotCandidates, mainsMotorAllowed, polarFromImages, findCenter, makePolarLUTAt, makePolarLUT, samplePolar, polarMeasure, solvePolar, MIN_APPARENT, vibAnalyze, aliasOf, looksLikeFlicker, harmonicEnergy, refineFreq, pdmEval, pdmOptimize, pdmScore, idealizeTimes, prepare, spectrum, measureWindow, solveMulti, distinctRates, fft, powerSpectrum, audioPeak, median };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RPMEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
