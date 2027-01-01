import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, marks, measure, plan, weave, HOP, SR } from '../js/tune-core.js';

// A stand-in voice: each syllable is a short consonant noise, then a vowel (harmonics shaped by two formants).
const VOWELS = [[750, 1200], [320, 2200], [380, 900], [550, 1800], [400, 1500]];
function sing(notes, seconds, { tract = 1, seed = 1 } = {}) {
  const x = new Float32Array(Math.round(seconds * SR)), rand = () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5;
  notes.forEach(({ t, d, m, db = 0, scoop = 0 }, k) => {
    const g = 0.12 * 10 ** (db / 20), a = Math.round(t * SR), n = Math.round(d * SR), [f1, f2] = VOWELS[k % 5].map((f) => f * tract);
    for (let i = -1800, last = 0; i < 0; i++) { const v = rand(); if (a + i >= 0) x[a + i] += g * (v - last) * (k % 2 ? 1 : 0.4) * Math.sin(Math.PI * (i + 1800) / 1800); last = v; }
    let phase = 0;
    for (let i = 0; i < n && a + i < x.length; i++) {
      const s = i / SR, f = 440 * 2 ** ((m - 69 + 0.25 * Math.sin(2 * Math.PI * 5.4 * s) * Math.min(1, s * 4) - scoop * Math.exp(-s / 0.05)) / 12);
      phase += 2 * Math.PI * f / SR;
      let v = 0;
      for (let h = 1; h * f < 4200; h++) v += Math.sin(h * phase) / h * (0.15 + 1 / (1 + ((h * f - f1) / 110) ** 2) + 0.7 / (1 + ((h * f - f2) / 160) ** 2));
      x[a + i] += g * v * Math.min(1, i / 300, (n - i) / 1500);
    }
  });
  for (let i = 0; i < x.length; i++) x[i] += rand() * 0.0006;
  return x;
}
const TUNE = [57, 59, 60, 64, 62, 60, 59, 57, 60, 62, 64, 65, 64, 60, 57, 59];
const guideNotes = TUNE.map((m, k) => ({ t: 0.6 + k * 0.5 + (k > 7 ? 0.7 : 0), d: 0.42, m, db: k % 3 ? 0 : 3 }));
const WRONG = [0.5, -0.4, 0.3, 0.8, -0.6, 0.2, -0.3, 0.6, -0.8, 0.4, -0.2, 0.7, -0.5, 0.3, 1.2, -0.4];
const LATE = [0.03, 0.08, -0.04, 0.06, 0, 0.09, -0.05, 0.04, 0.07, -0.03, 0.05, 0.09, -0.06, 0.02, 0.08, 0];
const sungNotes = guideNotes.map((n, k) => ({ ...n, t: n.t + 0.25 + LATE[k], d: 0.33, m: n.m - 12 + WRONG[k], db: k % 2 ? -7 : 4, scoop: 0.7 }));
const guide = sing(guideNotes, 10), sung = sing(sungNotes, 10.5, { tract: 0.88, seed: 5 });
const A = analyze(sung, guide), runs = marks(sung, A.p), full = { pitch: 1, time: 1, dyn: 1 };
const mid = (v) => { const s = [...v].filter((a) => a === a).sort((a, b) => a - b); return s[s.length >> 1]; };
const worst = (v) => Math.max(...v.map(Math.abs));
const inNote = (arr, n) => mid(arr.slice(Math.round((n.t + 0.12) * 100), Math.round((n.t + 0.28) * 100)));

test('a plan that changes nothing returns the recording', () => {
  const zero = new Float32Array(A.n), y = weave(sung, runs, { at: zero, cents: zero, gain: zero }, sung.length);
  let e = 0;
  for (let i = HOP; i < sung.length - HOP; i++) e = Math.max(e, Math.abs(y[i] - sung[i]));
  assert.ok(e < 1e-3, 'max error ' + e);
});

test('pitch, timing and loudness of an octave-lower take follow the guide', (t) => {
  assert.equal(A.oct, -12);
  const y = weave(sung, runs, plan(A, full), guide.length), Y = measure(y), G = measure(guide), raw = measure(weave(sung, runs, plan(A, { pitch: 0, time: 0, dyn: 0 }), guide.length));
  assert.equal(y.length, guide.length);
  const cents = (M) => guideNotes.map((n) => 100 * (inNote(M.p, n) - (n.m - 12)));
  const level = (M) => { const d = guideNotes.map((n) => inNote(M.db, n) - inNote(G.db, n)), b = mid(d); return d.map((v) => v - b); };
  const onset = sungNotes.map((n, k) => { const i = Math.round(n.t * 100); return 1000 * (n.t + (A.lag + A.at[i]) / 100 - guideNotes[k].t); });
  t.diagnostic(`worst note: pitch ${worst(cents(raw)).toFixed(0)} to ${worst(cents(Y)).toFixed(0)} cents, onset ${worst(onset).toFixed(0)} ms, level ${worst(level(raw)).toFixed(1)} to ${worst(level(Y)).toFixed(1)} dB`);
  assert.ok(worst(cents(Y)) < 15 && worst(cents(raw)) > 70);
  assert.ok(worst(onset) < 30);
  assert.ok(worst(level(Y)) < 2.5 && worst(level(raw)) > 5);
});

test('a note edit moves only that note, and an untouched note keeps the sung pitch', () => {
  const find = (n) => A.list.findIndex((t) => { const at = (t.a + t.b) / 2 / 100; return at > n.t && at < n.t + n.d; });
  const up = find(sungNotes[5]), raw = find(sungNotes[14]), same = measure(weave(sung, runs, plan(A, full), guide.length));
  const Y = measure(weave(sung, runs, plan(A, { ...full, edit: { [up]: 2, [raw]: null } }), guide.length));
  assert.ok(Math.abs(inNote(Y.p, guideNotes[5]) - (TUNE[5] - 12 + 2)) < 0.15);
  assert.ok(Math.abs(inNote(Y.p, guideNotes[14]) - sungNotes[14].m) < 0.15);
  for (const k of [3, 7, 10]) assert.ok(Math.abs(inNote(Y.p, guideNotes[k]) - inNote(same.p, guideNotes[k])) < 0.03);
});

test('a phrase missing from the guide is not shifted, and another song scores as unlike', () => {
  const extra = { t: 10.2, d: 0.6, m: 50.4 }, B = analyze(sing([...sungNotes, extra], 11.5, { tract: 0.88, seed: 5 }), guide);
  const last = B.list.at(-1);
  assert.ok(last.free && last.to === last.own && Math.abs(last.own - extra.m) < 0.15);
  const other = sing([62, 55, 67, 58, 69, 56].map((m, k) => ({ t: 0.4 + k * 0.83, d: 0.7, m })), 6, { seed: 9 });
  assert.ok(A.like > -0.35 && analyze(other, guide).like < -0.35);
});
