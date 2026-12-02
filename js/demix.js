import { withCheckpoint,copyOutput,readState } from './checkpoint.js';

export function runModel(job, status, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./demix-worker.js', import.meta.url), { type: 'module' });
    const stop = () => { worker.terminate(); signal?.removeEventListener('abort', cancel); };
    const cancel = () => { stop(); reject(signal.reason); };
    signal?.addEventListener('abort', cancel, { once: true });
    worker.onerror = err => { stop(); reject(Error(err.message || '자동 분리가 중단되었습니다.')); };
    worker.onmessage = ({ data }) => {
      if (data.status) { status(data.status); return; }
      stop();
      if (data.error) reject(Object.assign(new Error(data.error), { name: data.name || 'Error', retryCPU: data.retryCPU }));
      else resolve(data.peaks);
    };
    worker.postMessage(job);
  });
}

// Terminating an inference worker is asynchronous. Chromium can briefly hold
// its sync access handles after terminate() returns.
async function removePartial(root, id) {
  for (let attempt = 0; ; attempt++) {
    try { await root.removeEntry(id + '.pcm'); return; }
    catch (err) {
      if (err.name === 'NotFoundError') return;
      if (err.name !== 'NoModificationAllowedError' || attempt === 7) throw err;
      await new Promise(resolve => setTimeout(resolve, 40*(attempt+1)));
    }
  }
}

export async function rebuildDemix(E, status, signal) {
  const { reference, parts } = E.guided;
  const ref = E.sources.get(reference);
  const ids = parts.map(p => p.sid);
  try {
    const peaks=await withCheckpoint([ref.file],['demix-2',E.guided.separation,ref.ch,ref.frames],signal,async(dir,saved)=>{
      const {quota,usage}=await navigator.storage.estimate();
      if(quota && quota-usage<(ref.frames*2-saved.at)*8*ids.length) throw Error('6개 스템을 저장할 공간이 부족합니다.');
      const stable=ids.map((_,i)=>'stem-'+i);
      const job={model:E.guided.separation,root:dir,ref:{file:ref.file,frames:ref.frames,ch:ref.ch},ids:stable,checkpoint:saved};
      if(saved.at) status('저장한 '+(saved.at/44100).toFixed(1)+'초부터 재개');
      let result;
      try {result=await runModel(job,status,signal);}
      catch(err) {
        if(!err.retryCPU) throw err;
        status('CPU로 저장한 구간부터 재개합니다.');
        result=await runModel({...job,cpuOnly:true,checkpoint:await readState(dir) || {at:0}},status,signal);
      }
      for(const [j,id] of ids.entries()) await copyOutput(dir,stable[j],E.root,id,signal);
      return result;
    });
    const files = await Promise.all(ids.map(async id => (await E.root.getFileHandle(id + '.pcm')).getFile()));
    for (const [j,id] of ids.entries()) {
      Object.assign(E.sources.get(id), { fileId: id, file: files[j], peaks: peaks[j], missing: false });
    }
    for (const t of E.tracks) E.updateSegs(t);
    E.applyAll();
  } catch (err) {
    await Promise.all(ids.map(id => removePartial(E.root, id)));
    throw err;
  }
}
