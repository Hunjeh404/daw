import test from 'node:test';
import assert from 'node:assert/strict';
import {includedTracks,rawStem} from '../js/export.js';
import {guideLayers} from '../js/guide-regions.js';
import {readWindow} from '../js/pcm.js';
import {TrackTones} from '../js/track-tones.js';
import {preferAlternative,scoreEstimate,windowsFor} from '../js/guide-review.js';
import {onsetLag} from '../js/vocal-timing.js';

test('mix follows mute and solo while stem archive selection is independent',()=>{
  const tracks=['original','converted','keys','reference'].map(id=>({id,mix:{ref:id==='reference'},muted:id==='original',solo:false}));
  const state={scope:'mix',off:new Set(),stemOff:new Set()},ids=()=>includedTracks(tracks,state).map(t=>t.id);
  assert.deepEqual(ids(),['converted','keys']);tracks[1].solo=true;assert.deepEqual(ids(),['converted']);
  state.scope='raw';assert.deepEqual(ids(),['original','converted','keys']);
  state.stemOff.add('keys');assert.deepEqual(ids(),['original','converted']);
});

test('raw float stems preserve stereo and samples above full scale',async()=>{
  const data=new Float32Array([1.31,-1.25,.22,-.38,.45,-.62,0,0]);
  const E={srcView:()=>({segs:[{sid:'s',start:0,end:4,src:0,fi:0,fo:0}],srcs:{s:{ch:2,float:true,file:new Blob([data])}}})};
  const raw=await(await rawStem(E,{volumeDb:-18,mix:{mono:true,send:.9}},0,4)).arrayBuffer();
  const h=new DataView(raw);assert.equal(h.getUint16(20,true),3);assert.equal(h.getUint16(34,true),32);
  assert.equal(h.getUint32(4,true),raw.byteLength-8);
  assert.equal(h.getUint32(38),0x66616374);
  assert.equal(h.getUint32(46,true),4);
  const samples=Float32Array.from({length:data.length},(_,i)=>h.getFloat32(58+i*4,true));
  assert.deepEqual(samples,data);
});

test('a restored region follows edited source offsets with smooth edges',async()=>{
  const seg={sid:'a',canonical:'g',src:500,start:100,end:4600,fi:20,fo:20,k:32768};
  const src=v=>({file:new Blob([new Float32Array(10000).fill(v)]),float:true,ch:2});
  const segs=guideLayers(seg,{sid:'g',float:true,ch:2},[[1500,3500]]);
  const [L]=await readWindow({segs,srcs:{a:src(.15),g:src(.45)}},0,4700);
  assert.ok(Math.abs(L[1099]-.15)<1e-6 && Math.abs(L[1800]-.45)<1e-6 && Math.abs(L[3200]-.15)<1e-6);
  assert.ok(L[1101]-L[1100]<.001);assert.equal(L[4600],0);
});

test('a scoped notch leaves samples outside its chosen range unchanged',()=>{
  const r=44100,f=new TrackTones({start:r,end:2*r,tones:[{on:true,f:6500,db:18}]});
  let before=0,after=0;
  for(let i=0;i<3*r;i++){
    const x=.2*Math.sin(2*Math.PI*6500*i/r),y=f.sample(x,0,i);
    if(i<r || i>=2*r) assert.equal(y,x);
    if(i>1.5*r && i<1.9*r){before+=x*x;after+=y*y;}
  }
  assert.ok(10*Math.log10(after/before)<-16);
});

test('independent validation requires improvement in identified sources and protects attacks',()=>{
  const n=5000,truth=new Float32Array(4*n).fill(.2),base=new Float32Array(2*n).fill(.35),alt=new Float32Array(2*n).fill(.21);
  const scores=[0,1].map(j=>scoreEstimate(base,alt,truth,n,j,0));
  assert.ok(preferAlternative(scores));
  assert.equal(preferAlternative([...scores,{...scores[0],identified:false}]),false);
  assert.equal(preferAlternative([{...scores[0],lost:50},scores[1]]),false);
  for(const w of windowsFor([[1500,99100]],100000,66000)){
    assert.ok(w.a>=w.start && w.b<=w.start+66000 && w.b<=100000);
  }
});

test('onset alignment moves a stable delayed envelope and leaves a steady tone alone',()=>{
  const n=44100,L=new Float32Array(n);for(const i of [4400,9470,19400,23500,30000]) L.fill(.3,i,i+528);
  const R=L.map((_,i)=>L[i-660] || 0);
  assert.equal(onsetLag([[L,L,R,R],[L,L,R,R]]),660);
  L.fill(.3);assert.equal(onsetLag([[L,L,L,L],[L,L,L,L]]),0);
});
