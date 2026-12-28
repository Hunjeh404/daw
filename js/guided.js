import { publishReviewed } from './guide-review.js';
// 원곡과 가이드 스템은 항상 보존하고, 다시 만들 수 있는 분리 파일만 별도 보관한다.
import { withCheckpoint,copyOutput,clearStopped,withRoom } from './checkpoint.js';
import { preferredModel } from './demix-models.js';
import { listZip, readEntry, readEntryBlob } from './zip.js';
import { parseMidi } from './midi.js';
import { category, colorFor } from './cats.js';
import { newClipId } from './engine.js';

const stemName = name => name.split('/').pop().replace(/\.(wav|midi?)$/i, '').normalize('NFC');
const shortName = name => name.match(/\(([^()]*)\)$/)?.[1] || name;

function runWorker(job, status, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./guided-worker.js', import.meta.url), { type: 'module' });
    const stop=()=>{worker.terminate();signal?.removeEventListener('abort',cancel);};
    const cancel=()=>{stop();reject(signal.reason);};
    signal?.addEventListener('abort',cancel,{once:true});
    worker.onerror = e => { stop(); reject(Error(e.message || '분리 워커가 중단되었습니다.')); };
    worker.onmessage = ({ data }) => {
      if ('progress' in data) return status('원곡 재분리 ' + Math.round(data.progress * 100) + '%');
      stop();
      if (data.error) reject(Error(data.error)); else resolve(data.outputs);
    };
    worker.postMessage(job);
  });
}

export async function rebuildGuided(E, status, signal) {
  if (!E.guidedPending || E.missingSources.length) return;
  if (E.singleWav) {
    const { rebuildDemix } = await import('./demix.js');
    return rebuildDemix(E, status, signal);
  }
  const sources = E.guidedIds.map(sid => {
    const { file, frames, ch, scale, float } = E.sources.get(sid);
    return { file, frames, ch, scale, float };
  });
  status('원곡과 스템의 길이·파형 정렬 확인 중');
  const { parts } = E.guided;
  const adaptive=E.guided.separation==='adaptive-guide-v2';
  const job={sources,parts,automatic:!!E.guided.automatic,adaptive,stereoWiener:adaptive || E.guided.separation==='stereo-wiener-v1'};
  const recipe=['guide-4',job.automatic,job.stereoWiener,adaptive,E.guided.reviewModel,sources.map(s=>[s.ch,s.frames,s.scale,s.float]),parts.map(p=>[p.kind,p.notes])];
  const outputs=await withCheckpoint(sources.map(s=>s.file),recipe,signal,async(dir,checkpoint)=>{
    if(checkpoint.at) status('저장한 '+(checkpoint.at/44100).toFixed(1)+'초부터 재개');
    const result=await runWorker({...job,root:dir,checkpoint},status,signal);
    let ranges=[];
    if(E.guided.reviewModel && adaptive){
      const families={bass:0,drums:1,perc:1,vocal:3,backing:3,guitar:4};
      const mapping=parts.map(p=>families[category(p.label)] ?? (/piano|피아노/i.test(p.label)?5:null));
      const candidates=parts.map((_,j)=>({auto:result.find(o=>o.j===j && o.mode==='auto').id,wav:result.find(o=>o.j===j && o.mode==='wav').id,
        stem:mapping.filter(id=>id===mapping[j]).length===1 ? mapping[j] : null}));
      const spans=result.find(o=>o.review)?.review || [];
      E.guided.reviewMessage='교차 확인 대상 구간 없음';
      if(spans.length && candidates.filter(c=>c.stem!=null).length>=2) {
        const {runModel}=await import('./demix.js');
        const inspect={kind:'review',root:dir,ref:sources[0],model:E.guided.reviewModel,candidates,spans};
        try {
          let checked;
          try {checked=await runModel(inspect,status,signal);}
          catch(err){if(!err.retryCPU) throw err;checked=await runModel({...inspect,cpuOnly:true},status,signal);}
          ranges=checked.ranges;
          E.guided.reviewMessage='AI가 '+checked.next+'개 구간 비교 · '+ranges.length+'개 구간 재분리본 채택';
        } catch(err){signal?.throwIfAborted();E.guided.reviewMessage='AI 확인 생략 · '+err.message+' · 가이드 보정본 사용';}
      }
    }
    const stable=result.map(o=>({...o})),created=[];
    try {
      for(const out of result) {
        const sid=crypto.randomUUID();created.push(sid);
        if(out.mode==='auto' && ranges.length) await publishReviewed(dir,out,stable.find(v=>v.j===out.j && v.mode==='wav'),E.root,sid,ranges,sources[out.j+1],signal);
        else await copyOutput(dir,out.id,E.root,sid,signal);
        out.id=sid;
      }
      return result;
    } catch(err) {
      for(const id of created) await E.root.removeEntry(id+'.pcm').catch(()=>{});
      throw err;
    }
  });
  const staged = [];
  try {
    for (const out of outputs) {
      const parent = E.sources.get(parts[out.j].sid);
      const handle = await E.root.getFileHandle(out.id + '.pcm');
      staged.push({ parent, mode: out.mode, source: {
        sid: out.id, fileId: out.id, file: await handle.getFile(), idx: E.nextIdx++,
        name: parent.name, frames: out.frames, ch: 2, scale: 1, float: true,
        peaks: out.peaks, changeDb:out.changeDb,compareGain:out.compareGain,regions:out.regions,hintFrames:out.hintFrames,lag:out.lag,correlation:out.correlation, derived: true,
      } });
    }
  } catch (err) {
    await Promise.all(outputs.map(o => E.root.removeEntry(o.id + '.pcm').catch(() => {})));
    throw err;
  }
  for (const { parent, mode, source } of staged) {
    E.sources.set(source.sid, source); E.srcIdx.set(source.idx, source);
    (parent.variants ||= {})[mode] = source.sid;
  }
  for (const t of E.tracks) {
    for (const clip of t.clips) {
      const parent=E.sources.get(clip.sid);
      if (parent?.variants && clip.src===0 && clip.len===parent.frames) clip.len=sources[0].frames;
    }
    E.updateSegs(t);
  }
  E.applyAll();
}

export async function importGuided(E, reference, zip, status, signal, extraMidi=[], review=false, model) {
  if (E.tracks.length || E.guided) throw Error('프로젝트 메뉴에서 새 프로젝트를 연 뒤 불러오세요.');
  const entries = (await listZip(zip)).filter(e => !/(^|\/)(__MACOSX\/|\._)/.test(e.name));
  const wavs = entries.filter(e => /\.wav$/i.test(e.name));
  if (wavs.length < 2) throw Error('ZIP 안에 악기별 WAV가 두 개 이상 필요합니다.');
  const names = wavs.map(e => stemName(e.name));
  if (new Set([...names, stemName(reference.name)]).size !== names.length+1)
    throw Error('파일 이름이 겹칩니다. 원곡과 각 스템의 이름을 구분하세요.');
  const fromZip=(file,entries)=>entries.filter(e=>/\.midi?$/i.test(e.name) && !/(^|\/)(__MACOSX\/|\._)/.test(e.name))
    .map(e=>({name:e.name,read:()=>readEntry(file,e)}));
  const extras=[];
  for(const file of extraMidi) {
    if(/\.zip$/i.test(file.name)) extras.push(...fromZip(file,await listZip(file)));
    else extras.push({name:file.name,read:()=>file.arrayBuffer()});
  }
  const mids=[...extras,...fromZip(zip,entries).filter(m=>!extras.some(e=>stemName(e.name)===stemName(m.name)))];
  const key=name=>shortName(stemName(name)).toLowerCase().replace(/^\s*\d+[\s_.-]*/,'').replace(/[^\p{L}\p{N}]/gu,'');
  const matches=names.map(n=>{
    const exact=mids.filter(m=>key(m.name)===key(n));
    if(exact.length) return exact;
    const kind=category(shortName(n));
    return names.filter(x=>category(shortName(x))===kind).length===1 ? mids.filter(m=>category(shortName(stemName(m.name)))===kind) : [];
  });
  const created = [], parts = [];
  let stage = false;
  try {
    status('원곡 WAV 읽는 중');
    const ref = await withRoom(() => E.addSource(stemName(reference.name), reference, { float: true },signal));
    created.push(ref);
    const required = ref.frames * 8 * wavs.length;
    const short = async () => { const { quota, usage } = await navigator.storage.estimate(); return quota && quota - usage < required; };
    if (await short()) await clearStopped();
    if (await short()) {
      throw Error('이 곡을 처리하려면 브라우저 저장공간 약 ' + ((required + ref.file.size)/1e9).toFixed(1) + ' GB가 필요합니다. 공간을 확보하거나 더 짧은 구간을 선택하세요.');
    }
    for (const [j, entry] of wavs.entries()) {
      const name = names[j], label = shortName(name), cat = category(label);
      status('가이드 스템 ' + (j+1) + '/' + wavs.length + ' · ' + label);
      const s = await withRoom(async () => E.addSource(name, await readEntryBlob(zip, entry), { float: true },signal));
      created.push(s);
      const part = { sid: s.sid, trackId: crypto.randomUUID(), version: 'auto', label };
      const eligible=['bass','drums','perc','keys'].includes(cat), candidates=matches[j];
      part.midiStatus=!eligible ? '보조 대상 아님' : !candidates.length ? '매칭 없음' : '중복 후보 · 제외';
      if(eligible && candidates.length===1 && matches.filter(m=>m.includes(candidates[0])).length===1) {
        try {
          const bytes = new Uint8Array(await candidates[0].read());
          const midi = parseMidi(bytes);
          // Keep the complete SMF for replay. The source-separation worker
          // still uses rhythm instruments only.
          if (cat==='keys' || cat==='bass') {
            let binary='';
            for (let k=0;k<bytes.length;k+=8192) binary+=String.fromCharCode(...bytes.subarray(k,k+8192));
            part.replayMidi={ name:stemName(candidates[0].name)+'.mid', b64:btoa(binary) };
          }
          const duration = ref.frames / E.ctx.sampleRate;
          part.notes = midi.notes.filter(n => n.t >= 0 && n.t < duration && n.end > n.t)
            .map(({ t, end, note, vel, ch }) => ({ t, end, note, vel, ch }));
          part.kind=cat;
          part.midiStatus=stemName(candidates[0].name)+' · 유효 노트 '+part.notes.length+'개';
        } catch {
          part.midiStatus='MIDI 해석 실패';
        }
      }
      parts.push(part);
    }
    E.guided = { reference: ref.sid, parts, automatic: true, separation:'adaptive-guide-v2',reviewModel:review ? preferredModel(navigator,model) : null }; stage = true;
    await rebuildGuided(E, status, signal);
    for (const p of parts) {
      const s = E.sources.get(p.sid);
      const t = E.makeTrack(p.label, { id: p.trackId, color: colorFor(p.label) });
      t.mix.version = p.version; t.home = p.sid;
      t.clips = [{ id: newClipId(), sid: p.sid, start: 0, src: 0, len: ref.frames, fi: 0, fo: 0 }];
      E.updateSegs(t);
    }
    E.mm.low.on = E.mm.space.on = E.mm.lim.on = false;
    E.applyAll();
  } catch (err) {
    if (stage) await E.clearAll();
    else for (const s of created) await E.removeSource(s);
    throw err;
  }
}
