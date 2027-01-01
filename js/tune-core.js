// 녹음한 보컬을 가이드 보컬(기존 보컬 스템)에 맞추는 계산. 워커와 시험이 함께 쓴다.
// 분석: 음높이 → 두 노래의 시간 짝짓기 → 음표 나누기 → 음표마다 맞출 음·시각·크기
// 만들기: 한 주기씩 잘라 옮겨 붙인다(PSOLA). 손대지 않은 곳은 녹음 그대로 나온다.
import { fft } from './stats.js';
import { Biquad } from './dsp.js';

export const SR = 44100, HOP = 441;        // 분석 한 칸은 10ms
const FS = SR / 4;                         // 음높이·짝짓기 분석은 4분의 1로 줄인 소리로
const FMIN = 65, FMAX = 1100;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const median = (v) => { const s = Float64Array.from(v).sort(), n = s.length; return n ? (s[(n - 1) >> 1] + s[n >> 1]) / 2 : 0; };

// ---------- 재기 ----------
const DOWN = (() => {
  const h = Float32Array.from({ length: 64 }, (_, i) => { const t = i - 31.5; return Math.sin(0.2 * Math.PI * t) / t * (0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / 32)); });
  const sum = h.reduce((a, b) => a + b);
  return h.map((v) => v / sum);
})();
function quarter(x) {
  const n = Math.ceil(x.length / 4), y = new Float32Array(n);
  for (let j = 0; j < n; j++) {
    let s = 0;
    for (let k = 0, p = 4 * j - 32; k < 64; k++, p++) if (p >= 0 && p < x.length) s += DOWN[k] * x[p];
    y[j] = s;
  }
  return y;
}

// 칸마다 크기(dB). 마이크의 웅웅거림과 숨 터지는 저음은 빼고 잰다
function levels(x) {
  const n = Math.ceil(x.length / HOP), sub = new Float64Array(n), hp = new Biquad().set('highpass', 110, 0.707, 0, SR);
  for (let i = 0; i < x.length; i++) { const v = hp.run(x[i]); sub[(i / HOP) | 0] += v * v; }
  return Float32Array.from(sub, (v, i) => 10 * Math.log10((sub[Math.max(0, i - 1)] * 0.25 + v * 0.5 + sub[Math.min(n - 1, i + 1)] * 0.25) / HOP + 1e-10));
}
// 소리가 나는 칸: 그 노래의 큰 소리보다 42dB 안쪽이면서 바닥 잡음보다 뚜렷한 곳. 잡음이 크면 여유를 덜 둔다
function sounding(db) {
  const s = Float32Array.from(db).sort(), top = s[Math.floor(s.length * 0.95)], floor = s[Math.floor(s.length * 0.05)];
  const line = Math.max(top - 42, floor + clamp((top - floor) * 0.35, 3, 9));
  return Uint8Array.from(db, (v) => (v > line ? 1 : 0));
}

// 칸마다 음높이(미디 번호, 소수. 음이 없으면 NaN). 겹쳐 본 닮음 정도로 후보를 찾고, 곡 전체에서 가장 매끄러운 길을 고른다
function pitch(x, y) {
  const n = Math.ceil(x.length / HOP), W = 384, lo = Math.floor(FS / FMAX), hi = Math.ceil(FS / FMIN), K = 6, S = K + 1;
  const E = new Float64Array(y.length + 1), rms = new Float32Array(n), mid = (i) => Math.round((i + 0.5) * HOP / 4);
  for (let i = 0; i < y.length; i++) E[i + 1] = E[i] + y[i] * y[i];
  for (let i = 0; i < n; i++) rms[i] = Math.sqrt(Math.max(0, E[Math.min(y.length, mid(i) + W / 2)] - E[Math.max(0, mid(i) - W / 2)]) / W);
  const top = rms.reduce((a, b) => Math.max(a, b), 1e-9);
  const lag = new Float32Array(n * K), cost = new Float32Array(n * S).fill(1e9), r = new Float32Array(hi + 2);
  for (let i = 0; i < n; i++) {
    cost[i * S + K] = 0.55 - Math.max(0, 2 - rms[i] / top * 60);   // 음 없음: 조용할수록 싸다
    if (rms[i] < top * 0.004) continue;
    for (let t = lo - 1; t <= hi + 1; t++) {
      const a = mid(i) - ((W + t) >> 1);
      if (a < 0 || a + t + W > y.length) { r[t] = 0; continue; }
      let s = 0;
      for (let j = a, e = a + W; j < e; j++) s += y[j] * y[j + t];
      r[t] = 2 * s / (E[a + W] - E[a] + E[a + t + W] - E[a + t] + 1e-9);
    }
    const found = [];
    for (let t = lo; t <= hi; t++) {
      if (r[t] < 0.3 || r[t] <= r[t - 1] || r[t] < r[t + 1]) continue;
      const d = (r[t - 1] - r[t + 1]) / (2 * (r[t - 1] - 2 * r[t] + r[t + 1]));
      found.push([1 - (r[t] - 0.25 * (r[t - 1] - r[t + 1]) * d) + 0.03 * Math.log2(t / lo), t + d]);
    }
    found.sort((a, b) => a[0] - b[0]);
    found.slice(0, K).forEach(([c, t], k) => { cost[i * S + k] = c; lag[i * K + k] = t; });
  }
  const from = new Uint8Array(n * S);
  let prev = Float64Array.from(cost.subarray(0, S)), next = new Float64Array(S);
  for (let i = 1; i < n; i++) {
    for (let k = 0; k < S; k++) {
      const own = cost[i * S + k];
      let best = 1e18, arg = K;
      if (own < 1e8) for (let q = 0; q < S; q++) {
        if (prev[q] > 1e8) continue;
        const move = k === K || q === K ? (k === q ? 0 : 0.14) : 0.35 * Math.abs(Math.log2(lag[i * K + k] / lag[(i - 1) * K + q]));
        if (prev[q] + move < best) { best = prev[q] + move; arg = q; }
      }
      next[k] = own < 1e8 ? best + own : 1e9; from[i * S + k] = arg;
    }
    [prev, next] = [next, prev];
  }
  const p = new Float32Array(n).fill(NaN);
  for (let i = n - 1, k = prev.indexOf(Math.min(...prev)); i >= 0; k = from[i * S + k], i--)
    if (k < K) p[i] = 69 + 12 * Math.log2(refine(x, Math.round((i + 0.5) * HOP), lag[i * K + k] * 4) / 440);
  return p;
}
// 원래 소리에서 후보 주기 둘레를 다시 재어 몇 센트 안쪽까지 맞춘다
function refine(x, c, lag) {
  const W = 1200, t0 = Math.round(lag), r = [];
  for (let t = t0 - 5; t <= t0 + 5; t++) {
    const a = c - ((W + t) >> 1);
    if (a < 0 || a + t + W > x.length) return SR / lag;
    let s = 0, e = 0;
    for (let j = a; j < a + W; j += 2) { const u = x[j], v = x[j + t]; s += u * v; e += u * u + v * v; }
    r.push(2 * s / (e + 1e-12));
  }
  let m = 1;
  for (let i = 2; i < 10; i++) if (r[i] > r[m]) m = i;
  const q = r[m - 1] - 2 * r[m] + r[m + 1];
  return SR / (t0 - 5 + m + (q < 0 ? clamp((r[m - 1] - r[m + 1]) / (2 * q), -0.5, 0.5) : 0));
}

// 소리의 생김새(발음)와 그 변화(음절이 시작되는 모양). 대역마다 그 노래 안에서 고르게 맞춰 목소리가 달라도 견줄 수 있게 한다
const NB = 20;
function shape(y, n, on) {
  const N = 512, win = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * (i + 0.5) / N));
  const edge = Array.from({ length: NB + 2 }, (_, k) => 700 * (Math.pow(1 + 5200 / 700, (k + 1.6) / (NB + 2.6)) - 1) / FS * N);
  const F = new Float32Array(n * NB), U = new Float32Array(n * NB), D = new Float32Array(n * NB), move = new Float32Array(n);
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let i = 0; i < n; i++) {
    const a = Math.round((i + 0.5) * HOP / 4) - N / 2;
    for (let j = 0; j < N; j++) { re[j] = (y[a + j] || 0) * win[j]; im[j] = 0; }
    fft(re, im);
    for (let b = 0; b < NB; b++) {
      const [l, c, h] = [edge[b], edge[b + 1], edge[b + 2]];
      let s = 1e-7;
      for (let q = Math.ceil(l); q < h; q++) s += (re[q] * re[q] + im[q] * im[q]) * (q < c ? (q - l) / (c - l) : (h - q) / (h - c));
      F[i * NB + b] = Math.log(s);
    }
  }
  for (let b = 0; b < NB; b++) {
    let m = 0, v = 0, c = 0;
    for (let i = 0; i < n; i++) if (on[i]) { m += F[i * NB + b]; v += F[i * NB + b] ** 2; c++; }
    m /= c || 1; v = Math.sqrt(Math.max(0, v / (c || 1) - m * m)) || 1;
    for (let i = 0; i < n; i++) F[i * NB + b] = clamp((F[i * NB + b] - m) / v, -3, 3);
  }
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 2) * NB, c = Math.min(n - 1, i + 2) * NB, o = i * NB;
    let u = NB * 0.1, d = NB * 0.1;
    for (let b = 0; b < NB; b++) { u += F[o + b] ** 2; D[o + b] = F[c + b] - F[a + b]; d += D[o + b] ** 2; }
    move[i] = Math.min(1, Math.sqrt(d / NB) / 1.5);
    for (let b = 0; b < NB; b++) { U[o + b] = F[o + b] / Math.sqrt(u); D[o + b] /= Math.sqrt(d); }
  }
  return { U, D, move };
}

export function measure(x) {
  const y = quarter(x), db = levels(x), n = db.length, on = sounding(db);
  return { n, db, on, p: pitch(x, y), ...shape(y, n, on) };
}

// ---------- 두 노래의 시간 짝짓기 ----------
// 시작 차이(칸): 음절이 시작되는 모양을 통째로 밀어 가며 가장 잘 겹치는 자리. 후렴이 되풀이되는 곡이 많아 비슷하면 가까운 쪽을 고른다
export function startLag(R, G) {
  const N = 2 ** Math.ceil(Math.log2(R.n + G.n)), sr = new Float64Array(N), si = new Float64Array(N);
  for (let b = 0; b < NB; b++) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < R.n; i++) re[i] = R.D[i * NB + b] * R.move[i];
    for (let i = 0; i < G.n; i++) im[i] = G.D[i * NB + b] * G.move[i];
    fft(re, im);
    for (let k = 0; k < N; k++) {
      const q = (N - k) % N, ar = re[k] + re[q], ai = im[k] - im[q], br = im[k] + im[q], bi = re[q] - re[k];
      sr[k] += ar * br + ai * bi; si[k] -= ar * bi - ai * br;   // 켤레로 모아 정방향으로 돌리면 역변환이 된다
    }
  }
  fft(sr, si);
  let best = 0, top = -Infinity;
  for (let k = 0; k < N; k++) {
    const lag = k < G.n ? k : k - N, v = sr[k] * (Math.abs(lag) < 200 ? 1.1 : 1);
    if (lag > -R.n && v > top) { top = v; best = lag; }
  }
  return best;
}

// 녹음의 칸마다 가이드의 어느 칸인지. 시작 차이에서 앞뒤 0.7초 안에서 찾는다
const BAND = 70, WIDE = 2 * BAND + 1;
const fold = (d) => { const a = Math.abs(d) % 12; return Math.min(a, 12 - a); };   // 옥타브가 달라도 같은 음으로 본다
export function match(R, G, lag) {
  const n = R.n, raw = new Float32Array(n * WIDE).fill(1), from = new Int8Array(n * WIDE);
  for (let r = 0; r < n; r++) for (let k = 0; k < WIDE; k++) {
    const g = r + lag + k - BAND;
    if (g < 0 || g >= G.n) continue;
    let s = 0, m = 0;
    for (let b = 0, i = r * NB, j = g * NB; b < NB; b++) { s += R.U[i + b] * G.U[j + b]; m += R.D[i + b] * G.D[j + b]; }
    const a = R.p[r], q = G.p[g];
    raw[r * WIDE + k] = 1 - s + 1.5 * Math.max(R.move[r], G.move[g]) * (1 - m)
      + (a === a && q === q ? 0.6 * clamp((fold(a - q) - 0.6) / 2, 0, 1) : (a === a) !== (q === q) ? 0.3 : 0);
  }
  // 앞뒤 20ms를 함께 견줘 한 칸짜리 우연을 줄인다
  const at = (r, k) => { let s = 0, c = 0; for (let q = Math.max(0, r - 2); q <= Math.min(n - 1, r + 2); q++) { s += raw[q * WIDE + k]; c++; } return s / c; };
  let prev = Float64Array.from({ length: WIDE }, (_, k) => at(0, k)), next = new Float64Array(WIDE);
  for (let r = 1; r < n; r++) {
    for (let k = 0; k < WIDE; k++) {
      let best = prev[k], d = 0;
      if (k + 1 < WIDE && prev[k + 1] + 0.25 < best) { best = prev[k + 1] + 0.25; d = 1; }   // 가이드가 잠깐 멈춤
      if (k > 0 && prev[k - 1] + 0.25 < best) { best = prev[k - 1] + 0.25; d = -1; }          // 가이드가 한 칸 건너뜀
      next[k] = best + at(r, k); from[r * WIDE + k] = d;
    }
    [prev, next] = [next, prev];
  }
  const off = new Float32Array(n), sure = new Float32Array(n);
  let like = 0, count = 0;
  for (let r = n - 1, k = prev.indexOf(Math.min(...prev)); r >= 0; k += from[r * WIDE + k], r--) {
    off[r] = lag + k - BAND;
    if (R.on[r] && G.on[r + off[r]]) { like += 1 - raw[r * WIDE + k]; count++; }
    // 확신: 앞뒤로 조금 밀었을 때 얼마나 나빠지나. 길게 뻗는 소리는 밀어도 비슷해서 낮다
    let s = 0, c = 0;
    for (const d of [-8, -6, -4, 4, 6, 8]) if (k + d >= 0 && k + d < WIDE) { s += at(r, k + d); c++; }
    sure[r] = clamp(s / c - at(r, k), 0, 1);
  }
  return { off, sure, like: like / (count || 1) };
}

// 짝지은 결과를 매끄러운 시간 차이(칸)로. 확신이 낮은 곳은 앞뒤에서 이어 오고,
// 자음과 음절의 첫머리는 길이를 그대로 두고 길게 뻗는 모음과 쉼이 늘고 준다
export function drift(R, { off, sure }) {
  const n = R.n, d = new Float64Array(n), u = new Float64Array(n), v = new Float64Array(n);
  const hard = (i) => (i < 0 || i >= n - 1 ? 0 : (!R.on[i] ? 1.5 : R.p[i] === R.p[i] ? 8 : 150) + 60 * Math.max(R.move[i], R.move[i + 1]) ** 4);
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 0; i < n; i++) {
      const w = (sure[i] ** 2 + 0.05) / (pass ? 1 + ((off[i] - d[i]) / 6) ** 2 : 1), a = hard(i - 1), c = hard(i);
      const den = w + a + c - a * (i ? u[i - 1] : 0);
      u[i] = c / den; v[i] = (w * off[i] + a * (i ? v[i - 1] : 0)) / den;
    }
    for (let i = n - 1; i >= 0; i--) d[i] = v[i] + (i < n - 1 ? u[i] * d[i + 1] : 0);
  }
  return d;
}

// ---------- 음표 ----------
// 기준음이 A440에서 얼마나 어긋났나(반음 소수). 음이 잔잔한 칸만 모아 잰다
function tuning(p) {
  let x = 0, y = 0;
  for (let i = 3; i < p.length - 3; i++) if (p[i] === p[i] && Math.abs(p[i + 3] - p[i - 3]) < 0.25) { x += Math.cos(2 * Math.PI * p[i]); y += Math.sin(2 * Math.PI * p[i]); }
  return Math.atan2(y, x) / (2 * Math.PI);
}
// 이어진 음높이 q[a..b)를 반음 계단으로 나눈 경계들. 비브라토나 짧은 꺾임에는 쪼개지지 않는다
const CUT = 9;
function stairs(q, a, b, tune) {
  let lo = Infinity, hi = -Infinity;
  for (let i = a; i < b; i++) { lo = Math.min(lo, q[i]); hi = Math.max(hi, q[i]); }
  lo = Math.floor(lo - tune); hi = Math.ceil(hi - tune);
  const M = hi - lo + 1, n = b - a, from = new Int16Array(n * M), miss = (i, k) => Math.min(5, ((q[a + i] - tune - lo - k) / 0.45) ** 2 / 2);
  let prev = Float64Array.from({ length: M }, (_, k) => miss(0, k)), next = new Float64Array(M);
  for (let i = 1; i < n; i++) {
    let m = 0;
    for (let k = 1; k < M; k++) if (prev[k] < prev[m]) m = k;
    for (let k = 0; k < M; k++) {
      const jump = prev[m] + CUT < prev[k];
      next[k] = (jump ? prev[m] + CUT : prev[k]) + miss(i, k); from[i * M + k] = jump ? m : k;
    }
    [prev, next] = [next, prev];
  }
  const cuts = [b];
  for (let i = n - 1, k = prev.indexOf(Math.min(...prev)); i > 0; i--) { const to = from[i * M + k]; if (to !== k) cuts.push(a + i); k = to; }
  cuts.push(a);
  return cuts.reverse();
}
// 음표의 한가운데 음: 앞뒤 끝의 미끄러지는 부분을 빼고 잰다
const center = (p, a, b) => { const e = Math.min(6, Math.floor((b - a) / 5)), v = []; for (let i = a + e; i < b - e; i++) if (p[i] === p[i]) v.push(p[i]); return v.length ? median(v) : NaN; };

// 녹음을 음표로 나누고, 음표마다 부른 음(own)과 맞출 음(to)을 정한다. 가이드에 없거나 전혀 다르게 부른 대목은 free로 두고 음을 옮기지 않는다
function notes(R, G, at) {
  const n = R.n, q = new Float32Array(n).fill(NaN), gaps = [], list = [];
  for (let i = 0; i < n; i++) {
    q[i] = G.p[Math.round(i + at[i])] ?? NaN;
    if (R.p[i] === R.p[i] && q[i] === q[i]) gaps.push(R.p[i] - q[i]);
  }
  const oct = 12 * Math.round(median(gaps) / 12), tg = tuning(G.p), tr = tuning(R.p), sung = (i) => i < n && R.on[i] && R.p[i] === R.p[i];
  for (let a = 0, b; a < n; a = b) {
    for (b = a + 1; sung(a) && sung(b);) b++;
    if (b - a < 5) continue;
    // 가이드가 잠깐 비는 곳(0.12초까지)은 이웃 음으로 채우고, 길게 비면 가이드에 없는 대목으로 둔다
    for (let i = a, j; i < b; i = j + 1) {
      for (j = i; j < b && q[j] !== q[j];) j++;
      if (j - i <= 12) for (let k = i; k < j; k++) q[k] = i > a && (j === b || k - i < (j - i) / 2) ? q[i - 1] : j < b ? q[j] : NaN;
    }
    for (let i = a, j; i < b; i = j) {
      const free = q[i] !== q[i];
      for (j = i; j < b && (q[j] !== q[j]) === free;) j++;
      const cut = stairs(free ? R.p : q, i, j, free ? tr : tg);
      for (let k = 1; k < cut.length; k++) list.push({ a: cut[k - 1], b: cut[k], free });
    }
  }
  // 90ms가 안 되는 조각은 대개 미끄러지는 소리라 음이 가까운 이웃에 붙인다
  for (let i = 0; i < list.length; i++) {
    const t = list[i], p = list[i - 1]?.b === t.a ? list[i - 1] : null, x = list[i + 1]?.a === t.b ? list[i + 1] : null;
    if (t.b - t.a >= 9 || (!p && !x)) continue;
    const far = (u) => Math.abs(center(R.p, u.a, u.b) - center(R.p, t.a, t.b));
    if (p && (!x || far(p) <= far(x))) p.b = t.b; else x.a = t.a;
    list.splice(i--, 1);
  }
  // 이어 부른 두 음의 경계는 녹음에서 실제로 음이 바뀐 자리로 옮긴다
  for (let i = 1; i < list.length; i++) {
    const s = list[i - 1], t = list[i], u = center(R.p, s.a, s.b), v = center(R.p, t.a, t.b);
    if (s.b !== t.a || Math.abs(u - v) < 0.6) continue;
    let best = Infinity, cut = t.a;
    for (let c = Math.max(s.a + 5, t.a - 12); c <= Math.min(t.b - 5, t.a + 12); c++) {
      let e = Math.abs(c - t.a) * 0.03;
      for (let k = Math.max(s.a, t.a - 14); k < Math.min(t.b, t.a + 14); k++) e += Math.min(2, Math.abs(R.p[k] - (k < c ? u : v)));
      if (e < best) { best = e; cut = c; }
    }
    s.b = t.a = cut;
  }
  for (const t of list) {
    const g = t.free ? NaN : center(q, t.a, t.b);
    t.own = center(R.p, t.a, t.b);
    t.to = g + (Math.abs(t.own - g - oct) > 7.5 ? 12 * Math.round((t.own - g) / 12) : oct);
    // 네 반음 넘게 다르면 틀린 음이 아니라 일부러 다르게 부른 대목으로 본다
    if (t.free = !(Math.abs(t.to - t.own) <= 4)) t.to = t.own;
  }
  return { list, q, oct };
}

// 강약: 음절마다 가이드와의 크기 차이(dB). base는 곡 전체 차이, curve는 거기서 음절마다 더하고 뺄 양
function loud(R, G, at) {
  const n = R.n, diff = new Float32Array(n), w = new Float32Array(n), curve = new Float32Array(n);
  const nearTop = (v, i) => { let m = -200; for (let j = Math.max(0, i - 15); j < Math.min(v.length, i + 16); j++) if (v[j] > m) m = v[j]; return clamp((v[i] - m + 14) / 8, 0, 1); };
  for (let i = 0; i < n; i++) {
    const g = Math.round(i + at[i]);
    if (!R.on[i] || !G.on[g]) continue;
    w[i] = nearTop(R.db, i) * nearTop(G.db, g);   // 사그라드는 꼬리는 잔향 때문에 크기가 달라서 빼고 견준다
    diff[i] = G.db[g] - R.db[i];
  }
  const base = median(diff.filter((_, i) => w[i] > 0.5));
  for (let i = 0; i < n; i++) {
    let s = 0, t = 0.02;
    for (let j = Math.max(0, i - 24); j <= Math.min(n - 1, i + 24); j++) { const k = w[j] * Math.exp(-0.5 * ((i - j) / 8) ** 2); s += k * clamp(diff[j] - base, -15, 15); t += k; }
    curve[i] = R.on[i] ? s / t : Math.min(0, s / t);   // 쉬는 곳의 잡음은 키우지 않는다
  }
  return { base, curve };
}

// 결과는 배열 몇 개와 숫자뿐이라 프로젝트에 그대로 저장할 수 있다. 배열은 모두 녹음의 칸마다 하나
export function analyze(x, guide, say = () => {}) {
  say('녹음의 음높이 재는 중');
  const R = measure(x);
  say('가이드 보컬의 음높이 재는 중');
  const G = measure(guide);
  say('가사와 박자를 맞춰 보는 중');
  const M = match(R, G, startLag(R, G)), at = drift(R, M), N = notes(R, G, at);
  if (!N.list.length) throw Error('녹음에서 노래를 찾지 못했습니다.');
  const lag = median(at.filter((_, i) => R.on[i] && R.p[i] === R.p[i]));
  return { n: R.n, like: M.like, lag, at: Float32Array.from(at, (v) => v - lag), p: R.p, ...N, ...loud(R, G, at) };
}

// ---------- 만들기 ----------
// 칸마다 옮길 음높이(반음). 음표마다 정한 만큼(move) 옮기고, 음표 안에서 서서히 처지거나 뜨는 것도 가이드 쪽으로 당긴다(pull). 떨림은 그대로 둔다
const NEAR = Float32Array.from({ length: 21 }, (_, i) => Math.exp(-0.5 * (i / 7) ** 2));
function bend(A, move, pull) {
  const c = new Float32Array(A.n).fill(NaN);
  A.list.forEach((t, k) => {
    const m = move(t, k), s = t.free ? 0 : pull(t, k), auto = t.to - t.own;
    for (let i = t.a; i < t.b; i++) {
      let u = 0, w = 0;
      if (s) for (let j = Math.max(t.a, i - 20); j < Math.min(t.b, i + 21); j++) {
        let e = A.q[j] + A.oct - A.p[j] - auto;
        e -= 12 * Math.round(e / 12);   // 이 음표만 다른 옥타브로 불렀어도 견줄 수 있게
        if (Math.abs(e) < 2) { u += NEAR[Math.abs(i - j)] * e; w += NEAR[Math.abs(i - j)]; }
      }
      c[i] = m + (w ? s * clamp(u / w, -1, 1) : 0);
    }
  });
  // 음표 사이(NaN)는 양옆에서 이어 채우고, 앞뒤 30ms로 부드럽게 한다
  const f = new Float32Array(A.n);
  for (let i = 0, last = -1; i <= A.n; i++) {
    if (i < A.n && c[i] !== c[i]) continue;
    const a = last < 0 ? c[i] : c[last], b = i < A.n ? c[i] : a;
    for (let j = last + 1; j < i; j++) f[j] = a + (b - a) * (j - last) / (i - last);
    if (i < A.n) f[i] = b;
    last = i;
  }
  return f.map((_, i) => { let s = 0, w = 0; for (let j = Math.max(0, i - 3); j <= Math.min(A.n - 1, i + 3); j++) { const g = 4 - Math.abs(i - j); s += g * f[j]; w += g; } return s / w; });
}

// 설정 o { pitch, time, dyn: 0~1, edit: { 음표 번호: 더할 반음 | null(녹음 그대로) } }대로 칸마다 옮길 양
// at: 놓일 자리까지의 차이(칸), cents: 반음, gain: dB
export function plan(A, o) {
  const edit = o.edit || {};
  return {
    at: A.at.map((v) => A.lag + v * o.time),
    cents: bend(A, (t, k) => (k in edit ? (edit[k] === null ? 0 : target(t, edit[k]) - t.own) : o.pitch * (t.to - t.own)), (t, k) => (edit[k] === null ? 0 : o.pitch * 0.7)),
    gain: A.curve.map((v) => A.base + v * o.dyn),
  };
}
// 직접 고친 음표가 갈 음. 가이드에 없던 대목은 가장 가까운 반음에서 센다
export const target = (t, add) => (t.free ? Math.round(t.own) : t.to) + add;

// 한 주기마다 표시를 찍는다. 앞 주기와 가장 닮은 자리를 이어 찾아 위상이 흔들리지 않게 한다
export function marks(x, p) {
  const runs = [], n = p.length;
  for (let a = 0, b; a < n; a = b) {
    for (b = a + 1; p[a] === p[a] && b < n && p[b] === p[b];) b++;
    if (b - a < 2) continue;
    const period = (s) => { const u = clamp(s / HOP - 0.5, a, b - 1), i = Math.min(b - 2, Math.floor(u)); return SR / (440 * 2 ** ((p[i] + (u - i) * (p[i + 1] - p[i]) - 69) / 12)); };
    // 가장 큰 칸의 꼭대기에서 시작해 양쪽으로 걷는다
    let top = -1, c = 0;
    for (let i = a; i < b; i++) { let e = 0; for (let j = i * HOP; j < Math.min(x.length, (i + 1) * HOP); j += 3) e += x[j] * x[j]; if (e > top) { top = e; c = Math.round((i + 0.5) * HOP); } }
    const half = period(c) / 2;
    let first = Math.min(c, x.length - 1);
    for (let j = Math.max(0, Math.round(c - half)); j < Math.min(x.length, c + half); j++) if (Math.abs(x[j]) > Math.abs(x[first])) first = j;
    const walk = (dir) => {
      const list = [], end = dir > 0 ? Math.min(x.length, b * HOP) : a * HOP;
      for (let t = first; ;) {
        const T = period(t), h = Math.round(T / 2), o = Math.round(t), past = dir * (t + dir * T - end);
        if (past > 2.5 * HOP) break;
        const alike = (q, skip) => { let s = 0, e = 1e-12, g = 1e-12; for (let j = -h; j <= h; j += skip) { const u = x[o + j] || 0, v = x[o + dir * q + j] || 0; s += u * v; e += u * u; g += v * v; } return s / Math.sqrt(e * g); };
        const coarse = Math.max(1, Math.round(T / 64));
        let best = -2, q = Math.round(T);
        for (let k = Math.floor(T * 0.85); k <= T * 1.15; k += coarse) { const v = alike(k, coarse); if (v > best) { best = v; q = k; } }
        best = alike(q, 1);
        for (let k = q - coarse, c0 = q; k <= c0 + coarse; k++) { const v = alike(k, 1); if (v > best) { best = v; q = k; } }
        if (past > 0 && best < 0.8) break;   // 잰 구간 밖으로는 소리가 이어질 때만 조금 더 간다
        const l = alike(q - 1, 1), r = alike(q + 1, 1), bow = l - 2 * best + r;
        t = o + dir * (best > 0.2 ? q + (bow < 0 ? clamp((l - r) / (2 * bow), -0.5, 0.5) : 0) : T);
        list.push(t);
      }
      return list;
    };
    const t = [...walk(-1).reverse(), first, ...walk(1)], before = runs.at(-1)?.at(-1) ?? -Infinity;
    const keep = t.filter((v) => v > before + HOP / 4);
    if (keep.length > 2) runs.push(Float64Array.from(keep));
  }
  return runs;
}

// 소수 샘플만큼 밀어 읽는 표 (16점, 64단계)
const SINC = Array.from({ length: 65 }, (_, k) => Float32Array.from({ length: 16 }, (_, i) => {
  const t = i - 7 - k / 64;
  return (Math.abs(t) < 1e-9 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t)) * (0.5 + 0.5 * Math.cos(Math.PI * t / 8.5));
}));

// 녹음 x를 계획대로 다시 짠다. 길이 frames(가이드와 같은 길이)의 소리를 돌려준다
export function weave(x, runs, { at, cents, gain }, frames) {
  const n = at.length, put = new Float64Array(n), out = new Float32Array(frames);
  for (let i = 0; i < n; i++) put[i] = Math.max((i + 0.5 + at[i]) * HOP, i ? put[i - 1] + 20 : -Infinity);
  const read = (v, s) => { const u = clamp(s / HOP - 0.5, 0, n - 1), i = Math.min(n - 2, Math.floor(u)); return v[i] + (u - i) * (v[i + 1] - v[i]); };
  const to = (s) => read(put, s) + Math.min(0, s - HOP / 2) + Math.max(0, s - (n - 0.5) * HOP);
  let j = 0;
  const back = (u) => { while (j < n - 2 && put[j + 1] < u) j++; return (j + 0.5 + (u - put[j]) / (put[j + 1] - put[j])) * HOP; };
  // 붙일 조각의 목록: U 놓을 자리, T 녹음에서 떼어 올 자리, H 그 자리의 한 주기, K 이어진 묶음 번호(음이 없는 곳은 0)
  const U = [], T = [], H = [], K = [], add = (u, t, h, k) => { U.push(u); T.push(t); H.push(h); K.push(k); };
  const rigid = (t) => t + Math.round(to(t) - t), last = () => U[U.length - 1] ?? -Infinity;
  // 음이 없는 곳은 10ms씩, 정수 샘플만큼만 밀어서 옮긴다. 길이가 그대로면 원본과 똑같다
  const plain = (b) => { for (let u = U.length ? last() + HOP : rigid(0), e = to(b) - HOP / 2; u < e; u += HOP) add(u, u - Math.round(u - back(u)), 0, 0); };
  runs.forEach((t, id) => {
    plain(t[0]);
    const end = t.length - 1;
    for (let i = 0, u = Math.max(rigid(t[0]), last() + 64); ;) {
      const P = i < end ? t[i + 1] - t[i] : t[i] - t[i - 1];
      add(u, t[i], P, id + 1);
      u += P / 2 ** (read(cents, t[i]) / 12);
      const want = back(u);
      if (want > t[end] + P / 2) break;
      while (i < end && Math.abs(t[i + 1] - want) <= Math.abs(t[i] - want)) i++;
    }
  });
  plain(x.length + HOP);
  for (let i = 0; i < U.length; i++) {
    const u = U[i], g = 10 ** (read(gain, T[i]) / 20);
    // 음이 있는 조각은 한 주기 남짓까지만 쓴다. 더 넓히면 옆 주기가 겹쳐 두 번 들린다.
    // 음이 있는 곳과 없는 곳의 경계는 녹음에서의 간격까지만 쓴다. 쉼을 늘일 때 다음 음절이 미리 새지 않게
    const reach = (a, b) => (K[a] !== K[b] ? Math.max(1, T[b] - T[a]) : K[a] ? H[a] * 1.2 : Infinity);
    const l = i ? Math.min(u - U[i - 1], reach(i - 1, i)) : HOP, r = i < U.length - 1 ? Math.min(U[i + 1] - u, reach(i, i + 1)) : HOP;
    const base = Math.floor(T[i] - u), step = Math.round((T[i] - u - base) * 64), h = SINC[step], whole = step % 64 === 0, shift = base + step / 64;
    for (let m = Math.max(0, Math.ceil(u - l)), e = Math.min(frames - 1, Math.floor(u + r)); m <= e; m++) {
      const d = m - u, w = 0.5 + 0.5 * Math.cos(Math.PI * d / (d < 0 ? l : r));
      let v = 0;
      if (whole) v = x[m + shift] || 0;
      else for (let k = 0, p = m + base - 7; k < 16; k++, p++) v += h[k] * (x[p] || 0);
      out[m] += v * w * g;
    }
  }
  return out;
}
