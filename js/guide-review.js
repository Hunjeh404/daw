// An independent family estimate can arbitrate between two existing reconstructions.
// Protect attacks, and veto movement in sources that the network cannot identify.
export function scoreEstimate(base,alternative,estimate,length,stem,offset) {
  let before=0,after=0,power=0,change=0,lost=0,previous=0;
  for(let pos=0;pos<base.length/2;pos+=441) {
    let a=0,b=0;
    for(let i=pos;i<Math.min(base.length/2,pos+441);i++) for(let c=0;c<2;c++) {
      const x=base[2*i+c],y=alternative[2*i+c];
      if(stem!=null){const ref=estimate[(2*stem+c)*length+offset+i];before+=(x-ref)**2;after+=(y-ref)**2;}
      a+=x*x;b+=y*y;change+=(x-y)**2;
    }
    if(previous>1e-5 && a>2*previous && b<.63*a) lost+=a;
    previous=a;power+=a;
  }
  return {before,after,power,change,lost,identified:stem!=null};
}

export function preferAlternative(scores) {
  let before=0,after=0,n=0;
  for(const s of scores) {
    if(s.lost>Math.max(1e-5,.012*s.power)) return false;
    if(!s.identified){if(s.change>Math.max(1e-5,.001*s.power)) return false;continue;}
    if(s.change<1e-8 || s.power<1e-6) continue;
    if(s.after>s.before*1.04+1e-7) return false;
    before+=s.before;after+=s.after;n++;
  }
  return n>=2 && after<before*.8;
}

export function windowsFor(spans,frames,length) {
  const guard=15435,step=length-2*guard,windows=[];
  for(const [lo,hi] of spans) for(let a=lo;a<hi;a+=step) {
    const b=Math.min(a+step,hi),start=Math.max(0,Math.min(frames-length,a-guard));
    if(b-a>=4410) windows.push({a,b,start});
  }
  return windows;
}

export async function publishReviewed(dir,out,alt,root,id,ranges,guide,signal) {
  const files=await Promise.all([out.id,alt.id].map(async key=>(await dir.getFileHandle(key+'.pcm')).getFile()));
  const writer=await(await root.getFileHandle(id+'.pcm',{create:true})).createWritable();
  const peaks=new Float32Array(Math.ceil(out.frames/1024)),regions=[];
  let delta=0,original=0,power=0,r=0;
  try {
    for(let start=0;start<out.frames;start+=32768) {
      signal?.throwIfAborted();const end=Math.min(out.frames,start+32768);
      const pcm=new Float32Array(await files[0].slice(start*8,end*8).arrayBuffer());
      while(r<ranges.length && ranges[r][1]<=start) r++;
      if(r<ranges.length && ranges[r][0]<end) {
        const other=new Float32Array(await files[1].slice(start*8,end*8).arrayBuffer());
        for(let k=r;k<ranges.length && ranges[k][0]<end;k++) {
          const [a,b]=ranges[k];
          for(let t=Math.max(a,start);t<Math.min(b,end);t++) {
            const w=Math.min(1,(t-a)/1102,(b-t)/1102),j=2*(t-start);
            pcm[j]+=w*(other[j]-pcm[j]);pcm[j+1]+=w*(other[j+1]-pcm[j+1]);
          }
        }
      }
      const ch=guide.ch,at=start+out.lag,lo=Math.max(0,at),hi=Math.max(lo,Math.min(guide.frames,end+out.lag));
      const stride=ch*(guide.float?4:2),bytes=await guide.file.slice(lo*stride,hi*stride).arrayBuffer();
      const raw=guide.float ? new Float32Array(bytes) : new Int16Array(bytes);
      let d=0,g=0;
      for(let i=0;i<pcm.length;i++) {
        const t=i>>1,x=pcm[i],v=(raw[(at+t-lo)*ch+Math.min(ch-1,i%2)] || 0)*(guide.float?1:guide.scale/32768);
        const k=(start+t)>>10;peaks[k]=Math.max(peaks[k],Math.abs(x));d+=(x-v)**2;g+=v*v;power+=x*x;
      }
      delta+=d;original+=g;
      if(d>Math.max((end-start)*2e-10,.0004*g)){if(regions.at(-1)?.[1]===start) regions.at(-1)[1]=end;else regions.push([start,end]);}
      await writer.write(pcm);
    }
    await writer.close();
  } catch(err){await writer.abort().catch(()=>{});throw err;}
  Object.assign(out,{peaks,regions,changeDb:original ? 10*Math.log10(delta/original) : null,
    compareGain:power && original ? Math.max(.5,Math.min(2,Math.sqrt(original/power))) : 1});
}
