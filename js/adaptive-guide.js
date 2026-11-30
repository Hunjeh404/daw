// Use the complex guide as the baseline. The shared correction across parts
// preserves both stereo channels of the reference, including cancellation.
export class GuideDecision {
  constructor(width, parts) {
    this.blend=new Float64Array(width);
    this.denom=new Float64Array(width);
    this.used=new Uint8Array(parts);
    this.residual=Array.from({length:2},()=>({re:new Float64Array(width),im:new Float64Array(width)}));
  }
  prepare(bins,energy,total,hints,previous) {
    this.used.fill(0);
    let shared=0,overall=0;
    for(let k=0;k<total.length;k++) {
      let sumPower=0,error=0,largest=0,denom=0;
      for(let ch=0;ch<2;ch++) {
        let re=0,im=0;
        for(let j=1;j<bins.length;j++) {re+=bins[j][ch].re[k];im+=bins[j][ch].im[k];}
        sumPower+=re*re+im*im;
        const dr=bins[0][ch].re[k]-re,di=bins[0][ch].im[k]-im;
        this.residual[ch].re[k]=dr;this.residual[ch].im[k]=di;error+=dr*dr+di*di;
      }
      for(let j=1;j<energy.length;j++) {
        const own=energy[j][k];
        largest=Math.max(largest,own);denom+=own*(1+.5*hints[j-1][k]);
      }
      this.denom[k]=denom;
      const mix=energy[0][k],overlap=1-largest/(total[k] || 1);
      const attack=mix>2.5*(previous[k]+1e-8);
      const excess=overlap>.12 && sumPower>1.18*total[k] && mix<.83*sumPower && error>.01*sumPower && total[k]>1e-5;
      this.blend[k]=excess && !attack ? Math.min(.75,this.blend[k]+.2) : 0;
      if (denom > 1e-20 && error > 1e-10) {
        for (let j=0; j<hints.length; j++) {
          if (!hints[j][k] || this.used[j]) continue;
          const own=energy[j+1][k];
          const change=own*((1+.5*hints[j][k])/denom - 1/(total[k] || 1));
          if (change*change*error > Math.max(1e-10,mix*1e-8)) this.used[j]=1;
        }
      }
      overall+=mix;
      if(!attack && overlap>.17 && sumPower>1.22*total[k] && mix>1e-5) shared+=mix;
    }
    return shared>.17*overall && overall>1e-3;
  }
  apply(j,ch,bins,energies,hints,candidate) {
    const stem=bins[j+1][ch],res=this.residual[ch];
    for(let k=0;k<this.blend.length;k++) {
      const w=this.denom[k]>1e-20 ? energies[j+1][k]*(1+.5*hints[j][k])/this.denom[k] : 1/(bins.length-1);
      const re=stem.re[k]+w*res.re[k],im=stem.im[k]+w*res.im[k];
      candidate.re[k]=re+this.blend[k]*(candidate.re[k]-re);
      candidate.im[k]=im+this.blend[k]*(candidate.im[k]-im);
    }
  }
}
