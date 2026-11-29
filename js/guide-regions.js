export function guideLayers(s,guide,ranges) {
  const layers=[s];
  for(const [a,b] of ranges || []) {
    const r0=s.start+a-s.src,r1=s.start+b-s.src,start=Math.max(s.start,r0),end=Math.min(s.end,r1);
    if(start>=end) continue;
    const copy={...s,start,end,src:s.src+start-s.start,fadeStart:s.start,fadeEnd:s.end,r0,r1,overlay:true};
    layers.push({...copy,sign:-1,k:-s.k},{...copy,sid:guide.sid,idx:guide.idx,ch:guide.ch,sign:1,k:guide.float?32768:guide.scale});
  }
  return layers;
}

export function regionGain(pos,s) {
  return s.r0==null ? 1 : Math.min(1,(pos-s.r0)/441,(s.r1-pos)/441);
}
