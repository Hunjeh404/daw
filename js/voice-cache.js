import { usedTakes } from './project.js';

const directory=async()=>(await navigator.storage.getDirectory()).getDirectoryHandle('voice-takes',{create:true});

export async function saveTake(src) {
  const dir=await directory(),key=crypto.randomUUID();
  try {
    const audio=await dir.getFileHandle(key+'.pcm',{create:true});
    await src.file.stream().pipeTo(await audio.createWritable());
    const file=await dir.getFileHandle(key+'.peaks',{create:true}),w=await file.createWritable();
    await w.write(src.peaks);await w.close();return key;
  } catch(e) {
    await dir.removeEntry(key+'.pcm').catch(()=>{});await dir.removeEntry(key+'.peaks').catch(()=>{});throw e;
  }
}
export async function cachedTake(E,key,src) {
  if(!key || !/^[a-f0-9-]{36}$/i.test(key)) return null;
  const dir=await directory();
  try {
    const file=await(await dir.getFileHandle(key+'.pcm')).getFile(),peakFile=await(await dir.getFileHandle(key+'.peaks')).getFile();
    if(file.size!==src.frames*src.ch*4 || peakFile.size!==Math.ceil(src.frames/1024)*4) return null;
    return {file,peaks:new Float32Array(await peakFile.arrayBuffer()),float:true,scale:1,idx:E.nextIdx++,fileId:null};
  } catch(e) {if(e.name==='NotFoundError') return null;throw e;}
}

// 저장한 프로젝트가 쓰지 않고 30일이 지난 서버 결과와 보컬 녹음을 지운다
export async function clearOldTakes() {
  const tabs=(await navigator.locks.query()).held.filter(l=>l.name.startsWith('daw-s-'));
  if(tabs.length>1) return;   // 다른 탭에 열어 둔 작업이 쓰고 있을 수 있다
  const dir=await directory(),old=[];
  for await(const [name,file] of dir.entries()) if((await file.getFile()).lastModified<Date.now()-30*86400e3) old.push(name);
  if(!old.length) return;
  const used=await usedTakes();
  for(const name of old) if(!used.has(name.split('.')[0])) await dir.removeEntry(name).catch(()=>{});
}
