export function renderReplay(ctx, job, signal, progress) {
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./replay-worker.js',import.meta.url), {type:'module'});
    const close=()=>{
      worker.terminate();
      signal?.removeEventListener('abort',abort);
    };
    const abort=()=>{close(); reject(signal.reason);};
    signal?.addEventListener('abort',abort,{once:true});
    worker.onerror=e=>{close(); reject(Error(e.message || '재연주 작업이 중단됐습니다.'));};
    worker.onmessage=({data})=>{
      if (data.message) { progress?.(data.message); return; }
      close();
      if (data.error) return reject(Error(data.error));
      try {
        const {channels,...rest}=data.take;
        const buf=ctx.createBuffer(channels.length,job.frames,ctx.sampleRate);
        channels.forEach((ch,i)=>buf.copyToChannel(ch,i));
        resolve({...rest,buf});
      } catch (err) {reject(err);}
    };
    worker.postMessage({...job,sr:ctx.sampleRate},job.guide?[job.guide.buffer]:[]);
  });
}
