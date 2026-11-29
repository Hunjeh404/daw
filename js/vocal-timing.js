const HOP=220;
function onsets(L,R) {
  const e=new Float64Array(Math.floor(L.length/HOP));let prev=-100;
  for(let j=0;j<e.length;j++) {
    let p=0;for(let i=j*HOP;i<(j+1)*HOP;i++) p+=L[i]*L[i]+R[i]*R[i];
    const db=10*Math.log10(p/(2*HOP)+1e-10);e[j]=Math.min(24,Math.max(0,db-prev));prev=db;
  }
  return e;
}
export function onsetLag(pairs) {
  const lags=[];
  for(const [inL,inR,outL,outR] of pairs) {
    const x=onsets(inL,inR),y=onsets(outL,outR),n=Math.min(x.length,y.length);
    let best=0,peak=-1,zero=0;
    for(let lag=-10;lag<=10;lag++) {
      let xx=0,yy=0,xy=0;
      for(let i=11;i<n-11;i++) {xx+=x[i]**2;yy+=y[i+lag]**2;xy+=x[i]*y[i+lag];}
      const corr=xx>16 && yy>16 ? xy/Math.sqrt(xx*yy) : 0;
      if(!lag) zero=corr;if(corr>peak){peak=corr;best=lag;}
    }
    if(peak>.72 && peak-zero>.13) lags.push(best);
  }
  if(lags.length<2 || Math.max(...lags)-Math.min(...lags)>1) return 0;
  return lags.sort((a,b)=>a-b)[lags.length>>1]*HOP;
}
