// 녹음한 보컬을 보컬 트랙(가이드)에 맞춰 새 트랙으로 넣고, 설정을 바꾸면 녹음에서 다시 만든다.
// 녹음은 기기(voice-takes)에 두고 프로젝트에는 분석 결과와 설정만 저장한다. 설정은 트랙의 mix.tune에 있어 되돌리기를 따른다.
import { saveTake, cachedTake } from './voice-cache.js';
import { trackSource, wholeView, useSound, pick, setStatus } from './voice.js';
import { withRoom } from './checkpoint.js';
import { WavWriter, download } from './filewrite.js';
import { readWindow } from './pcm.js';
import { newClipId } from './engine.js';

// 튜닝한 트랙이면 그 음원
export const tunedSource = (E, t) => { const s = E.sources.get(t.home); return s?.tune ? s : null; };
const options = ({ on, pitch, time, dyn, edit }) => (on ? { pitch: pitch / 100, time: time / 100, dyn: dyn / 100, edit: { ...edit } } : { pitch: 0, time: 0, dyn: 0, edit: {} });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// 워커 하나에 차례로 맡기고, 1분 동안 쓰지 않으면 메모리를 비운다
let worker = null, idle = 0, line = Promise.resolve();
function run(job, say) {
  const done = line.then(() => new Promise((ok, fail) => {
    clearTimeout(idle);
    worker ||= new Worker(new URL('./tune-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => (data.msg ? say(data.msg) : data.error ? fail(Error(data.error)) : ok(data));
    worker.onerror = (e) => { worker.terminate(); worker = null; fail(Error(e.message || '튜닝 작업이 중단되었습니다.')); };
    worker.postMessage(job);
  })).finally(() => { idle = setTimeout(() => { worker?.terminate(); worker = null; }, 60000); });
  line = done.catch(() => {});
  return done;
}

// 한 사람 목소리라 좌우를 합쳐 모노로 다룬다
async function readRecording(E, file) {
  let buf;
  try { buf = await E.ctx.decodeAudioData(await file.arrayBuffer()); }
  catch { throw Error('소리로 열 수 없는 파일입니다. MP3, WAV, M4A 녹음 파일을 고르세요.'); }
  const x = buf.getChannelData(0), r = buf.getChannelData(buf.numberOfChannels - 1);
  if (buf.numberOfChannels > 1) for (let i = 0; i < x.length; i++) x[i] = (x[i] + r[i]) / 2;
  const key = await withRoom(() => saveTake({ file: new Blob([x]), peaks: new Float32Array(Math.ceil(x.length / 1024)) }));
  return { key, name: file.name.normalize('NFC'), frames: x.length };
}
const recordingFile = async (E, T) => (await cachedTake(E, T.key, { frames: T.frames, ch: 1 }))?.file;
const mono = (x) => ({ numberOfChannels: 1, length: x.length, getChannelData: () => x });

// 트랙 t를 가이드로 녹음 파일을 맞춰 새 트랙으로 넣는다. t는 음소거한다
// before: 새 트랙을 넣기 직전에 부른다 (되돌리기 한 단계)
export async function addRecording(E, t, file, say, before) {
  const guide = trackSource(E, t);
  say('녹음 읽는 중');
  const T = await readRecording(E, file), tune = { on: true, pitch: 90, time: 90, dyn: 70, edit: {} };
  T.o = options(tune);
  const { A, out } = await run({ rec: { key: T.key, file: await recordingFile(E, T) }, guide: wholeView(guide), frames: guide.frames, o: T.o }, say);
  if (!E.tracks.includes(t)) throw Error('맞추는 동안 프로젝트가 바뀌었습니다.');
  const name = `${t.name} · ${T.name.replace(/\.[^.]+$/, '')}`, src = await E.addBuffer(name, mono(out), { float: true, tune: { ...T, A } });
  before();
  const nt = E.makeTrack(name, { cat: t.cat, color: t.color });
  nt.home = src.sid;
  nt.clips = t.clips.map((c) => ({ ...c, id: newClipId(), sid: c.sid === t.home ? src.sid : c.sid }));
  nt.volumeDb = t.volumeDb;
  nt.mix = { ...structuredClone(t.mix), tune };
  delete nt.mix.voiceDry; delete nt.mix.version;
  nt.solo = t.solo; t.solo = false; t.muted = true;
  E.updateSegs(nt);
  E.applyAll();
  return nt;
}

// 만든 소리를 입힌다. 바로 전 소리는 남겨 두어 켬·끔을 오가거나 되돌릴 때 기다리지 않게 한다
function wear(E, src, o, sound) {
  const old = src.missing ? null : { o: src.tune.o, sound: pick(src) }, gone = src.before?.sound;
  src.before = old; src.tune.o = o; src.missing = false;
  useSound(E, src, sound);
  if (gone && gone !== sound) E.root.removeEntry(gone.fileId + '.pcm').catch(() => {});
}

const working = new Map();         // 음원 → 지금 만드는 일
// 방금 바꾼 설정으로 만드는 중이면 끝날 때까지 기다린다 (파일을 만들기 전에)
export const tunesDone = () => Promise.all(working.values());
// 음원을 wanted()가 돌려주는 설정으로 다시 만든다. 만드는 사이 설정이 또 바뀌면 이어서 만든다
function remake(E, src, wanted, paint) {
  if (!working.has(src)) working.set(src, make(E, src, wanted, paint).finally(() => working.delete(src)));
  return working.get(src);
}
async function make(E, src, wanted, paint) {
  const T = src.tune, alive = () => E.sources.get(src.sid) === src;
  const say = (state, msg) => { setStatus(src, state, msg); paint(); };
  try {
    for (let o = wanted(); alive() && (src.missing || !same(o, T.o)); o = wanted()) {
      if (src.before && same(src.before.o, o)) wear(E, src, o, src.before.sound);
      else {
        say('run', '튜닝한 보컬 만드는 중');
        const file = await recordingFile(E, T);
        if (!file) { say('lost', `이 기기에 녹음이 없습니다. ${T.name} 파일을 다시 고르면 저장한 설정대로 만듭니다.`); return; }
        const { out } = await run({ rec: { key: T.key, file }, frames: src.frames, A: T.A, o }, () => {});
        if (!alive()) return;
        const fresh = await E.addBuffer(src.name, mono(out), { float: true });
        E.sources.delete(fresh.sid);
        wear(E, src, o, pick(fresh));
      }
      say('done', '');
    }
  } catch (err) { say('err', '튜닝하지 못했습니다: ' + err.message); }
}
// 트랙 설정대로 소리를 맞춘다 (슬라이더·음표를 고쳤거나 되돌렸을 때)
export function retune(E, t, paint) {
  const src = tunedSource(E, t);
  return src && t.mix.tune && remake(E, src, () => options(t.mix.tune), paint);
}
// 프로젝트를 열었을 때: 기기에 둔 녹음으로 저장한 설정대로 다시 만든다
export async function restoreTunes(E, paint) {
  for (const src of [...E.sources.values()]) if (src.tune && src.missing) await remake(E, src, () => src.tune.o, paint);
  for (const t of [...E.tracks]) await retune(E, t, paint);
}
// 기기에 녹음이 없을 때 파일을 다시 골라 잇는다
export async function relinkRecording(E, src, file, paint) {
  try {
    setStatus(src, 'run', '녹음 읽는 중'); paint();
    const T = await readRecording(E, file);
    // 같은 파일도 브라우저에 따라 앞뒤가 조금 다르게 풀린다
    if (Math.abs(T.frames - src.tune.frames) > (T.name === src.tune.name ? 4410 : 1)) throw Error(`다른 녹음입니다. ${src.tune.name} 파일을 고르세요.`);
    Object.assign(src.tune, { key: T.key, frames: T.frames });
  } catch (err) { setStatus(src, 'lost', err.message); paint(); return; }
  await remake(E, src, () => src.tune.o, paint);
}

export async function saveTunedWav(E, src) {
  await tunesDone();
  const w = new WavWriter(src.frames, 24, { title: src.name }), v = wholeView(src);
  for (let a = 0; a < src.frames; a += 131072) w.push(...await readWindow(v, a, Math.min(src.frames, a + 131072)));
  download(await w.finish(), src.name.replace(/[\\/:*?"<>|]/g, '_') + '.wav');
}
