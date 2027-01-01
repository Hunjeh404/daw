import { SR, newClipId } from './engine.js';
import { listZip, readEntryBlob } from './zip.js';
import { readWindow } from './pcm.js';
import { wavLayout } from './wav-chunks.js';
import { WavWriter, download } from './filewrite.js';
import { guessInstrument, instruments, matchMidi } from './replay-midi.js';
import { renderReplay } from './replay-render.js';
import { rangeInput } from './ui.js';

const $=key=>document.getElementById('rp'+key);
const stamp=t=>Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');
const bare=s=>s.split('/').pop().normalize('NFC');
const stemTitle=s=>s.replace(/\.wav$/i,'');
const midiBytes=b64=>Uint8Array.from(atob(b64),c=>c.charCodeAt(0));

async function collect(files) {
  const items=[];
  const accept=(name,size,get)=>{
    if (!/\.(wav|midi?)$/i.test(name) || /(^|\/)(__MACOSX\/|\._)/.test(name)) return;
    const midi=/\.midi?$/i.test(name);
    if (size > (midi ? 4 : 512)*1024**2) throw Error(bare(name)+' 파일이 너무 큽니다.');
    items.push({name:bare(name),midi,get});
  };
  for (const f of files) {
    if (/\.zip$/i.test(f.name)) {
      for (const e of await listZip(f)) accept(e.name,e.size,()=>readEntryBlob(f,e));
    } else accept(f.name,f.size,()=>f);
  }
  if (!items.length) throw Error('WAV 또는 MIDI 파일을 찾지 못했습니다.');
  return items;
}

async function readStem(ctx,item,signal) {
  if (!item.src) {
    const blob=await item.get();
    signal.throwIfAborted();
    const layout=await wavLayout(blob);
    if (layout && layout.frames/layout.rate>1200) throw Error('스템 길이는 20분 이하여야 합니다.');
    return ctx.decodeAudioData(await blob.arrayBuffer());
  }
  const {src}=item;
  const view={srcs:{input:src},segs:[{start:0,end:src.frames,fi:0,fo:0,src:0,sid:'input'}]};
  const buf=ctx.createBuffer(src.ch,src.frames,SR);
  for (let i=0;i<src.frames;i+=SR*8) {
    signal.throwIfAborted();
    const [l,r]=await readWindow(view,i,Math.min(i+SR*8,src.frames));
    buf.copyToChannel(l,0,i);
    if (src.ch===2) buf.copyToChannel(r,1,i);
  }
  return buf;
}

function guideFrom(buf) {
  const x=new Float32Array(Math.ceil(buf.length/8));
  const left=buf.getChannelData(0), right=buf.getChannelData(buf.numberOfChannels-1);
  for (let i=0; i<buf.length; i++) x[i>>3]+=(left[i]+right[i])/16;
  return x;
}

function draw(buf, original) {
  const canvas=$('Canvas'), g=canvas.getContext('2d');
  const {width,height}=canvas;
  g.clearRect(0,0,width,height);
  for (const [i,sound] of [original,buf].entries()) {
    const samples=sound.getChannelData(0);
    const levels=new Float32Array(width);
    for (let j=0;j<samples.length;j+=4) {
      const at=Math.floor(j*width/samples.length);
      levels[at]=Math.max(levels[at],Math.abs(samples[j]));
    }
    const peak=Math.max(.0001,...levels);
    g.fillStyle=i?'#edaa4c':'#8da8bc';
    for (const [j,l] of levels.entries()) {
      const d=Math.max(1,l/peak*.228*height);
      g.fillRect(j,(.25+i*.5)*height-d,1,2*d);
    }
  }
}

export function initReplay({engine:E,cleared,pushUndo,updatePlayBtn,flash,isBusy,added}) {
  const dialog=document.getElementById('replay');
  let files=[],stems=[],midis=[],kind='rhodes',task=null,take=null;
  let play=null,at=0,side=1,animation=0;
  const selected=()=>stems[$('Stem').value];
  const message=(s='',error=false)=>{
    $('Status').textContent=s;
    $('Status').classList.toggle('error',error);
  };
  function position() {
    if (play) at=Math.min(take.buf.duration, E.ctx.currentTime-play.zero);
    $('Seek').value=at;
    $('Cursor').style.left=100*at/take.buf.duration+'%';
    $('Clock').textContent=stamp(at)+' / '+stamp(take.buf.duration);
    if (play) animation=requestAnimationFrame(position);
  }
  function pause() {
    if (!play) return;
    cancelAnimationFrame(animation);
    at=Math.min(take.buf.duration,E.ctx.currentTime-play.zero);
    for (const src of play.nodes) { src.onended=null; src.stop(); src.disconnect(); }
    for (const gain of play.gains) gain.disconnect();
    play=null;
    $('Play').textContent='재생';
  }
  function start() {
    if (!take || play) return;
    if (at>=take.buf.duration-.005) at=0;
    const ctx=E.ctx, when=ctx.currentTime;
    ctx.resume().catch(err=>message(err.message,true));
    play={zero:when-at,gains:[],nodes:[]};
    for (const [i,b] of [take.original,take.buf].entries()) {
      const src=ctx.createBufferSource(), gain=ctx.createGain();
      src.buffer=b;
      gain.gain.value=i===side?1:0;
      src.connect(gain).connect(ctx.destination);
      play.nodes.push(src); play.gains.push(gain);
      src.start(when,at);
    }
    play.nodes[1].onended=()=>{pause(); at=0; position();};
    $('Play').textContent='일시정지';
    position();
  }
  function compare(i) {
    side=i;
    for (const [k,button] of [$('Original'),$('Take')].entries()) {
      button.setAttribute('aria-pressed',String(i===k));
      if (play) play.gains[k].gain.setTargetAtTime(i===k?1:0,E.ctx.currentTime,.006);
    }
  }
  function seek(t,resume=!!play) {
    pause(); at=Math.max(0,t);
    if (resume) start(); else position();
  }
  let seeking=false;
  $('Seek').onpointerdown=()=>{seeking=!!play;pause();};
  $('Seek').oninput=()=>seek(Number($('Seek').value));
  $('Seek').onpointerup=$('Seek').onpointercancel=()=>{if (seeking) start(); seeking=false;};
  $('Play').onclick=()=>play?pause():start();
  $('Original').onclick=()=>compare(0);
  $('Take').onclick=()=>compare(1);
  function invalidate() {
    pause(); take=null; at=0;
    $('Result').hidden=true;
    $('Marks').replaceChildren();
    message();
    $('Run').disabled=!selected() || !midis[$('Midi').value];
  }
  function choose(k) {
    kind=k;
    $('Keys').setAttribute('aria-pressed',String(k==='rhodes'));
    $('Bass').setAttribute('aria-pressed',String(k==='upright'));
    $('Correct').disabled=k!=='upright';
    $('MonoBox').hidden=k!=='upright';
    invalidate();
  }
  function changeStem() {
    const stem=selected();
    const pair=stem && (midis.find(m=>m.track && m.track===stem.track) || matchMidi(stem.name,midis));
    $('Midi').value=pair ? midis.indexOf(pair) : (midis.length===1 && stems.length===1 ? '0' : '');
    choose(guessInstrument(stem?.name||'') || 'rhodes');
    if (stem && !$('Midi').value) message(midis.length?'해당 스템의 MIDI를 선택하세요.':'같은 악기의 MIDI를 추가하세요.');
    if (!stem && midis.length) message('대조할 WAV 스템을 추가하세요.');
  }
  function populate(preferred) {
    stems=files.filter(f=>!f.midi);
    midis=files.filter(f=>f.midi);
    for (const t of E.tracks) {
      const src=E.sources.get(t.home);
      if (!src || src.missing || src.midi || src.vc || src.tune || t.mix.ref) continue;
      const part=E.guided?.parts.find(p=>p.trackId===t.id);
      stems.push({name:t.name,track:t,src:E.sources.get(src.variants?.guide)||src});
      if (part?.replayMidi) midis.push({name:part.replayMidi.name,track:t,bytes:()=>midiBytes(part.replayMidi.b64)});
    }
    for (const [key,items,empty] of [['Stem',stems,'WAV 선택'],['Midi',midis,'MIDI 선택']]) {
      $(key).replaceChildren(new Option(empty,''));
      items.forEach((item,i)=>$(key).add(new Option((item.track?'트랙 · ':'')+item.name,i)));
    }
    const preferredIndex=stems.findIndex(s=>s.name===preferred);
    const auto=stems.findIndex(s=>guessInstrument(s.name) && matchMidi(s.name,midis));
    const supported=stems.findIndex(s=>guessInstrument(s.name));
    if (stems.length) $('Stem').value=String(preferredIndex>=0?preferredIndex:auto>=0?auto:Math.max(0,supported));
    $('Clear').hidden=!files.length;
    changeStem();
  }
  $('Stem').onchange=changeStem;
  $('Midi').onchange=invalidate;
  $('Keys').onclick=()=>choose('rhodes');
  $('Bass').onclick=()=>choose('upright');
  for (const key of ['Strength','Tone','Offset','Correct','Suppress','Mono']) {
    const change=()=>{
      if ($(key+'Val')) $(key+'Val').textContent=$(key).value+'%';
      invalidate();
    };
    if ($(key).type==='range') rangeInput($(key),change); else $(key).oninput=change;
  }
  $('Clear').onclick=()=>{files=[];populate();};
  async function importFiles(list) {
    if (!list.length || task) return;
    invalidate();
    const controller=new AbortController();
    task=controller;
    $('Setup').disabled=true;
    try {
      const items=await collect(list);
      controller.signal.throwIfAborted();
      const preferred=items.find(f=>!f.midi && guessInstrument(f.name))?.name ||
        items.find(f=>!f.midi)?.name || selected()?.name;
      files=files.filter(old=>!items.some(f=>f.name===old.name)).concat(items);
      populate(preferred);
    } catch (err) { if (!controller.signal.aborted) message(err.message,true); }
    finally {task=null; $('Setup').disabled=false;}
  }
  $('Pick').onclick=()=>$('Files').click();
  $('Files').onchange=e=>{importFiles([...e.target.files]);e.target.value='';};
  dialog.ondragover=e=>{e.preventDefault();$('Drop').classList.add('over');};
  dialog.ondragleave=()=>$('Drop').classList.remove('over');
  dialog.ondrop=e=>{e.preventDefault();dialog.ondragleave();importFiles([...e.dataTransfer.files]);};

  function showTake() {
    const {stats,original,buf,item}=take;
    const info=['음표 '+stats.notes+'개','시점 조정 '+stats.moved+'개','렌더링 '+stats.passes+'회'];
    if (stats.shift) info.push('정렬 '+stats.shift+' ms');
    if (stats.pedals) info.push('페달 '+stats.pedals+'회');
    if (stats.bends) info.push('벤드 '+stats.bends+'개');
    if (stats.merged) info.push('중복 '+stats.merged+'개 통합');
    if (stats.quiet) info.push('잔음 '+stats.quiet+'개 제외');
    if (stats.skipped) info.push('구간 밖 또는 중복 '+stats.skipped+'개 제외');
    if (stats.pitches) info.push('음정 조정 '+stats.pitches+'개');
    message(info.join(' · '));
    $('Review').hidden=!stats.review.length;
    $('Review').open=false;
    $('Review').querySelector('summary').textContent='확인할 음 '+stats.review.length+'개 · 누르면 해당 구간 재생';
    for (const mark of stats.review.slice(0,200)) {
      const b=document.createElement('button');
      b.textContent=stamp(mark.t)+' · MIDI '+mark.note+' · '+mark.reason;
      b.onclick=()=>seek(mark.t-.4,true);
      $('Marks').append(b);
    }
    if (stats.review.length>200) $('Marks').append('처음 200개만 표시합니다.');
    $('Result').hidden=false; $('MuteBox').hidden=!item.track; $('Mute').checked=true;
    $('Add').disabled=false; $('Add').textContent='트랙에 추가';
    $('Seek').max=buf.duration;
    compare(1); position(); draw(buf,original);
    $('Result').scrollIntoView({block:'nearest'});
  }
  $('Run').onclick=async()=>{
    if (task) return;
    const item=selected(),midi=midis[$('Midi').value];
    if (!item || !midi) return;
    if (!$('Offset').checkValidity()) { $('Fine').open=true; $('Offset').reportValidity(); return; }
    invalidate();
    const opts={ kind,strength:+$('Strength').value,tone:+$('Tone').value,
      mono:$('Mono').checked,offset:+$('Offset').value,suppress:$('Suppress').checked,correct:kind==='upright' && $('Correct').checked };
    task=new AbortController();
    const {signal}=task;
    $('Setup').disabled=true; $('Close').textContent='취소';
    try {
      message('스템과 MIDI 읽는 중');
      await cleared; await E.init();
      const bytes=midi.bytes?midi.bytes():new Uint8Array(await (await midi.get()).arrayBuffer());
      signal.throwIfAborted();
      const original=await readStem(E.ctx,item,signal);
      signal.throwIfAborted();
      const guide=guideFrom(original);
      const result=await renderReplay(E.ctx,{bytes,options:opts,guide,frames:original.length},signal,message);
      signal.throwIfAborted();
      take={...result,item,original,name:stemTitle(item.name)+' · '+instruments[kind]};
      showTake();
    } catch (err) {message(signal.aborted?'재연주를 취소했습니다.':err.message,true);}
    finally {task=null; $('Setup').disabled=false; $('Close').innerHTML='<i class="ic ic-x"></i>';}
  };
  const filename=()=>take.name.replace(/[\\/:*?"<>|]/g,'_');
  $('SaveMidi').onclick=()=>download(new Blob([take.bytes],{type:'audio/midi'}),filename()+'.mid');
  $('SaveWav').onclick=async()=>{
    const {buf}=take;
    const w=new WavWriter(buf.length,32,{title:take.name});
    w.push(buf.getChannelData(0),buf.getChannelData(buf.numberOfChannels-1));
    const name=filename()+'.wav';
    download(await w.finish(),name);
  };
  $('Add').onclick=async()=>{
    if (!take || task) return;
    pause();
    const {name,buf,bytes,options,item}=take;
    const mute=item.track && $('Mute').checked;
    task=new AbortController();
    $('Setup').disabled=$('Close').disabled=$('Add').disabled=true;
    let src,t;
    try {
      src=await E.addBuffer(name,buf,{float:true,midi:{kind:'replay',kit:options,bytes}});
      pushUndo();
      t=E.makeTrack(name,{cat:kind==='upright'?'bass':'keys',color:kind==='upright'?'#dfa348':'#7bbdc1'});
      t.home=src.sid;
      const layout=item.track?.clips;
      t.clips=layout?.length && layout.every(c=>c.sid===item.track.home)
        ? layout.map(c=>({...c,id:newClipId(),sid:src.sid}))
        : [{id:newClipId(),sid:src.sid,start:0,src:0,len:src.frames,fi:0,fo:0}];
      if (mute) { item.track.muted=true; t.solo=item.track.solo; item.track.solo=false; }
      E.mode='apply'; E.updateSegs(t); E.applyAll(); added(t);
      $('Add').textContent='추가 완료';
      flash(name+' 추가 완료');
      message(name+' 트랙을 추가했습니다.'+(mute?' 원본은 음소거했습니다.':'')+' 다른 스템을 선택하거나 창을 닫고 믹싱하세요.');
    } catch (err) {
      if (src && !t) await E.removeSource(src);
      $('Add').disabled=false; message(err.message,true);
    } finally {task=null; $('Setup').disabled=$('Close').disabled=false;}
  };
  function reset() { invalidate(); files=[]; stems=[]; midis=[]; }
  document.getElementById('openReplay').onclick=()=>{
    if (isBusy() || task) { flash('진행 중인 작업이 끝나면 재연주를 열어 주세요.'); return; }
    E.stop(); updatePlayBtn();
    populate(selected()?.name);
    dialog.showModal();
  };
  function close() {
    if ($('Close').disabled) return;
    if (task) { task.abort(); return; }
    dialog.close();
  }
  $('Close').onclick=close;
  dialog.oncancel=e=>{e.preventDefault();close();};
  dialog.onclose=()=>{ invalidate(); stems=[]; midis=[]; };
  return { reset };
}
