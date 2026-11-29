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
