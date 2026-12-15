import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMidi } from '../js/midi.js';
import { matchMidi, writePerformance } from '../js/replay-midi.js';
import { sustainedNotes, synthesize } from '../js/replay-synth.js';
import { replay } from '../js/replay-fit.js';

const sr=44100, frames=3*sr;
const note=(t,key=45,vel=70)=>({t,end:t+.28,note:key,ch:1,vel});
const score=notes=>({
  div:480, map:[{tick:0,sec:0,us:500000},{tick:960,sec:1,us:600000}],
  signatures:[{tick:0,data:[3,2,24,8]}], notes, controls:[], bends:[]
});
const opts={kind:'upright',offset:0,strength:70,tone:48,correct:false,suppress:true};
function guide(hits) {
  const x=new Float32Array(Math.ceil(frames/8));
  for (const [start,f,amp] of hits) {
    for (let i=0;i<x.length;i++) {
      const t=i*8/sr-start;
      if (t>=0 && t<.26) x[i]+=amp*Math.sin(2*Math.PI*f*t)*Math.exp(-4*t);
    }
  }
  return x;
}

test('SMF preserves tempo grid, meter, explicit channels, CC, sustain and 14-bit bends',()=>{
  const m=score([note(.75),note(1.75,49,110)]);
  m.controls=[{t:.5,cc:64,ch:1,value:127},{t:1.6,cc:64,ch:1,value:0}];
  m.bends=[{t:.25,ch:1,value:-4675},{t:1.3,ch:1,value:4039}];
  const r=parseMidi(writePerformance(m));
  assert.deepEqual(r.map,m.map);
  assert.deepEqual(r.signatures,m.signatures);
  assert.deepEqual(r.bends.map(b=>b.value),[-4675,4039]);
  assert.equal(r.notes[1].vel,110);
  assert.equal(r.notes[1].t,1.75);
  assert.equal(sustainedNotes(r,3)[0].off,1.6);
  assert.equal(sustainedNotes(r,3)[1].off,r.notes[1].end);
});

test('malformed VLQ is rejected, SysEx length does not swallow the next event',()=>{
  const prefix=[77,84,104,100,0,0,0,6,0,0,0,1,1,224,77,84,114,107,0,0,0];
  const bytes=[0,240,2,2,247,0,144,55,92,100,128,55,0,0,255,47,0];
  assert.equal(parseMidi(Uint8Array.from([...prefix,bytes.length,...bytes])).notes[0].note,55);
  assert.throws(()=>parseMidi(Uint8Array.from([...prefix,4,255,255,255,255])));
});

test('automatching declines ambiguous files and matches one Suno stem',()=>{
  const files=[{name:'03 Bass.mid'},{name:'02 Keyboards.midi'}];
  assert.equal(matchMidi('0 Bass.wav',files),files[0]);
  assert.equal(matchMidi('제목 (Keyboard).wav',files),files[1]);
  assert.equal(matchMidi('업라이트 베이스.wav',[...files,{name:'Bass 2.mid'}]),null);
});

test('guide bleed is suppressed, while zero strength retains soft attacks',()=>{
  const bytes=writePerformance(score([note(.16),note(1),note(2)]));
  const ref=guide([[.16,110,.001],[1,110,.27],[2,110,.16]]);
  const a=replay({bytes,guide:ref,frames,options:opts});
  assert.equal(a.stats.quiet,1);
  assert.equal(parseMidi(a.bytes).notes.length,2);
  assert.ok(a.channels[0].subarray(0,sr*.92).every(v=>v===0));
  const b=replay({bytes,guide:ref,frames,options:{...opts,strength:0}});
  assert.deepEqual(parseMidi(b.bytes).notes,parseMidi(bytes).notes);
});

test('restoring a calibrated take is sample-identical without the reference',()=>{
  const bytes=writePerformance(score([note(.2),note(1),note(2)]));
  const ref=guide([[.2,110,.24],[1,110,.12],[2,110,.055]]);
  for (const kind of ['rhodes','upright']) {
    const result=replay({bytes,options:{...opts,kind},frames,guide:ref});
    const copy=replay({bytes:result.bytes,frames,options:JSON.parse(JSON.stringify(result.options))});
    assert.deepEqual(result.channels,copy.channels);
    assert.equal(copy.channels.length,kind==='rhodes'?2:1);
    for (const ch of copy.channels) {
      assert.equal(ch.length,frames);
      assert.ok(ch.every(v=>Number.isFinite(v) && Math.abs(v)<=.921));
      assert.ok(ch.some(v=>Math.abs(v)>.02));
    }
    assert.ok(result.stats.passes<=3);
    const n=parseMidi(result.bytes).notes;
    assert.ok(n[0].vel>n[2].vel);
  }
});

test('automatic timing, manual shift and explicit bass pitch opt-in',()=>{
  const starts=[.15,.58,1.08,1.44,1.9,2.52];
  const bytes=writePerformance(score(starts.map(t=>note(t,43))));
  const ref=guide(starts.map(t=>[t+.085,110,.3]));
  const uncorrected=replay({bytes,guide:ref,frames,options:opts});
  assert.ok(Math.abs(uncorrected.stats.shift-85)<15);
  assert.equal(parseMidi(uncorrected.bytes).notes[0].note,43);
  const fit=replay({bytes,guide:ref,frames,options:{...opts,offset:85,correct:true}});
  assert.equal(fit.stats.shift,85);
  assert.ok(fit.stats.pitches>0);
  assert.equal(parseMidi(fit.bytes).notes[0].note,45);
});

test('expression, bends and note release change the generated waveform',()=>{
  const m=score([note(.1)]);
  const plain=synthesize(m,opts,frames,sr);
  m.bends=[{ch:1,t:.18,value:4096}];
  const bent=synthesize(m,opts,frames,sr);
  assert.notDeepEqual(plain.slice(9200,9500),bent.slice(9200,9500));
  m.controls=[{ch:1,t:0,cc:11,value:0}];
  assert.ok(synthesize(m,opts,frames,sr).every(v=>!v));
});

test('silent and disjoint inputs cannot silently create an empty track',()=>{
  const bytes=writePerformance(score([note(8)]));
  assert.throws(()=>replay({bytes,options:opts,frames,guide:guide([])}),/소리/);
  assert.throws(()=>replay({bytes,options:opts,frames,guide:guide([[0,110,.1]])}),/구간/);
});

test('single-line bass can merge overlapping harmonics without altering Rhodes voicings',()=>{
  const bytes=writePerformance(score([note(.2,45),note(.215,57),note(1,45)]));
  const ref=guide([[.2,110,.4],[1,110,.25]]);
  const bass=replay({bytes,guide:ref,frames,options:{...opts,mono:true}});
  assert.deepEqual(parseMidi(bass.bytes).notes.map(n=>n.note),[45,45]);
  assert.equal(bass.stats.merged,1);
  const keys=replay({bytes,guide:ref,frames,options:{...opts,kind:'rhodes',mono:true}});
  assert.deepEqual(parseMidi(keys.bytes).notes.map(n=>n.note),[45,57,45]);
});
