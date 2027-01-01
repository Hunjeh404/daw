import { measureGuideSum } from './guide-metrics.js';
import { SR } from './engine.js';
// 같은 설정을 실시간 재생과 파일 출력에 사용한다.
import { slider, segmented, toggle, section } from './ui.js';
import { server, statusOf, trackSource, canDereverb, dereverb, setDry, retryVoice, leadPart, backingParts } from './voice.js';
import { addRecording, retune, relinkRecording, saveTunedWav, tunedSource } from './tune.js';
import { noteEditor } from './tune-ui.js';

export function initMix({ engine: E, pushUndo, onChange, undo, redo, rescanFixed, played, voice }) {
  const top = document.getElementById('mixTop'), body = document.getElementById('mixBody');
  let selected = null;

  function changed() {
    E.setMode('apply');
    onChange();
  }

  function historyButton(id, label, action) {
    const button = document.createElement('button');
    button.className = id + '-btn';
    button.setAttribute('aria-label', label);
    button.innerHTML = document.getElementById(id).innerHTML;
    button.disabled = document.getElementById(id).disabled;
    button.onclick = action;
    return button;
  }

  function listenButton(t, key, label) {
    const button = document.createElement('button');
    button.textContent = label;
    button.classList.toggle('on', t[key]);
    button.setAttribute('aria-pressed', String(t[key]));
    button.onclick = () => {
      pushUndo(); t[key] = !t[key];
      changed(); render();
    };
    return button;
  }

  function render() {
    top.replaceChildren(historyButton('undo', '되돌리기', undo), historyButton('redo', '다시 하기', redo));
    body.replaceChildren();
    if (E.loading || E.guidedPending || !E.tracks.length) {
      body.textContent = E.loading ? '음원을 준비하고 있습니다.' : E.guidedPending
        ? '편집 탭에서 원곡과 스템을 다시 연결하세요.' : '먼저 원곡과 스템 또는 트랙 음원을 불러오세요.';
      return;
    }
    if (editor && !(E.tracks.includes(editor.t) && tunedSource(E, editor.t))) editor = null;
    if (editor) {
      const back = el('button', null, '믹싱으로');
      back.onclick = () => { editor = null; render(); };
      top.prepend(back, el('div', 'sp'), listenButton(editor.t, 'solo', '솔로'));
      body.append(editor.box);
      editor.refresh();
      return;
    }
    const tracks = E.tracks.filter(t => !t.mix.ref);
    if (!tracks.length) { body.textContent = '믹싱할 트랙을 추가하세요.'; return; }
    if (!tracks.includes(selected)) selected = tracks[0];
    const t = selected;

    const space = document.createElement('div');
    space.className = 'spread';
    const label = document.createElement('span');
    label.textContent = '전체 공간감';
    const level = E.mm.wider === 2 ? 'wide' : E.mm.wider ? 'some' : 'orig';
    space.append(label, segmented([['orig','원곡 그대로'], ['some','조금 넓게'], ['wide','넓게']], level, v => {
      if (v === level) return;
      pushUndo(); E.mm.wider = v === 'wide' ? 2 : v === 'some'; changed(); render();
    }));
    const chips = document.createElement('div');
    chips.className = 'chips';
    for (const track of tracks) {
      const button = document.createElement('button');
      button.className = 'chip' + (track === t ? ' on' : '');
      button.setAttribute('aria-pressed', String(track === t));
      const dot = document.createElement('span');
      dot.className = 'dot'; dot.style.background = track.color;
      button.append(dot, track.name);
      button.onclick = () => { selected=track;E.monitor=null;E.applyAll();render(); };
      chips.append(button);
    }
    const card = document.createElement('div');
    card.className = 'xcard';
    const head = document.createElement('div');
    head.className = 'row';
    const name = document.createElement('b');
    name.className = 'grow'; name.textContent = t.name;
    head.append(name, listenButton(t, 'muted', '음소거'), listenButton(t, 'solo', '솔로'));
    card.append(head, slider({
      label:'볼륨', min:-24, max:12, step:.1, unit:'dB', get:() => t.volumeDb,
      show:v => v.toFixed(1), set:v => { t.volumeDb = v; changed(); },
    }), slider({
      label:'리버브', min:0, max:100, step:1, unit:'%', get:() => Math.round(t.mix.send * 100),
      show:String, set:v => { t.mix.send = v / 100; if (v) E.mm.verb.on = true; changed(); },
    }));
    // 거리감: 마이크에 붙은 소리를 뒤로 물린다 (로우컷·250Hz 줄이기·치찰음 누르기·리버브 프리딜레이)
    const dist = document.createElement('div');
    dist.className = 'row';
    const distLabel = document.createElement('label');
    distLabel.textContent = '거리감';
    const dv = String(t.mix.dist || 0);
    dist.append(distLabel, segmented([['0','끔'], ['1','조금'], ['2','멀리']], dv, v => {
      if (v === dv) return;
      pushUndo(); t.mix.dist = +v; if (+v) E.mm.verb.on = true; changed(); render();
    }));
    card.append(dist);
    // 모노로 합치기: 리드 보컬만. 좌우 한쪽에만 있는 잡음·번짐을 반으로 줄인다
    if (['vocal','backing'].includes(t.cat) && !t.mix.ref && !tunedSource(E, t)) {
      const mono = document.createElement('div');
      mono.className = 'row';
      const monoLabel = document.createElement('label');
      monoLabel.textContent = '모노';
      const mv = t.mix.mono ? 'on' : 'off';
      mono.append(monoLabel, segmented([['on','켬'], ['off','끔']], mv, v => {
        if (v === mv) return;
        pushUndo(); t.mix.mono = v === 'on'; changed(); render();
      }));
      card.append(mono);
    }
    if(E.guided && !E.singleWav) guideRows(t,card);
    if(E.mm.fixed?.tones?.length || t.mix.fixed) {
      const chosen=E.mm.fixed?.tones.filter(x=>x.on) || [],actions=el('div','xbtns'),cfg=t.mix.fixed;
      card.append(el('b','xh','이 트랙의 고정음 보정'));
      for(const [label,range] of [['트랙 전체에 적용',false],['반복 구간에만 적용',true]]) {
        const b=el('button',null,label);b.disabled=!chosen.length || (range && !E.loop.on);
        b.onclick=()=>{pushUndo();t.mix.fixed={on:true,tones:structuredClone(chosen),start:range ? E.loop.start : 0,end:range ? E.loop.end : E.duration};
          E.mm.fixed.on=false;changed();render();};actions.append(b);
      }
      if(cfg) {
        const b=el('button',null,cfg.on ? '트랙 보정 끄기' : '트랙 보정 켜기');
        b.onclick=()=>{pushUndo();cfg.on=!cfg.on;changed();render();};actions.append(b);
        card.append(el('div','note',(cfg.start/44100).toFixed(1)+' ~ '+(cfg.end/44100).toFixed(1)+'초 · '+cfg.tones.length+'개 주파수'));
      }
      card.append(actions);
    }
    voiceRows(t, card);
    recordRows(t, card);
    const active = chips.querySelector('.on');
    body.append(space, fixedCard(), chips, card, serverCard());
    chips.scrollLeft = active.offsetLeft - chips.offsetLeft - (chips.clientWidth - active.offsetWidth) / 2;
  }
  function guideRows(t,card) {
    const part=E.guided.parts.find(p=>p.sid===t.home),parent=E.sources.get(t.home);
    if(!part || !parent?.variants) return;
    const modes=[['guide','Suno 원본'],['auto','자동 보정'],['wav','원곡 재분리'],['repair','부분 보정'],['midi','MIDI 보조'],['leap','Leap Xe']].filter(([id])=>id==='guide' || parent.variants[id]);
    card.append(el('b','xh','스템 버전'),segmented(modes,t.mix.version || 'guide',v=>{
      pushUndo();const was=t.mix.version;t.mix.version=v;E.updateSegs(t);
      // Leap Xe에는 코러스도 들어 있어 고르는 동안 코러스 트랙을 끈다. 직접 꺼 둔 트랙은 그대로 둔다
      if((v==='leap')!==(was==='leap')) for(const b of backingParts(E).map(p=>E.tracks.find(x=>x.id===p.trackId)).filter(Boolean)) {
        if(v==='leap' && !b.muted){b.muted=true;b.mix.leapMuted=true;}
        else if(v!=='leap' && b.mix.leapMuted){b.muted=false;delete b.mix.leapMuted;}
      }
      changed();render();
    }));
    const leap=part===leadPart(E) && !parent.variants.leap && statusOf(E.guided);
    if(leap) {
      const row=el('div','row'),line=statusLine(E.guided,'Leap Xe · ');line.classList.add('grow');row.append(line);
      if(leap.state==='err' && server.url) {const b=el('button',null,'다시 시도');b.onclick=runVoice;row.append(b);}
      card.append(row);
    }
    const auto=E.sources.get(parent.variants.auto),src=trackSource(E,t);
    if (part.midiStatus) {
      const usage=part.notes?.length && auto?.hintFrames!=null
        ? ' · 배분이 달라진 시간 '+(auto.hintFrames/SR).toFixed(1)+'초' : '';
      card.append(el('div','note','MIDI · '+part.midiStatus+usage));
    }
    if(E.guided.reviewMessage) card.append(el('div','note',E.guided.reviewMessage));
    if(auto?.correlation!=null) card.append(el('div','note','정렬 '+auto.lag+'샘플 · 최저 상관 '+auto.correlation.toFixed(2)));
    const listening=E.monitor?.track===t.id ? E.monitor.type : 'mix';
    card.append(segmented([['mix','믹스'],['source','원본 솔로'],['selected','선택본 솔로'],['difference','차분']],listening,type=>{
      E.mode='apply';E.fixedListen=null;E.monitor=type==='mix' ? null : {track:t.id,type,gain:src?.compareGain || 1};
      E.applyAll();render();
    }));
    const check=el('button',null,'선택한 스템 합과 원곡 비교'),result=el('div','note');
    check.onclick=async()=>{check.disabled=true;
      try {const db=await measureGuideSum(E);result.textContent=db==null ? '기준 구간이 무음입니다.' : '원곡 대비 스템 합 차이 '+(db===-Infinity?'−∞':db.toFixed(1))+' dB RMS';}
      catch(e){result.textContent=e.message;}finally{check.disabled=false;}
    };
    card.append(check,result);
    if(!auto?.regions) return;
    card.append(el('div','note',auto.regions.length ? '보정 구간 '+auto.regions.length+'곳 · 솔로 비교는 전체 RMS 기준으로 음량을 맞춥니다.' : '표시 기준을 넘는 변경 구간이 없습니다.'));
    for(const [a,b] of auto.regions) {
      const row=el('div','row'),play=el('button',null,(a/44100).toFixed(1)+' ~ '+(b/44100).toFixed(1)+'초 듣기');
      play.onclick=async()=>{
        const c=t.clips.find(c=>c.sid===t.home && c.src<b && a<c.src+c.len);
        if(!c) return;
        const start=c.start+Math.max(0,a-c.src),end=c.start+Math.min(c.len,b-c.src);
        await E.setLoop(true,start,end);await E.seek(start);if(!E.playing) await E.play();
        played();
      };
      row.append(play);
      if(t.mix.version==='auto') {
        const keep=t.mix.keepRegions || [],kept=keep.some(r=>r[0]===a && r[1]===b);
        const button=el('button',null,kept?'자동 보정 복원':'이 구간 원본 유지');
        button.onclick=()=>{pushUndo();t.mix.keepRegions=kept ? keep.filter(r=>r[0]!==a || r[1]!==b) : [...keep,[a,b]];
          E.updateSegs(t);changed();render();};row.append(button);
      }
      card.append(row);
    }
  }

  // 고정음 제거: 곡 전체에서 늘 같은 높이로 울리는 고정음을 깎는다. 깎인 소리만 따로 듣고, 음마다 남길 수도 있다
  let listOpen = false;
  function fixedCard() {
    const F = E.mm.fixed;
    const card = document.createElement('div');
    card.className = 'xcard fixed';
    const head = document.createElement('div');
    head.className = 'row';
    const title = document.createElement('b');
    title.className = 'grow'; title.textContent = '믹스 전체 고정음 제거';
    head.append(title);
    card.append(head);
    const note = (text) => { const n = document.createElement('div'); n.className = 'note'; n.textContent = text; card.append(n); };
    const listen = (key, label) => {
      const b = document.createElement('button');
      const on = E.fixedListen === key;
      b.textContent = on ? '듣기 끄기' : label;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', String(on));
      b.onclick = () => {
        E.mode = 'apply'; E.monitor = null;
        E.fixedListen = on ? null : key;
        E.applyAll(); onChange(); render();
      };
      return b;
    };
    if (!F || F.busy) { note('고정음을 찾는 중입니다…'); return card; }
    const rescan = document.createElement('button');
    rescan.textContent = '다시 찾기';
    rescan.onclick = () => { E.mm.fixed = null; E.fixedListen = null; E.applyAll(); rescanFixed(); };
    if (!F.tones.length) {
      note('늘 같은 높이로 울리는 고정음을 찾지 못했습니다.');
      const row = document.createElement('div'); row.className = 'xbtns'; row.append(rescan); card.append(row);
      return card;
    }
    head.append(toggle(F.on, (v) => { F.on = v; changed(); render(); }, '고정음 제거 켜기'));
    const removing = F.on ? F.tones.filter((t) => t.on).length : 0;
    note(`고정음 ${F.tones.length}개를 찾아 ${removing}개를 깎고 있습니다. 끈 음은 깎지 않고 그대로 남깁니다.`);
    const btns = document.createElement('div');
    btns.className = 'xbtns';
    const more = document.createElement('button');
    more.textContent = listOpen ? '음 목록 접기' : `음별로 고르기 (${F.tones.length})`;
    more.onclick = () => { listOpen = !listOpen; render(); };
    btns.append(listen('all', '제거된 음만 듣기'), more, rescan);
    card.append(btns);
    if (listOpen) F.tones.forEach((t, i) => {
      const row = document.createElement('div');
      row.className = 'row tone';
      const label = document.createElement('span');
      label.className = 'grow';
      label.textContent = `${Math.round(t.f).toLocaleString()} Hz · ${t.db.toFixed(1)} dB 솟음`;
      const sw = toggle(t.on, (v) => { t.on = v; changed(); render(); }, `${Math.round(t.f)} Hz 제거`);
      sw.title='트랙에도 적용할 주파수 선택';
      row.append(label, listen(i, '듣기'), sw);
      card.append(row);
    });
    if (E.fixedListen != null) note('재생하면 깎여 나가는 소리만 4배(+12dB)로 키워서 들려줍니다. 음마다 "듣기"를 누르면 그 음 하나만, 꺼 둔 음도 들어볼 수 있습니다.');
    return card;
  }

  // ---------- 목소리 서버: 잔향 제거 상태 ----------
  const shown = new Map();           // 상태 글자 요소 → { src, state }
  const vocalish = (t) => (t.cat === 'vocal' || t.cat === 'backing') && !t.mix.ref;
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  const runVoice = () => retryVoice(E, voicePaint);

  function statusLine(src, prefix) {
    const n = el('div', 'note');
    const s = statusOf(src);
    n.textContent = (prefix || '') + (s ? s.msg : '');
    shown.set(n, { src, state: s?.state, prefix });
    return n;
  }

  function voiceRows(t, card) {
    const src = trackSource(E, t);
    if (canDereverb(E, t)) {
      const row = el('div', 'row');
      row.append(el('label', null, '잔향 제거'));
      const s = statusOf(src);
      if (src?.sounds) {
        row.append(segmented([['on', '켬'], ['off', '끔']], src.dryOn ? 'on' : 'off', (v) => { setDry(E,src,v==='on');if(t.mix.voiceDry) t.mix.voiceDry.on=src.dryOn;changed(); render(); }));
        card.append(row, statusLine(src));
      } else {
        const st = statusLine(src);
        st.classList.add('grow');
        if (!src || src.missing) st.textContent = '음원을 연결하면 자동으로 확인합니다.';
        else if (!s) st.textContent = '확인 대기 중';
        row.append(st);
        if (s && (s.state === 'err' || s.state === 'off') && server.url) {
          const b = el('button', null, '다시 시도');
          b.onclick = runVoice;
          row.append(b);
        }
        card.append(row);
      }
      if(src && !src.missing && (server.url || src.sounds)) {
        const actions=el('div','xbtns');
        const choices=server.url ? [['선택 구간 보정',true,false],['보컬 전체 보정',false,false]] : [];
        if (src.sounds) choices.push(['선택 구간 원음 복원',true,true]);
        for(const [label,region,restore] of choices) {
          const b=el('button',null,label);b.disabled=s?.state==='run';b.onclick=()=>dereverb(E,t,region,voicePaint,restore);actions.append(b);
        }
        card.append(actions,el('div','note','반복 범위 또는 재생 위치부터 최대 10초를 선택 구간으로 사용합니다.'));
      }
    }
  }

  // ---------- 녹음한 보컬: 이 트랙에 맞춰 넣기, 튜닝 설정 ----------
  const adding = new Map();          // 트랙 id → { msg, err }
  let editor = null;                 // 음표를 고치는 화면 { t, box, refresh }
  let tuneLine = null, tuneTimer = 0;
  const pickRecording = (done) => {
    const input = document.getElementById('recFile');
    input.value = '';
    input.onchange = () => { if (input.files[0]) done(input.files[0]); };
    input.click();
  };
  // 이어서 움직이는 동안은 기다렸다가 멈추면 한 번 만든다
  const remake = (t) => { clearTimeout(tuneTimer); tuneTimer = setTimeout(() => retune(E, t, voicePaint), 300); };

  function recordRows(t, card) {
    const src = trackSource(E, t);
    if (!vocalish(t) || !src) return;
    const box = el('div', 'vbox');
    card.append(box);
    if (src.tune) { tuneRows(t, src, box); return; }
    const now = adding.get(t.id), go = el('button', 'xgo', now && !now.err ? '맞추는 중' : '녹음 파일 고르기');
    box.append(el('b', 'xh', '녹음한 보컬로 바꾸기'), go,
      el('div', 'note' + (now?.err ? ' err' : ''), now?.msg || '이 트랙에 음·박자·강약을 맞춰 새 트랙으로 넣습니다. 이 트랙은 음소거합니다.'));
    go.disabled = src.missing || (now && !now.err);
    go.onclick = () => pickRecording(async (file) => {
      const say = (msg, err) => { adding.set(t.id, { msg, err }); voicePaint(true); };
      try {
        const nt = await addRecording(E, t, file, say, pushUndo);
        adding.delete(t.id);
        selected = nt;
        voice.addTrack(nt);
        changed(); render();
      } catch (err) { say('넣지 못했습니다: ' + err.message, true); }
    });
  }

  function tuneRows(t, src, box) {
    const T = t.mix.tune, set = (key) => (v) => { T[key] = v; remake(t); };
    const sw = el('div', 'row');
    sw.append(el('b', 'grow', '보컬 튜닝'), toggle(T.on, (v) => { T.on = v; retune(E, t, voicePaint); render(); }, '보컬 튜닝 켜기'));
    box.append(sw);
    if (T.on) for (const [key, label] of [['pitch', '음정'], ['time', '박자'], ['dyn', '강약']])
      box.append(slider({ label, min: 0, max: 100, step: 5, unit: '%', get: () => T[key], show: String, set: set(key) }));
    const btns = el('div', 'xbtns'), edit = el('button', null, '음표 고치기'), wav = el('button', null, 'WAV 저장'), again = el('button', null, '녹음 파일 다시 고르기');
    edit.onclick = () => { editor = noteEditor({ E, t, src, pushUndo, remake: () => remake(t) }); render(); };
    wav.onclick = () => saveTunedWav(E, src);
    again.onclick = () => pickRecording((file) => relinkRecording(E, src, file, voicePaint));
    edit.disabled = !T.on;
    btns.append(edit, wav, again);
    const line = el('div', 'note');
    box.append(btns, line);
    if (src.tune.A.like < -0.35) box.append(el('div', 'note err', '이 트랙과 많이 다르게 들립니다. 같은 노래를 부른 녹음인지 확인하세요.'));
    tuneLine = () => {
      const s = statusOf(src);
      line.textContent = s?.msg || '';
      again.style.display = s?.state === 'lost' ? '' : 'none'; wav.disabled = src.missing;
    };
    tuneLine();
  }

  // 상태 글자만 바꾸고, 상태 자체가 바뀌었으면 (입력 중이 아닐 때) 다시 그린다
  function voicePaint(again) {
    voice.redraw();
    tuneLine?.(); editor?.refresh();
    let redraw = again === true;
    for (const [n, v] of shown) {
      if (!n.isConnected) { shown.delete(n); continue; }
      const s = statusOf(v.src);
      if (s?.state !== v.state) redraw = true;
      else if (s) n.textContent = (v.prefix || '') + s.msg;
    }
    const typing = body.contains(document.activeElement) && /INPUT|SELECT/.test(document.activeElement.tagName);
    if (redraw && !typing && document.getElementById('tab-mix').classList.contains('show')) render();
  }

  function serverCard() {
    return section('voiceServer', '목소리 서버', null, (outer) => {
      const b = el('div', 'vlist');
      outer.append(b);
      const field = (label, value, type, ph) => {
        const f = el('label', 'xfield');
        const i = document.createElement('input');
        i.type = type; i.value = value; i.placeholder = ph; i.autocomplete = 'off';
        f.append(el('span', null, label), i);
        b.append(f);
        return i;
      };
      b.append(el('div', 'note', '보컬 잔향 제거와 Leap Xe 보컬 분리를 하는 vocal-studio 서버입니다. 배포 때 나온 주소와 PIN을 넣으세요.'));
      const url = field('주소', server.url, 'url', 'https://…modal.run');
      const pin = field('PIN', server.pin, 'password', '배포 때 정한 숫자');
      const btns = el('div', 'xbtns');
      const save = el('button', null, '저장');
      save.onclick = () => { server.url = url.value; server.pin = pin.value; runVoice(); render(); };
      btns.append(save);
      b.append(btns);
    });
  }

  return { render, select: t => { selected = t; if (editor && editor.t !== t) editor = null; }, voicePaint };
}
