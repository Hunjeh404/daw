// 보컬 튜닝 계산. 녹음과 주기 표시는 쥐고 있다가 설정만 바꿔 다시 만들 때 쓴다.
import { analyze, marks, plan, weave } from './tune-core.js';
import { readWindow } from './pcm.js';

const WIN = 441000;
async function mono(view, frames) {
  const x = new Float32Array(frames);
  for (let a = 0; a < frames; a += WIN) {
    const [L, R] = await readWindow(view, a, Math.min(frames, a + WIN));
    for (let i = 0; i < L.length; i++) x[a + i] = (L[i] + R[i]) / 2;
  }
  return x;
}

let held = null;   // { key, x, runs }
// A가 없으면 분석부터 한다. 결과 길이는 가이드와 같다
onmessage = async ({ data: { rec, guide, frames, A, o } }) => {
  try {
    if (held?.key !== rec.key) held = { key: rec.key, x: new Float32Array(await rec.file.arrayBuffer()) };
    A ||= analyze(held.x, await mono(guide, frames), (msg) => postMessage({ msg }));
    postMessage({ msg: '튜닝한 보컬 만드는 중' });
    held.runs ||= marks(held.x, A.p);
    const out = weave(held.x, held.runs, plan(A, o), frames);
    postMessage({ A, out }, [out.buffer]);
  } catch (err) { postMessage({ error: err.message }); }
};
