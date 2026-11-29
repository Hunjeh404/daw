import { readWindow } from './pcm.js';

export async function measureGuideSum(E) {
  const ref=E.sources.get(E.guided.reference);
  const reference=E.srcView({segs:[{sid:ref.sid,start:0,end:ref.frames,src:0,fi:0,fo:0}]});
  const views=E.guided.parts.map(p=>E.tracks.find(t=>t.id===p.trackId)).filter(Boolean).map(t=>E.srcView(t));
  let delta=0,power=0;
  for(let a=0;a<E.duration;a+=131072) {
    const b=Math.min(E.duration,a+131072),[L,R]=await readWindow(reference,a,b);
    const sumL=new Float64Array(b-a),sumR=new Float64Array(b-a);
    for(const v of views) {
      const [l,r]=await readWindow(v,a,b);
      for(let i=0;i<l.length;i++) {sumL[i]+=l[i];sumR[i]+=r[i];}
    }
    for(let i=0;i<L.length;i++) {power+=L[i]**2+R[i]**2;delta+=(sumL[i]-L[i])**2+(sumR[i]-R[i])**2;}
  }
  return power ? 10*Math.log10(delta/power) : null;
}
