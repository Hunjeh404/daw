import { parseMidi } from './midi.js';
import { writePerformance } from './replay-midi.js';
import { hz, synthesize, outputGain, finishVoices } from './replay-synth.js';

const clamp = (n,a,b) => Math.max(a, Math.min(n,b));
const percentile = (list, p) => list.sort((a,b)=>a-b)[Math.floor((list.length-1)*p)] || 0;
const block = .005;

// Positive energy changes on a 5 ms grid. Only move the whole performance if
// several attacks agree. A piano chord counts as one observation.
function attacks(samples, sr) {
  const grid = new Float32Array(Math.ceil(samples.length/(block*sr)));
  let power=0;
  for (let k=0; k<grid.length; k++) {
    let sum=0;
    for (let i=Math.round(k*block*sr); i<Math.min(samples.length,Math.round((k+1)*block*sr)); i++) sum+=samples[i]**2;
    const rms=Math.sqrt(sum/(block*sr));
    grid[k]=Math.max(0,rms-power);
    power=.52*power+.48*rms;
  }
  return grid;
}

function delay(notes, grid) {
  const starts=[];
  for (const n of notes) {
    const bin=Math.round(n.t/block);
    if (!starts.length || bin-starts.at(-1)>10) starts.push(bin);
  }
  if (starts.length<5) return 0;
  const score = shift => {
    let sum=0;
    for (const t of starts) {
      const k=t+shift;
      sum+=Math.sqrt((grid[k-1]||0)+(grid[k]||0)+(grid[k+1]||0));
    }
    return sum;
  };
  const values=Array.from({length:181},(_,i)=>score(i-90));
  const peak=Math.max(...values), pos=values.indexOf(peak);
  const background=percentile(values.slice(),.80);
  return peak>background*1.55 && peak>values[90]*1.24 ? (pos-90)*block : 0;
}

// Narrow-band level near the attack. This avoids assigning the loudness
// of the entire chord to each key. The second harmonic helps weak fundamentals.
function noteLevel(x,sr,n) {
  const a=Math.max(0,Math.round(n.t*sr));
  const length=Math.min(x.length-a, Math.round(clamp(n.end-n.t,.05,.135)*sr));
  if (length<10) return 0;
  const f=hz(n.note);
  let power=0;
  for (const h of [1,2]) {
    if (f*h>=sr*.48) break;
    const c=2*Math.cos(2*Math.PI*f*h/sr);
    let prev=0,last=0;
    for (let i=0; i<length; i++) {
      const window=Math.min(1,i/(length*.15),(length-i)/(length*.15));
      const y=x[a+i]*window+c*prev-last;
      last=prev; prev=y;
    }
    power+=Math.max(0,prev*prev+last*last-c*last*prev)/h;
  }
  return Math.sqrt(power)/length;
}

// Estimate a stable, monophonic bass fundamental using normalized difference.
// A bend, a short note, a chord or a weak estimate disables pitch edits.
function bassPitch(x,sr,n) {
  const a=Math.floor((n.t+.021)*sr);
  const count=Math.min(Math.floor(sr*.112),x.length-a,Math.floor((n.end-n.t-.022)*sr));
  if (count<.081*sr) return null;
  const maxLag=Math.min(Math.ceil(sr/31), Math.floor(count*.42));
  const diff=new Float64Array(maxLag+1);
  let total=0;
  for (let lag=1; lag<=maxLag; lag++) {
    let s=0;
    for (let i=a; i<a+count-maxLag; i++) s+=(x[i]-x[i+lag])**2;
    total+=s;
    diff[lag]=total ? s*lag/total : 1;
  }
  for (let k=Math.floor(sr/300); k<maxLag; k++) {
    if (diff[k]>.105 || diff[k]>diff[k-1] || diff[k]>diff[k+1]) continue;
    const d=(diff[k-1]-diff[k+1])/(2*(diff[k-1]+diff[k+1]-2*diff[k]) || 1);
    const pitch=69+12*Math.log2(sr/(k+d)/440);
    return Math.abs(pitch-Math.round(pitch))<.23 ? Math.round(pitch) : null;
  }
  return null;
}

// Optional for single-line bass only. A harmonic can be transcribed an
// octave apart from the actual note. Use the shared, stable part of the
// sound to choose between them. Keep independent channels separate.
function bassLine(notes,x,sr,stats) {
  const kept=[], active=new Map();
  for (const n of notes) {
    const prev=active.get(n.ch);
    if (prev) {
      const overlap=Math.min(prev.end,n.end)-n.t;
      const double=Math.abs(prev.note-n.note)===12 &&
        n.t-prev.t<.18 && overlap>.07 && overlap>.64*Math.min(prev.end-prev.t,n.end-n.t);
      if (double) {
        const sample={ t:n.t+.016,end:Math.min(prev.end,n.end) };
        const pitch=bassPitch(x,sr,sample);
        const low=Math.min(prev.note,n.note);
        const selected=pitch===low+12?pitch:low;
        stats.review.push({t:n.t,note:selected,reason:'겹친 옥타브 통합'});
        prev.note=selected; prev.end=Math.max(prev.end,n.end);
        prev.vel=Math.max(prev.vel,n.vel); prev.why='';
        stats.merged++;
        continue;
      }
      if (prev.note===n.note && n.t-prev.t<.16 && prev.end>=n.t-.012) {
        prev.end=Math.max(prev.end,n.end); prev.vel=Math.max(prev.vel,n.vel);
        stats.merged++;
        continue;
      }
      if (prev.end>n.t) prev.end=n.t;
    }
    kept.push(n);
    active.set(n.ch,n);
  }
  return kept.filter(n=>n.end-n.t>.008);
}

// Detect bleed in very quiet passages with a relative, per-stem threshold.
// Use the loudest 25 ms window over the attack, not one sample or the whole song.
function quietDetector(x,sr,bass) {
  const step=Math.round(sr*.025), energy=[];
  for (let a=0; a<x.length; a+=step) {
    let sum=0;
    for (let i=a; i<Math.min(x.length,a+step); i++) sum+=x[i]*x[i];
    energy.push(sum/step);
  }
  // -27 dB for bass bleed, -30 dB for softer keyboard attacks.
  const floor=percentile(energy.filter(e=>e>1e-10),.95)*(bass?.002:.001);
  return n=>{
    const end=Math.min(energy.length,Math.ceil((Math.min(n.end,n.t+.27)+.025)*sr/step));
    for (let i=Math.max(0,Math.floor(n.t*sr/step)-1); i<end; i++) {
      if (energy[i]>floor) return false;
    }
    return true;
  };
}

function analyze(m, x, sr, opts) {
  const grid=attacks(x,sr), duration=x.length/sr;
  const strength=opts.strength/100;
  const estimated=strength && !opts.offset ? delay(m.notes,grid) : 0;
  const shift=opts.offset/1000 + (Math.abs(estimated)>.015 ? estimated : 0);
  for (const e of [...m.controls,...m.bends]) e.t=Math.max(0,e.t+shift);
  const stats={ shift:Math.round(shift*1000), moved:0, pitches:0, skipped:0, review:[], passes:0 };
  let notes=[];
  const last=new Map();
  const quiet=quietDetector(x,sr,opts.kind==='upright');
  stats.quiet=0; stats.merged=0;
  const pedalNotes=m.controls.filter(e=>e.cc===64 && e.value>=64);
  stats.pedals=pedalNotes.length;
  stats.bends=m.bends.length;
  const bendChannels=new Set(m.bends.filter(b=>b.value).map(b=>b.ch));
  for (const [i,orig] of m.notes.entries()) {
    const n={ ...orig, t:orig.t+shift, end:orig.end+shift };
    if (n.t>=duration || n.end<=0) { stats.skipped++; continue; }
    n.t=Math.max(0,n.t);
    const at=Math.round(n.t/block);
    let best=at, score=0;
    for (let k=Math.max(0,at-5); k<=Math.min(grid.length-1,at+5); k++) {
      const s=grid[k]*(1-Math.abs(k-at)*.09);
      if (s>score) { score=s; best=k; }
    }
    // Preserve rolled chords and deliberately staggered attacks.
    const separate=!(orig.t-m.notes[i-1]?.t<.042 || m.notes[i+1]?.t-orig.t<.042);
    if (strength && separate && score>Math.max(.0005,(grid[at]||0)*1.7)) {
      const move=(best-at)*block*strength;
      if (Math.abs(move)>.002) { n.t=Math.max(0,n.t+move); n.end+=move; stats.moved++; }
    }
    n.end=Math.min(duration,Math.max(n.t+.006,n.end));
    if (n.end<=n.t) { stats.skipped++; continue; }
    let why='';
    if (quiet(n)) {
      if (opts.suppress && strength) {
        stats.quiet++;
        stats.review.push({t:n.t,note:n.note,reason:'미세한 잔음 제외'});
        continue;
      }
      why='스템에서 매우 작은 음';
    }
    if (opts.kind==='upright' && separate && !bendChannels.has(n.ch) &&
        !(m.notes[i-1]?.end>orig.t+.02 || m.notes[i+1]?.t<orig.end-.02)) {
      const pitch=bassPitch(x,sr,n);
      if (pitch!=null && pitch!==n.note) {
        why='음정 '+n.note+' → '+pitch;
        if (opts.correct && Math.abs(pitch-n.note)<=2 && noteLevel(x,sr,{...n,note:pitch})>noteLevel(x,sr,n)*1.4) {
          n.note=pitch; stats.pitches++; why+=' 보정';
        }
      }
    }
    const key=n.ch*128+n.note, prev=last.get(key);
    if (prev && n.t-prev.t<.009) { stats.skipped++; continue; }
    if (prev && prev.end>n.t) prev.end=n.t;
    notes.push({ ...n, why });
    last.set(key,notes.at(-1));
  }
  if (!notes.length) throw Error(stats.quiet?'모든 음이 잔음으로 분류됐습니다. 잔음 제외를 꺼 보세요.':'스템 재생 구간과 겹치는 MIDI 음표가 없습니다.');
  notes.sort((a,b)=>a.t-b.t);
  if (opts.kind==='upright' && strength && opts.mono) notes=bassLine(notes,x,sr,stats);
  if (!notes.length) throw Error('단음 정리를 끄고 다시 시도하세요.');
  m.notes=notes;
  const levels=notes.map(n=>noteLevel(x,sr,n));
  const top=percentile(levels.slice(),.93);
  const center=percentile(notes.map(n=>n.vel),.55);
  for (const [i,n] of notes.entries()) {
    if (levels[i]<Math.max(.00006,top*.045)) n.why ||= '스템에서 약하게 들리는 음';
    if (n.why) stats.review.push({ t:n.t, note:n.note, reason:n.why });
    if (top && !n.why) {
      const target=clamp(center+29+28*Math.log2(Math.max(.04,levels[i]/top)),22,123);
      n.vel=clamp(Math.round(n.vel+strength*.57*(target-n.vel)),1,127);
    }
  }
  stats.notes=notes.length;
  stats.review.sort((a,b)=>a.t-b.t);
  return { stats,levels,top };
}

function compare(m,mono,sr,levels,top) {
  const diff = m.notes.map((n,i) => n.why || !top ? null :
    Math.log2((levels[i]+.00001)/(noteLevel(mono,sr,n)+.00001)));
  const valid=diff.filter(v=>v!=null), median=percentile(valid.slice(),.5);
  return { errors:diff.map(v=>v==null?0:clamp(v-median,-1,1)),
    score:valid.reduce((a,v)=>a+Math.min(2,Math.abs(v-median)),0)/Math.max(1,valid.length) };
}

// The browser and project restore both synthesize the *serialized* MIDI so
// timing, pedal release, levels and tails survive a save/open round trip.
export function replay({ bytes, options, guide, frames, sr=44100 }, report=()=>{}) {
  if (!['upright','rhodes'].includes(options.kind) || !Number.isInteger(frames) || frames<1 || frames>sr*1200 ||
      !(options.tone>=0 && options.tone<=100)) throw Error('악기 또는 길이를 확인하세요. 한 번에 최대 20분까지 지원합니다.');
  const m=parseMidi(bytes);
  if (guide && [options.tone,options.strength,options.offset].some(v=>!Number.isFinite(v))) {
    throw Error('연주 보정 설정을 확인하세요.');
  }
  if (!m.notes.length || m.notes.length>30000) throw Error('한 악기의 음표가 1~30,000개인 MIDI를 선택하세요.');
  if (!guide) {
    if (!(options.gain>0 && Number.isFinite(options.gain))) throw Error('저장된 재연주 음량이 올바르지 않습니다.');
    return { channels:finishVoices(synthesize(m,options,frames,sr),options.gain,options,sr) };
  }
  report('스템의 타이밍과 음별 강약 분석 중');
  let sum=0;
  for (const v of guide) sum+=v*v;
  const rms=Math.sqrt(sum/guide.length);
  if (!(rms>1e-7 && Number.isFinite(rms))) throw Error('스템에 분석할 소리가 없습니다.');
  const {stats,levels,top}=analyze(m,guide,sr/8,options);
  let best, mono;
  for (let pass=0;pass<3;pass++) {
    report(pass ? '강약 비교 및 재연주 '+(pass+1)+'/3' : '가상악기로 연주 중');
    const data=writePerformance(m), timed=parseMidi(data);
    mono=synthesize(timed,options,frames,sr);
    const {score,errors}=compare(timed,mono,sr,levels,top);
    stats.passes++;
    if (best && score>=best.score-.001) {
      mono=synthesize(parseMidi(best.bytes),options,frames,sr);
      break;
    }
    best={ score, bytes:data };
    if (!options.strength || score<.035 || pass===2 || errors.length!==m.notes.length) break;
    for (const [i,n] of m.notes.entries()) {
      const factor=2**(errors[i]*.27*options.strength/100);
      n.vel=clamp(Math.round(n.vel*factor),1,127);
    }
    mono=null;
  }
  const gain=outputGain(mono,rms,options);
  return { channels:finishVoices(mono,gain,options,sr), bytes:best.bytes, options:{...options,gain},stats };
}
