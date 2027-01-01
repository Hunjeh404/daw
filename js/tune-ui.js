// 음표 고치기: 튜닝한 트랙의 음표를 막대로 보여 준다. 막대를 위아래로 끌면 반음씩 옮겨진다.
// 가로는 녹음이 놓인 시각(가이드 음원 기준), 세로는 음높이. 회색 막대가 가이드의 음, 흐린 선이 부른 음높이, 밝은 선이 맞춘 음높이다.
import { plan, target } from './tune-core.js';
import { SR } from './engine.js';
import { statusOf } from './voice.js';

const SIDE = 30, TOP = 18;      // 음이름 칸 너비, 시각 줄 높이
const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const pc = (m) => ((m % 12) + 12) % 12;
const nameOf = (m) => NAMES[pc(Math.round(m))] + (Math.floor(Math.round(m) / 12) - 1);
const clock = (s) => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function noteEditor({ E, t, src, pushUndo, remake }) {
  const A = src.tune.A, T = () => t.mix.tune;
  const box = document.createElement('div');
  box.className = 'tune-ed';
  box.innerHTML = `<canvas class="tune-roll"></canvas><div class="tune-now"></div><div class="acts">
    <button data-do="down"><i class="ic ic-chevron-down"></i>내리기</button><button data-do="up"><i class="ic ic-chevron-up"></i>올리기</button>
    <button data-do="raw"><i class="ic ic-wave-sine"></i>녹음대로</button><button data-do="auto"><i class="ic ic-arrow-back-up"></i>자동으로</button></div>`;
  const cv = box.querySelector('canvas'), now = box.querySelector('.tune-now');
  const button = (key) => box.querySelector(`[data-do=${key}]`);

  let P = null, made = '', sel = -1, drag = null, pinch = null, userAt = 0;
  let pps = 70, t0 = 0, rowH = 14, top = 72, W = 0, H = 0;      // 1초당 픽셀, 왼쪽 끝 시각, 반음 높이, 맨 위 음
  const fingers = new Map();

  // 음표 k가 지금 갈 음 (끄는 중이면 그만큼 더)
  const where = (k) => {
    const n = A.list[k], e = drag?.k === k && drag.step != null ? drag.step : T().edit[k];
    return e === null ? n.own : e !== undefined ? target(n, e) : n.own + T().pitch / 100 * (n.to - n.own);
  };
  const secAt = (i) => (i + 0.5 + P.at[clamp(Math.round(i), 0, A.n - 1)]) * 0.01;
  const xOf = (sec) => SIDE + (sec - t0) * pps, yOf = (m) => TOP + (top - m) * rowH;
  const span = () => (W - SIDE) / pps, total = src.frames / SR;
  const lowest = Math.min(...A.list.map((n) => Math.min(n.own, n.to))) - 3, highest = Math.max(...A.list.map((n) => Math.max(n.own, n.to))) + 3;

  // 트랙에서 이 음원이 놓인 클립을 거쳐 재생 위치와 오간다
  const clips = () => t.clips.filter((c) => c.sid === src.sid);
  const playhead = () => { const p = E.position, c = clips().find((c) => p >= c.start && p < c.start + c.len); return c ? (p - c.start + c.src) / SR : null; };
  const seek = (sec) => { const f = Math.round(sec * SR), c = clips().find((c) => f >= c.src && f < c.src + c.len); if (c) E.seek(c.start + f - c.src); };

  function size() {
    const d = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
    if (!w || (w === W && h === H && cv.width === Math.round(w * d))) return;
    const first = !W;
    W = w; H = h; cv.width = Math.round(w * d); cv.height = Math.round(h * d);
    rowH = clamp((H - TOP) / (highest - lowest), 11, 22);
    if (first) { t0 = Math.max(0, (playhead() ?? 0) - span() * 0.2); aim(); }
    top = clampTop(top);
  }
  const clampTop = (v) => { const room = (H - TOP) / rowH; return room >= highest - lowest ? (highest + lowest + room) / 2 : clamp(v, lowest + room, highest); };
  // 세로로 다 안 들어오면 지금 보이는 시각의 음표들을 가운데에 둔다
  function aim() {
    const seen = A.list.filter((n) => secAt(n.b) > t0 && secAt(n.a) < t0 + span()).map((n) => n.to);
    if (seen.length) top = clampTop((Math.min(...seen) + Math.max(...seen)) / 2 + (H - TOP) / rowH / 2);
  }

  function draw() {
    size();
    if (!W) return;
    const g = cv.getContext('2d'), d = window.devicePixelRatio || 1;
    g.setTransform(d, 0, 0, d, 0, 0);
    g.clearRect(0, 0, W, H);
    // 반음 줄: 검은건반 자리는 어둡게, 도(C)마다 선
    for (let m = Math.ceil(top - (H - TOP) / rowH) - 1; m <= top + 1; m++) {
      const y = yOf(m);
      if ([1, 3, 6, 8, 10].includes(pc(m))) { g.fillStyle = 'rgba(0,0,0,.22)'; g.fillRect(SIDE, y - rowH / 2, W, rowH); }
      if (pc(m) === 0) { g.fillStyle = '#3a3f48'; g.fillRect(SIDE, y + rowH / 2, W, 1); }
    }
    const step = [0.5, 1, 2, 5, 10, 30].find((s) => s * pps >= 56) || 60;
    g.font = '11px system-ui, sans-serif'; g.textBaseline = 'top';
    for (let s = Math.ceil(t0 / step) * step; s < t0 + span(); s += step) {
      g.fillStyle = '#2c3038'; g.fillRect(Math.round(xOf(s)), TOP, 1, H);
      g.fillStyle = '#8a8f99'; g.fillText(step < 1 ? clock(s) : clock(s).slice(0, -2), xOf(s) + 3, 3);
    }
    g.save();
    g.beginPath(); g.rect(SIDE, TOP, W - SIDE, H - TOP); g.clip();
    const seen = (n) => secAt(n.b) > t0 && secAt(n.a) < t0 + span();
    const line = (n, yAt) => {
      g.beginPath();
      for (let i = n.a, pen = false; i < n.b; i++) { const m = yAt(i); if (m !== m) { pen = false; continue; } pen ? g.lineTo(xOf(secAt(i)), yOf(m)) : g.moveTo(xOf(secAt(i)), yOf(m)); pen = true; }
      g.stroke();
    };
    g.lineCap = 'round';
    A.list.forEach((n, k) => {
      if (!seen(n)) return;
      const x = xOf(secAt(n.a)), w = Math.max(4, xOf(secAt(n.b)) - x - 1), e = T().edit[k];
      const bar = (m) => { g.beginPath(); g.roundRect(x, yOf(m) - rowH / 2 + 1, w, rowH - 2, 3); };
      if (!n.free) { bar(n.to); g.fillStyle = 'rgba(232,233,236,.2)'; g.fill(); }
      bar(where(k));
      g.fillStyle = k === sel ? '#e9a23b' : n.free && e === undefined ? '#6b717c' : t.color;
      g.globalAlpha = e === null ? 0.25 : k === sel ? 0.85 : 0.6;
      g.fill();
      g.globalAlpha = 1;
      if (e !== undefined) { g.strokeStyle = '#e9a23b'; g.lineWidth = 1.5; g.stroke(); }
      g.strokeStyle = 'rgba(255,255,255,.32)'; g.lineWidth = 1.2;
      line(n, (i) => A.p[i]);
      g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 1.4;
      const lift = where(k) - n.own, still = drag?.k === k && drag.step != null;
      line(n, (i) => A.p[i] + (still ? lift : P.cents[i]));
    });
    const at = playhead();
    if (at != null) { g.fillStyle = '#e9a23b'; g.fillRect(Math.round(xOf(at)) - 1, TOP, 2, H); }
    g.restore();
    g.fillStyle = '#8a8f99'; g.textBaseline = 'middle';
    for (let m = Math.ceil(top - (H - TOP) / rowH); m <= top; m++) if (rowH >= 15 ? ![1, 3, 6, 8, 10].includes(pc(m)) : pc(m) % 12 === 0 || pc(m) === 7) g.fillText(nameOf(m), 4, yOf(m));
  }

  function say() {
    const n = A.list[sel], e = T().edit[sel];
    for (const b of box.querySelectorAll('.acts button')) b.disabled = !n;
    if (n) { button('raw').classList.toggle('on', e === null); button('auto').disabled = e === undefined; }
    const s = statusOf(src);
    if (s?.state === 'run' || s?.state === 'err' || s?.state === 'lost') { now.textContent = s.msg; return; }
    if (!n) { now.textContent = '막대를 누르면 고르고, 위아래로 끌면 반음씩 옮겨집니다. 회색 막대는 기존 보컬의 음입니다.'; return; }
    const off = Math.round((n.own - Math.round(n.own)) * 100);
    now.textContent = `${clock(secAt(n.a))} · 부른 음 ${nameOf(n.own)}${off ? ` ${off > 0 ? '+' : '−'}${Math.abs(off)}센트` : ''} → ${nameOf(where(sel))}`
      + (e === null ? ' · 녹음대로' : e !== undefined ? ' · 직접 고침' : n.free ? ' · 기존 보컬에 없어 그대로 둠' : '');
  }

  // 설정이 바뀌었으면 다시 계산해 그린다
  function refresh() {
    const key = JSON.stringify(T());
    if (key !== made) { made = key; P = plan(A, { pitch: T().pitch / 100, time: T().time / 100, dyn: 0, edit: T().edit }); }
    if (!A.list[sel]) sel = -1;
    say(); draw();
    if (!looping) follow();
  }
  // e: 더할 반음, null은 녹음대로, undefined는 자동
  function change(k, e) {
    if (T().edit[k] === e) return;
    pushUndo();
    if (e === undefined) delete T().edit[k]; else T().edit[k] = e;
    remake(); refresh();
  }
  const nudge = (by) => change(sel, (T().edit[sel] ?? 0) + by || undefined);
  button('down').onclick = () => nudge(-1);
  button('up').onclick = () => nudge(1);
  button('raw').onclick = () => change(sel, null);
  button('auto').onclick = () => change(sel, undefined);

  // 막대에서 위아래로 끌면 음을, 그 밖에는 화면을 옮긴다. 두 손가락은 가로 확대·축소, 누르기만 하면 고르고 그 자리로 간다
  const spot = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const hit = (x, y) => {
    let best = -1, near = 20;
    A.list.forEach((n, k) => { const d = Math.abs(yOf(where(k)) - y) + Math.max(0, xOf(secAt(n.a)) - x, x - xOf(secAt(n.b))) * 1.5; if (d < near) { near = d; best = k; } });
    return best;
  };
  const two = () => { const [a, b] = [...fingers.values()]; return { d: Math.max(20, Math.abs(a[0] - b[0])), x: (a[0] + b[0]) / 2 }; };
  cv.addEventListener('pointerdown', (e) => {
    cv.setPointerCapture(e.pointerId); fingers.set(e.pointerId, spot(e)); userAt = performance.now();
    if (fingers.size === 2) { const p = two(); drag = null; pinch = { d: p.d, pps, sec: t0 + (p.x - SIDE) / pps }; refresh(); return; }
    if (pinch) return;
    const [x, y] = spot(e);
    drag = { x, y, t0, top, k: hit(x, y), mode: '', step: null };
  });
  cv.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, spot(e)); userAt = performance.now();
    if (pinch) {
      if (fingers.size < 2) return;
      const p = two();
      pps = clamp(pinch.pps * p.d / pinch.d, 12, 400); t0 = clamp(pinch.sec - (p.x - SIDE) / pps, 0, Math.max(0, total - span()));
      draw(); return;
    }
    if (!drag) return;
    const [x, y] = spot(e), dx = x - drag.x, dy = y - drag.y;
    if (!drag.mode && Math.hypot(dx, dy) > 8) drag.mode = drag.k >= 0 && Math.abs(dy) > Math.abs(dx) ? 'note' : 'pan';
    if (drag.mode === 'note') { sel = drag.k; drag.step = (T().edit[drag.k] ?? 0) - Math.round(dy / rowH); say(); draw(); }
    if (drag.mode === 'pan') { t0 = clamp(drag.t0 - dx / pps, 0, Math.max(0, total - span())); top = clampTop(drag.top + dy / rowH); draw(); }
  });
  const end = (e, cancel) => {
    if (!fingers.delete(e.pointerId)) return;
    if (pinch) { if (!fingers.size) pinch = null; return; }
    const g = drag; drag = null;
    if (!g || cancel) { refresh(); return; }
    if (g.mode === 'note') { const was = T().edit[g.k] ?? 0; if (g.step !== was) change(g.k, g.step || undefined); else refresh(); }
    else if (!g.mode) { sel = g.k; seek(clamp(t0 + (g.x - SIDE) / pps, 0, total - 0.01)); refresh(); }
  };
  cv.addEventListener('pointerup', (e) => end(e, false));
  cv.addEventListener('pointercancel', (e) => end(e, true));

  // 재생하는 동안 재생 위치를 따라간다. 직접 넘겨 보는 중이면 기다린다
  let looping = false, last = null;
  function follow() {
    looping = box.isConnected;
    if (!looping) return;
    requestAnimationFrame(follow);
    const at = playhead();
    if (!cv.clientWidth || (at === last && cv.clientWidth === W && cv.clientHeight === H)) return;
    last = at;
    if (E.playing && at != null && !drag && !pinch && performance.now() - userAt > 1500 && (at < t0 || at > t0 + span() * 0.9)) { t0 = clamp(at - span() * 0.1, 0, Math.max(0, total - span())); aim(); }
    draw();
  }

  refresh();
  return { t, box, refresh };
}
