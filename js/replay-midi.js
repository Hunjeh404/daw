// Rebuild one performance track. Preserve the source tempo and meter even when
// corrections move notes across tempo changes. Do not send patch changes to a VST.
export function writePerformance({ notes, map, div, controls, bends, signatures }) {
  const events = [];
  const add = (tick, priority, ...data) => events.push({ tick, priority, data });
  const tickAt = seconds => {
    let lo = 0, hi = map.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (map[mid].sec <= seconds) lo = mid;
      else hi = mid;
    }
    const m = map[lo];
    return Math.max(0, Math.round(m.tick + (seconds - m.sec) * div * 1e6 / m.us));
  };
  for (const { tick, us } of map) add(tick, 0, 255, 81, 3, us >> 16, us >> 8 & 255, us & 255);
  for (const s of signatures) add(s.tick, 0, 255, 88, 4, ...s.data);
  for (const c of controls) add(tickAt(c.t), 1, 176 + c.ch, c.cc, c.value);
  for (const b of bends) add(tickAt(b.t), 1, 224 + b.ch, (8192+b.value)&127, (8192+b.value)>>7);
  for (const n of notes) {
    const start = tickAt(n.t);
    add(start, 3, 144 + n.ch, n.note, n.vel);
    add(Math.max(start+1, tickAt(n.end)), 2, 128 + n.ch, n.note, 0);
  }
  events.sort((a,b) => a.tick-b.tick || a.priority-b.priority);
  const out = [77,84,104,100, 0,0,0,6, 0,0,0,1, div>>8,div&255, 77,84,114,107, 0,0,0,0];
  let at = 0;
  for (const e of events) {
    let gap = e.tick-at;
    if (gap > 0x0fffffff) throw Error('MIDI 이벤트 간격이 너무 깁니다.');
    const vlq = [gap & 127];
    while ((gap >>>= 7)) vlq.unshift((gap & 127) | 128);
    out.push(...vlq, ...e.data);
    at = e.tick;
  }
  out.push(0,255,47,0);
  const bytes = Uint8Array.from(out);
  new DataView(bytes.buffer).setUint32(18, bytes.length-22);
  return bytes;
}

export const instruments = { rhodes: 'Rhodes', upright: '업라이트 베이스' };

export function guessInstrument(filename) {
  const name = filename.replace(/\.[^.]+$/,'').normalize('NFC');
  const tag = name.match(/\(([^()]*)\)\s*$/)?.[1] || name;
  if (/bass|베이스|upright|콘트라/i.test(tag)) return 'upright';
  if (/keys?|piano|rhodes|epiano|피아노|건반|로즈/i.test(tag)) return 'rhodes';
  return '';
}

export function matchMidi(name, items) {
  const key = s => s.normalize('NFC').replace(/\.(midi?|wav)$/i,'').replace(/^\d+[. _-]*/, '')
    .replace(/[^\p{L}\p{N}]/gu,'').toLowerCase();
  const exact = items.filter(m => key(m.name) === key(name));
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const kind = guessInstrument(name);
  const same = items.filter(m => kind && guessInstrument(m.name) === kind);
  return same.length === 1 ? same[0] : null;
}
