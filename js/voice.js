import { saveTake,cachedTake } from './voice-cache.js';
import { onsetLag } from './vocal-timing.js';
import { SR, newClipId } from './engine.js';
import { readWindow } from './pcm.js';
import { Stats } from './stats.js';
import { colorFor, category } from './cats.js';

// 50ms 크기 분포 폭(dB). analysis.js의 젖음(14)·마름(24) 기준 사이에서 이보다 좁으면 잔향을 뺀다
const WET_SPREAD = 19;
const POLL_MS = 3000, JOB_LIMIT_MS = 25 * 60 * 1000;
const WIN = SR * 10;

const store = (key, v) => { try { if (v === undefined) return localStorage.getItem(key) || ''; localStorage.setItem(key, v); } catch { return ''; } };
export const server = {
  get url() { return store('daw-voice-url'); },
  set url(v) { store('daw-voice-url', v.trim().replace(/\/+$/, '')); },
  get pin() { return store('daw-voice-pin'); },
  set pin(v) { store('daw-voice-pin', v.trim()); },
};

// 음원 객체별 상태 { state: 'off'|'measure'|'run'|'done'|'dry'|'err', msg }
const status = new WeakMap();
export const statusOf = (src) => (src && status.get(src)) || null;
const isVocal = (t) => t.cat === 'vocal' || t.cat === 'backing';
export const trackSource = (E, t) => (t.home ? E.sources.get(E.versionSid(t.home)) : null);
export const canDereverb = (E, t) => isVocal(t) && !t.mix.ref && !trackSource(E, t)?.vc;

async function api(path, init = {}) {
  if (!server.url) throw new Error('목소리 서버 주소가 없습니다.');
  let res;
  try { res = await fetch(server.url + path, { ...init, headers: { ...(init.headers || {}), 'X-App-Pin': server.pin } }); }
  catch { throw new Error('서버에 닿지 않습니다. 주소와 인터넷 연결을 확인하세요.'); }
  if (res.status === 401) throw Object.assign(new Error('PIN이 틀렸습니다.'), { status: 401 });
  if (!res.ok) {
    let msg = '';
    try { const j = await res.json(); msg = j.detail || j.message || ''; } catch {}
    throw Object.assign(new Error(msg || `서버 오류 (${res.status})`), { status: res.status });
  }
  return res;
}

export async function listModels() {
  return (await (await api('/api/models')).json()).models || [];
}
export async function uploadModel(name, pth, index) {
  const fd = new FormData();
  fd.append('model_name', name);
  fd.append('pth_file', pth);
  if (index) fd.append('index_file', index);
  return (await (await api('/api/models/upload', { method: 'POST', body: fd })).json()).model;
}
export async function deleteModel(name) {
  await api('/api/models/' + encodeURIComponent(name), { method: 'DELETE' });
}

const wholeView = (src) => ({
  segs: [{ start: 0, end: src.frames, src: 0, fi: 0, fo: 0, sid: src.sid }],
  srcs: { [src.sid]: { file: src.file, ch: src.ch, scale: src.scale, float: !!src.float } },
});

// 잔향 정도 (analyze-worker와 같은 Stats.spread). 클수록 마른 소리
async function tailEvidence(src) {
  const v=wholeView(src),st=new Stats(),env=[];
  for(let start=0;start<src.frames;start+=WIN) {
    const [L,R]=await readWindow(v,start,Math.min(src.frames,start+WIN));st.push(L,R,1);
    for(let at=0;at<L.length;at+=1764) {
      let power=0;const end=Math.min(at+1764,L.length);
      for(let i=at;i<end;i++) power+=L[i]**2+R[i]**2;
      env.push(10*Math.log10(power/(2*(end-at))+1e-12));
    }
  }
  let tails=0;
  for(let i=1;i+5<env.length;i++) {
    const fall=env[i]-env[i+5];
    if(env[i]<-50 || fall<7 || fall>26) continue;
    if(env.slice(i+1,i+6).every((v,j)=>v<env[i+j]+.6 && v>env[i+j]-8)){tails++;i+=5;}
  }
  const spread=st.result().spread;return spread!=null && spread<WET_SPREAD && tails>=2;
}

// 음원을 16비트 WAV로. 0dB를 넘는 음원은 줄여 보내고 받은 뒤 되돌린다
async function toWav(src) {
  let peak = 0;
  for (const p of src.peaks) if (p > peak) peak = p;
  peak *= src.float ? 1 : src.scale;
  const gain = peak > 0.999 ? 0.999 / peak : 1;
  const ch = src.ch, n = src.frames, bytes = n * ch * 2;
  const buf = new ArrayBuffer(44 + bytes), dv = new DataView(buf);
  const text = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  text(0, 'RIFF'); dv.setUint32(4, 36 + bytes, true); text(8, 'WAVE'); text(12, 'fmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, ch, true); dv.setUint32(24, SR, true);
  dv.setUint32(28, SR * ch * 2, true); dv.setUint16(32, ch * 2, true); dv.setUint16(34, 16, true);
  text(36, 'data'); dv.setUint32(40, bytes, true);
  const pcm = new Int16Array(buf, 44), v = wholeView(src);
  for (let w0 = 0; w0 < n; w0 += WIN) {
    const [L, R] = await readWindow(v, w0, Math.min(n, w0 + WIN));
    for (let i = 0; i < L.length; i++) {
      const o = (w0 + i) * ch;
      pcm[o] = Math.max(-32768, Math.min(32767, Math.round(L[i] * gain * 32767)));
      if (ch === 2) pcm[o + 1] = Math.max(-32768, Math.min(32767, Math.round(R[i] * gain * 32767)));
    }
  }
  return { blob: new Blob([buf], { type: 'audio/wav' }), gain };
}

// 연결이 끊겨도 서버 작업은 계속 돌고 있으므로, 확인하고 받는 일은 2분쯤까지 다시 시도한다
async function keepAsking(path, type, onMsg) {
  for (let miss = 0; ; miss++) {
    try { return await (await api(path))[type](); }
    catch (err) { if (err.status < 500 || miss === 40) throw err; }
    onMsg('서버 연결이 끊겨 다시 시도하는 중');
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}

async function runJob(path, src, fields, onMsg) {
  const { blob, gain } = await toWav(src);
  const fd = new FormData();
  fd.append('file', blob, 'track.wav');
  for (const [k, v] of Object.entries(fields || {})) fd.append(k, String(v));
  onMsg('서버로 보내는 중');
  const { job_id } = await (await api(path, { method: 'POST', body: fd })).json();
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const j = await keepAsking('/api/jobs/' + job_id, 'json', onMsg);
    if (j.status === 'done') break;
    if (j.status === 'failed') throw new Error(j.message || '서버 작업이 실패했습니다.');
    if (Date.now() - t0 > JOB_LIMIT_MS) throw new Error('서버 응답이 너무 오래 걸립니다.');
    onMsg(j.message || '서버에서 처리 중');
  }
  onMsg('결과 받는 중');
  const out = await keepAsking(`/api/jobs/${job_id}/audio`, 'blob', onMsg);
  return { out, gain };
}

// 받은 WAV를 원래 음원과 같은 길이·채널로 맞춘 AudioBuffer로
async function fitBuffer(E, blob, src, gain) {
  const dec = await E.ctx.decodeAudioData(await blob.arrayBuffer());
  if(!dec.length || Math.abs(dec.length-src.frames)>SR*.12) throw Error('서버 결과의 길이가 입력과 다릅니다.');
  const n=Math.min(src.frames,dec.length),width=Math.min(2*SR,Math.floor(n/3)),pairs=[];
  if(src.file && width>.3*SR) {
    const v=wholeView(src),L=dec.getChannelData(0),R=dec.getChannelData(dec.numberOfChannels-1);
    for(const f of [0,.5,1]) {
      const a=Math.round(f*(n-width)),b=a+width;pairs.push([...await readWindow(v,a,b),L.subarray(a,b),R.subarray(a,b)]);
    }
  }
  const lag=onsetLag(pairs),buf=E.ctx.createBuffer(src.ch,src.frames,SR);
  buf.dawTiming={inputFrames:src.frames,outputFrames:dec.length,lag};
  const k = 1 / gain;
  for (let c = 0; c < src.ch; c++) {
    const from = dec.getChannelData(Math.min(c, dec.numberOfChannels - 1)), to = buf.getChannelData(c);
    const end=Math.min(to.length,from.length-lag);
    for(let i=Math.max(0,-lag);i<end;i++) to[i]=from[i+lag]*k;
  }
  return buf;
}

// 음원 자리(sid)는 그대로 두고 소리만 바꾼다. idx를 새로 줘서 재생기에 남은 옛 블록을 쓰지 않게 한다
const SOUND = ['file', 'peaks', 'scale', 'fileId', 'float', 'idx'];
function useSound(E, src, sound) {
  E.srcIdx.delete(src.idx);
  for (const k of SOUND) src[k] = sound[k];
  E.srcIdx.set(src.idx,src);
  for(const take of Object.values(src.sounds || {})) E.srcIdx.set(take.idx,{...src,...take});
  for (const t of E.tracks) if (t.clips.some((c) => E.versionSid(c.sid) === src.sid)) E.updateSegs(t);
}
const pick = (s) => Object.fromEntries(SOUND.map((k) => [k, s[k]]));

// 잔향 제거 켬/끔 (끄면 원래 소리)
export function setDry(E, src, on) {
  if (!src?.sounds || src.dryOn === on) return;
  src.dryOn = on;
  useSound(E, src, on ? src.sounds.dry : src.sounds.wet);
}

let running = null;
// 보컬 트랙을 훑어 젖은 것만 잔향을 뺀다. 그다음 저장된 목소리 변환 트랙을 다시 만든다
export function autoVoice(E, changed) {
  ensureLeap(E, changed);
  if (running) { running.again = true; return running.p; }
  const job = { again: false };
  job.p = (async () => {
    do {
      job.again = false;
      for (const t of E.tracks.filter((x) => canDereverb(E, x))) {
        const src = trackSource(E, t);
        if(E.guidedPending || !src || src.missing || src.sounds) continue;
        const s = status.get(src);
        if (s && s.state !== 'off') continue;
        const saved=t.mix.voiceDry;
        if(saved && saved.version===(t.mix.version || 'source')) {
          const take=await cachedTake(E,saved.key,src);
          if(E.sources.get(src.sid)!==src) continue;
          if(take) {src.sounds={wet:pick(src),dry:take};src.dryOn=false;setDry(E,src,saved.on);
            status.set(src,{state:'done',msg:'저장한 잔향 보정'});changed();continue;}
        }
        const candidate=await tailEvidence(src);
        if(status.get(src)?.state!=='run' && !src.sounds)
          status.set(src,{state:'ready',msg:candidate ? '감쇠 꼬리가 반복됩니다. 선택 구간의 잔향을 비교해 보세요.' : '강한 잔향 근거가 적습니다. 필요하면 직접 구간을 보정할 수 있습니다.'});
        changed();
      }
      for (const hole of [...E.sources.values()].filter((s) => s.vc && s.missing)) {
        const cached=await cachedTake(E,hole.vc.cacheId,hole);
        if(E.sources.get(hole.sid)!==hole) continue;
        if(cached) {hole.missing=false;useSound(E,hole,cached);E.applyAll();changed();continue;}
        const from=E.sources.get(E.versionSid(hole.vc.from));
        if (!from || from.missing || ['measure', 'run'].includes(status.get(from)?.state)) continue;
        const s = status.get(hole);
        if (s && s.state !== 'off') continue;
        if (!server.url) { status.set(hole, { state: 'off', msg: '목소리 서버 주소를 넣으면 다시 만듭니다.' }); changed(); continue; }
        await remakeVoice(E, hole, from, changed);
      }
    } while (job.again);
  })().finally(() => { running = null; });
  running = job;
  return job.p;
}

// 실패했거나 서버 주소를 새로 넣었을 때 다시 시도
export function retryVoice(E, changed) {
  for (const src of E.sources.values()) {
    const s = status.get(src);
    if (s && (s.state === 'err' || s.state === 'off')) status.delete(src);
  }
  const s = E.guided && status.get(E.guided);
  if (s && (s.state === 'err' || s.state === 'off')) status.delete(E.guided);
  return autoVoice(E, changed);
}

// 원곡에서 Leap Xe로 뽑은 보컬을 리드 보컬 스템의 'leap' 버전으로 붙인다. 상태는 E.guided에 둔다
export const leadPart = (E) => E.guided?.parts.find((p) => category(p.label) === 'vocal') || null;
export const backingParts = (E) => E.guided?.parts.filter((p) => category(p.label) === 'backing') || [];
async function ensureLeap(E, changed) {
  const g = E.guided, part = leadPart(E), parent = part && E.sources.get(part.sid), ref = g && E.sources.get(g.reference);
  if (!part || E.guidedPending || !parent?.variants || parent.variants.leap || !ref || ref.missing) return;
  if (status.get(g) && status.get(g).state !== 'off') return;
  const say = (state, msg) => { status.set(g, { state, msg }); changed(); };
  const shape = { frames: ref.frames, ch: 2 };
  try {
    let src = null;
    status.set(g, { state: 'run', msg: '저장한 보컬 확인 중' });   // 기다리는 사이 또 불려도 한 번만 돌게
    const take = g.leap && await cachedTake(E, g.leap.key, shape);
    if (take) {
      src = { sid: crypto.randomUUID(), name: parent.name + ' · Leap Xe', frames: shape.frames, ch: 2, missing: false, derived: true, ...take };
      E.sources.set(src.sid, src); E.srcIdx.set(src.idx, src);
    } else {
      if (!server.url) { say('off', '목소리 서버 주소를 넣으면 원곡에서 Leap Xe 보컬을 받습니다.'); return; }
      say('run', '원곡 보내는 중');
      const { out, gain } = await runJob('/api/vocals', ref, null, (m) => say('run', m));
      if (E.guided !== g) return;
      src = await E.addBuffer(parent.name + ' · Leap Xe', await fitBuffer(E, out, shape, gain), { float: true, derived: true });
      if (E.guided === g) g.leap = { key: await saveTake(src) };
    }
    if (E.guided !== g) { await E.removeSource(src); return; }   // 그사이 프로젝트가 바뀜
    parent.variants.leap = src.sid;
    for (const t of E.tracks) if (t.home === part.sid) E.updateSegs(t);
    E.applyAll();
    say('done', '스템 버전에서 Leap Xe를 고를 수 있습니다.');
  } catch (err) { say('err', err.message); }
}

function phrase(E,t,src) {
  const pos=E.loop.on ? E.loop.start : E.position;
  const seg=t.segs.find(s=>!s.overlay && s.sid===src.sid && s.start<=pos && pos<s.end);
  if(!seg) throw Error('보컬 클립 안에 재생 위치를 잡으세요.');
  const end=Math.min(seg.end,E.loop.on ? E.loop.end : pos+10*SR);
  if(end<=pos || (E.loop.on && end<E.loop.end)) throw Error('하나의 보컬 클립 안에서 구간을 잡으세요.');
  return [seg.src+pos-seg.start,seg.src+end-seg.start];
}

async function patchTake(E,src,wet,base,replacement,a,b) {
  const fileId=crypto.randomUUID();
  const handle=await E.root.getFileHandle(fileId+'.pcm',{create:true});
  const peaks=new Float32Array(Math.ceil(src.frames/1024));
  const current=wholeView({...src,...base}), original=wholeView({...src,...wet});
  let writer;
  try {
    writer=await handle.createWritable();
    for (let at=0; at<src.frames; at+=131072) {
      const end=Math.min(at+131072,src.frames), left=Math.max(a,at), right=Math.min(b,end);
      const channels=await readWindow(current,at,end);
      if (left<right) {
        const restored=replacement ? null : await readWindow(original,left,right);
        for (let c=0; c<src.ch; c++) {
          const from=replacement ? replacement.getChannelData(c).subarray(left-a,right-a) : restored[c];
          const output=channels[c];
          for (let i=left; i<right; i++) {
            const weight=Math.min(1,a?(i-a)/441:1,b<src.frames?(b-1-i)/441:1);
            const idx=i-at;
            output[idx]+=weight*(from[i-left]-output[idx]);
          }
        }
      }
      await E.writePcm(writer,{getChannelData:c=>channels[c]},src.ch,end-at,peaks,1,true,0,at);
    }
    await writer.close();
    return {file:await handle.getFile(),fileId,peaks,scale:1,float:true,idx:E.nextIdx++};
  } catch (err) {
    try {await writer?.abort();} catch {}
    await E.root.removeEntry(fileId+'.pcm').catch(()=>{});
    throw err;
  }
}

export async function dereverb(E,t,region,changed,restore=false) {
  const src=trackSource(E,t);
  if(!src || status.get(src)?.state==='run' || (restore && !src.sounds)) return;
  const say=(state,msg)=>{status.set(src,{state,msg});changed();};
  let fresh;
  try {
    const [a,b]=region ? phrase(E,t,src) : [0,src.frames],wet=src.sounds?.wet || pick(src);
    const previous=src.sounds?.dry;
    say('run',restore?'선택 구간 원음 복원 중':'잔향 보정 후보를 만드는 중');
    let replacement=null;
    if (!restore) {
      const stride=src.ch*(wet.float?4:2),part={...src,...wet,file:wet.file.slice(a*stride,b*stride),frames:b-a};
      const {out,gain}=await runJob('/api/dereverb',part,null,m=>say('run',m));
      if (trackSource(E,t)!==src) return;
      replacement=await fitBuffer(E,out,part,gain);
    }
    fresh=await patchTake(E,src,wet,region && previous ? previous : wet,replacement,a,b);
    if (trackSource(E,t)!==src) return;
    const key=await saveTake(fresh);
    if (trackSource(E,t)!==src) return;
    src.sounds={wet,dry:fresh};src.dryOn=false;
    t.mix.voiceDry={key,on:true,version:t.mix.version || 'source',a,b};setDry(E,src,true);
    fresh=null;
    if (previous) {
      E.srcIdx.delete(previous.idx);
      if (previous.fileId) await E.root.removeEntry(previous.fileId+'.pcm').catch(()=>{});
    }
    say('done',restore?'선택한 구간의 원음을 복원했습니다.':'잔향 보정 후보를 원음과 비교할 수 있습니다.');
  } catch(err){say('err',err.message);}
  finally {
    if (fresh) await E.root.removeEntry(fresh.fileId+'.pcm').catch(()=>{});
    if (status.get(src)?.state==='run') status.delete(src);
  }
}

async function remakeVoice(E, hole, from, changed) {
  const say = (state, msg) => { status.set(hole, { state, msg }); changed(); };
  try {
    say('run', '목소리 다시 만드는 중');
    const { out, gain } = await runJob('/api/convert', from, convertFields(hole.vc), (m) => say('run', m));
    if (!E.sources.has(hole.sid)) return;
    const buf = await fitBuffer(E,out,from,gain);
    const fresh=await E.addBuffer(hole.name,buf,{vc:hole.vc,float:true});
    hole.vc.cacheId=await saveTake(fresh);E.fillSource(hole,fresh);
    say('done', '');
  } catch (err) {
    say('err', err.message);
  }
}

const convertFields = (vc) => ({model_name:vc.model,pitch_shift:vc.pitch,...(vc.revision?{model_revision:vc.revision}:{})});

// 보컬 트랙 t를 목소리 모델로 바꿔 새 트랙으로 넣는다. 원래 트랙은 음소거
// before: 새 트랙을 넣기 직전에 부른다 (되돌리기 한 단계)
export async function convertTrack(E, t, model,pitch,onMsg,revision=null,before) {
  const src = trackSource(E, t);
  if (!src || src.missing) throw new Error('이 트랙의 음원이 연결되지 않았습니다.');
  const vc={from:t.home,model,pitch,revision};
  const { out, gain } = await runJob('/api/convert', src, convertFields(vc), onMsg);
  const name = `${t.name} · ${model}`;
  if(!E.tracks.includes(t)) throw Error('변환하는 동안 프로젝트가 변경되었습니다.');
  const converted=await fitBuffer(E,out,src,gain);vc.timing=converted.dawTiming;
  const fresh=await E.addBuffer(name,converted,{vc,float:true});
  vc.cacheId=await saveTake(fresh);
  if(!E.tracks.includes(t)) {await E.removeSource(fresh);throw Error('변환하는 동안 프로젝트가 변경되었습니다.');}
  before();
  const nt = E.makeTrack(name, { cat: t.cat, color: t.color || colorFor(t.name) });
  nt.home = fresh.sid;
  nt.clips = t.clips.map(c=>({...c,id:newClipId(),sid:c.sid===t.home ? fresh.sid : c.sid}));
  nt.volumeDb = t.volumeDb;
  nt.mix = structuredClone(t.mix);
  delete nt.mix.voiceDry;nt.solo=t.solo;t.solo=false;
  t.muted = true;
  E.updateSegs(nt);
  E.applyAll();
  return nt;
}
