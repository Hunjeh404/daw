// Prefixes are reusable only for the same PCM, guide notes and algorithm revision.
async function digest(data) { return new Uint8Array(await crypto.subtle.digest('SHA-256',data)); }

async function jobKey(files, recipe, signal) {
  const chunks=[new TextEncoder().encode(JSON.stringify(recipe))];
  for(const file of files) {
    chunks.push(new TextEncoder().encode('|'+file.size+'|'));
    for(let i=0;i<file.size;i+=4194304) {
      signal?.throwIfAborted();
      chunks.push(await digest(await file.slice(i,i+4194304).arrayBuffer()));
    }
  }
  return Array.from(await digest(await new Blob(chunks).arrayBuffer()),v=>v.toString(16).padStart(2,'0')).join('');
}

export async function readState(dir,name='progress') {
  try { return JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text()); }
  catch(e) { if(e.name==='NotFoundError') return null; throw e; }
}

export async function writeFile(dir,name,data) {
  const file=await dir.getFileHandle(name,{create:true});
  const writer=await file.createWritable();
  try {await writer.write(data);await writer.close();}
  catch(err){await writer.abort().catch(()=>{});throw err;}
}

export const saveState=(dir,state,name='progress')=>writeFile(dir,name,JSON.stringify(state));

// 멈춘 뒤 다시 하지 않은 다른 곡의 중간 파일을 지운다. 다른 탭에서 분리 중인 것은 잠금으로 가려낸다
export async function clearStopped(keep) {
  const base=await(await navigator.storage.getDirectory()).getDirectoryHandle('separation-v2',{create:true});
  const held=new Set((await navigator.locks.query()).held.map(l=>l.name)),old=[];
  for await(const name of base.keys()) if(name!==keep && !held.has('separation-'+name)) old.push(name);
  for(const name of old) await base.removeEntry(name,{recursive:true}).catch(()=>{});
}

// 저장하다 자리가 모자라면 멈춘 분리의 중간 파일을 비우고 한 번 더 한다
export async function withRoom(save) {
  try { return await save(); }
  catch(err) { if(err.name!=='QuotaExceededError') throw err; }
  await clearStopped();
  return save();
}

export async function withCheckpoint(files,recipe,signal,action) {
  const key=await jobKey(files,recipe,signal);
  const base=await(await navigator.storage.getDirectory()).getDirectoryHandle('separation-v2',{create:true});
  return navigator.locks.request('separation-'+key,signal ? {signal} : {},async()=>{
    await clearStopped(key);
    const root=await base.getDirectoryHandle(key,{create:true});
    const result=await action(root,await readState(root) || {at:0});
    await base.removeEntry(key,{recursive:true});
    return result;
  });
}

export async function copyOutput(root,from,target,to,signal) {
  const file=await(await root.getFileHandle(from+'.pcm')).getFile();
  const writer=await(await target.getFileHandle(to+'.pcm',{create:true})).createWritable();
  await file.stream().pipeTo(writer,signal ? {signal} : {});
}

export async function readPeaks(file,frames,peaks) {
  for(let start=0;start<frames;start+=131072) {
    const end=Math.min(frames,start+131072);
    const data=new Float32Array(await file.slice(start*8,end*8).arrayBuffer());
    if(data.length!==(end-start)*2) throw Error('분리 체크포인트 길이가 맞지 않습니다.');
    for(let i=0;i<data.length;i+=2) {
      const j=(start+i/2)>>10; peaks[j]=Math.max(peaks[j],Math.abs(data[i]),Math.abs(data[i+1]));
    }
  }
}
