// One stereo peaking filter per confirmed tone, with the same cutoff in live and offline rendering.
export class TrackTones {
  constructor(config) {
    this.start=config.start;this.end=config.end;
    this.filters=config.tones.filter(t=>t.on).map(t=>{
      const w=2*Math.PI*t.f/44100,alpha=Math.sin(w)/(2*Math.max(50,t.f/8)),A=10**(-t.db/40),a0=1+alpha/A;
      return {b0:(1+alpha*A)/a0,b1:-2*Math.cos(w)/a0,b2:(1-alpha*A)/a0,a1:-2*Math.cos(w)/a0,a2:(1-alpha/A)/a0,z:new Float64Array(4)};
    });
  }
  reset() {for(const f of this.filters) f.z.fill(0);}
  sample(x,ch,pos) {
    if(pos<this.start || pos>=this.end) return x;
    if(!ch && pos===this.start) this.reset();
    let y=x;
    for(const f of this.filters) {
      const i=2*ch,v=f.b0*y+f.z[i];
      f.z[i]=f.b1*y-f.a1*v+f.z[i+1];f.z[i+1]=f.b2*y-f.a2*v;y=v;
    }
    return x+Math.min(1,(pos-this.start)/441,(this.end-pos)/441)*(y-x);
  }
}
