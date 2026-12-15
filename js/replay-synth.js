// Standalone instruments. Only MIDI events and timbre settings enter the voices.
// The reference signal never enters the output bus.
const size = 16384;
const wave = Float32Array.from({ length: size }, (_, i) => Math.sin(2*Math.PI*i/size));
const sin = phase => wave[(phase * size) & (size-1)];
export const hz = key => 440 * 2 ** ((key-69)/12);

function before(events, t) {
  let a = 0, b = events.length;
  while (a < b) {
    const m = (a+b) >>> 1;
    if (events[m].t <= t) a = m+1;
    else b = m;
  }
  return a-1;
}

function channels(midi) {
  const parts = Array.from({length:16}, () => ({
    pedal: [], change: [{ t:0, pitch:1, level:1 }], vol:1, expr:1, bend:0, range:2
  }));
  for (const e of [...midi.controls,...midi.bends].sort((a,b) => a.t-b.t)) {
    const c = parts[e.ch];
    if (e.cc === 64) { c.pedal.push(e); continue; }
    if (e.cc === 7) c.vol = e.value/127;
    else if (e.cc === 11) c.expr = e.value/127;
    else if (e.cc === 101) c.msb = e.value;
    else if (e.cc === 100) c.lsb = e.value;
    else if (e.cc === 6 && c.msb === 0 && c.lsb === 0) c.range = Math.min(e.value,48);
    else if (e.cc == null) c.bend = e.value/8192;
    else continue;
    c.change.push({ t:e.t, pitch:2 ** (c.range*c.bend/12), level:c.vol*c.expr });
  }
  return parts;
}

export function sustainedNotes(midi, duration) {
  const parts = channels(midi);
  const next = new Map(), result = [];
  for (let i = midi.notes.length-1; i >= 0; i--) {
    const n = midi.notes[i], key = n.ch*128+n.note;
    const { pedal, change } = parts[n.ch];
    let end = n.end;
    const down = before(pedal,end);
    if (down >= 0 && pedal[down].value >= 64) {
      let j = down+1;
      while (j < pedal.length && pedal[j].value >= 64) j++;
      end = pedal[j]?.t ?? duration;
    }
    result.push({ ...n, off:Math.min(end,next.get(key) ?? duration), change });
    next.set(key,n.t);
  }
  return result.reverse();
}

export function synthesize(midi, options, frames, sr) {
  const bass = options.kind === 'upright', tone = options.tone/100;
  const mono = new Float32Array(frames);
  const voices = sustainedNotes(midi, frames/sr);
  const release = bass ? .050 : .090;
  let budget = 0;
  for (const n of voices) {
    const start = Math.round(n.t*sr), off = Math.round(n.off*sr);
    if (start >= frames || off <= start) continue;
    const stop = Math.min(frames,off+Math.ceil(release*sr*7),start+sr*(bass?6:10));
    budget += stop-start;
    if (budget > Math.max(60*sr,frames*48)) throw Error('동시에 울리는 음이 너무 많습니다. 악기별 MIDI를 선택하세요.');
    const v = n.vel/127, f = hz(n.note), step = f/sr;
    const amp = (bass ? .29 : .185) * v ** 1.43;
    const bright = (.18 + 1.42*tone) * (.28 + .95*v);
    const damping = Math.exp(-1/(sr*(bass ? .79 : 1.95)*Math.sqrt((bass?90:270)/f)));
    const dampOff = Math.exp(-1/(sr*release));
    const harmDecay = Math.exp(-1/(sr*(bass ? .31 : .49)));
    const sparkleDecay = Math.exp(-1/(sr*(bass ? .026 : .073)));
    const onset = 1 - Math.exp(-1/(sr*(bass?.003:.0019)));
    const inharmonic = bass ? 1.00055 : 1.0021;
    const strike = Math.min(9100, bass ? 790 + f*2.6 : f*5.84+170)/sr;
    let phase=0, env=1, high=1, hit=1, attack=0, noise=0;
    let seed = (start+1)*12345 + n.note*73;
    let j = before(n.change,n.t), gain=n.change[j].level, pitch=n.change[j].pitch;
    let edge = Math.ceil((n.change[j+1]?.t ?? Infinity)*sr);
    for (let i=start; i<stop; i++) {
      while (i>=edge) {
        j++;
        edge = Math.ceil((n.change[j+1]?.t ?? Infinity)*sr);
      }
      gain += (n.change[j].level-gain)*.008;
      pitch += (n.change[j].pitch-pitch)*.035;
      attack += onset*(1-attack);
      phase += step*pitch*(1+hit*v*(bass?.011:.002));
      const x = phase*inharmonic;
      let value;
      if (bass) {
        // Finger pluck, changing string spectrum and lightly damped body modes.
        value = sin(phase)+(.47+.36*high)*sin(x*2)+.31*high*sin(x*3.002);
        value += bright*high*(.21*sin(x*4.006)+.13*sin(x*5.014)+.081*sin(x*7.04));
        if (hit>.0005) {
          seed = (Math.imul(seed,1664525)+1013904223)>>>0;
          noise += .24*(seed/2147483648-1-noise);
          value += hit*bright*(noise*.44+.14*sin(strike*(i-start))+.22*sin(108*(i-start)/sr));
        }
      } else {
        // Tine and pickup. Stronger strikes excite upper partials and a short bell.
        const mod = .105*bright*high*sin(2*x);
        value = sin(phase+mod)+(.095+.28*bright*high)*sin(2*x);
        if (step*pitch*5.1 < .48) value += .092*bright*high*sin(3*x)+.048*bright*hit*sin(5.01*x);
        value += hit*.18*bright*sin(strike*(i-start));
      }
      mono[i] += value*amp*gain*env*attack;
      env *= i>=off ? dampOff : damping;
      high *= harmDecay;
      hit *= sparkleDecay;
    }
  }
  return mono;
}

// Bound gain once per take. Never compress the attacks to match the reference.
export function outputGain(mono, rms, options) {
  let sum=0, peak=0;
  for (const s of mono) { sum+=s*s; peak=Math.max(peak, Math.abs(s)); }
  if (!peak || !Number.isFinite(peak)) throw Error('재연주 결과가 무음입니다. MIDI와 컨트롤 값을 확인하세요.');
  const target = rms ? rms/Math.sqrt(sum/mono.length) : .74/peak;
  const space = options.kind === 'rhodes' ? .16 : 0;
  return Math.min(target, .92/(peak*(1+space)));
}

export function finishVoices(mono, gain, options, sr) {
  const stereo = options.kind === 'rhodes';
  const right = stereo ? new Float32Array(mono.length) : null;
  const depth = stereo ? .16 : 0;
  for (let i=0; i<mono.length; i++) {
    const s = mono[i]*gain*Math.min(1,(mono.length-i)/(sr*.028));
    const pan = depth*sin(i*4.1/sr);
    mono[i] = s*(1-pan);
    if (right) right[i]=s*(1+pan);
  }
  return stereo ? [mono,right] : [mono];
}
