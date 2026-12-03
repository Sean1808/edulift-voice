// 음성 인식 작업자 — Whisper(transformers.js)를 기기 안에서 실행
import { pipeline, env } from './vendor/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = typeof caches !== 'undefined';                      // 모델은 처음 한 번만 내려받음
env.backends.onnx.wasm.wasmPaths = new URL('./vendor/', self.location.href).href;
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

const SR = 16000;
const WIN = 28 * SR;        // 한 번에 처리할 길이
const SEARCH = 6 * SR;      // 구간 끝 근처에서 조용한 지점 찾기

function rms(a, from, to) { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, to - from)); }

// 말이 끊기는(조용한) 지점에서 자르기
function quietCut(a, start, end) {
  const frame = Math.round(0.03 * SR);
  let best = end, bestE = Infinity;
  for (let p = Math.max(start + SR * 5, end - SEARCH); p + frame <= end; p += frame >> 1) {
    const e = rms(a, p, p + frame);
    if (e < bestE) { bestE = e; best = p + (frame >> 1); }
  }
  return best;
}

// 단어들을 문장 단위로 묶기: 문장부호 · 0.7초 이상 쉼 · 너무 긴 문장
function groupWords(words) {
  const out = []; let cur = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ start: cur[0].a, end: cur[cur.length - 1].b, text: cur.map((w) => w.text).join('').replace(/\s+/g, ' ').trim() });
    cur = [];
  };
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && w.a - prev.b > 0.7) flush();
    cur.push(w);
    const t = w.text.trim(), dur = w.b - cur[0].a, len = cur.reduce((s, x) => s + x.text.length, 0);
    if (/[.?!。？！…]["'”’)]?$/.test(t) || (/[,，、]$/.test(t) && dur > 4) || dur > 9 || len > 90) flush();
  }
  flush();
  return out;
}

const JUNK = /^(\s*[\[(♪].*[\])♪]?\s*|\s*(시청해\s*주셔서\s*감사합니다|구독과\s*좋아요|MBC\s*뉴스.*|자막.*제공.*)[.!]?\s*)$/i;

// 실행 방식 고르기: 큰 모델(large)은 그래픽 가속(WebGPU)이 되면 그것으로, 아니면 CPU(WASM)
async function plans(model) {
  const big = /large/.test(model);
  const list = [];
  if (big && self.navigator && navigator.gpu) {
    try {
      const ad = await navigator.gpu.requestAdapter();
      if (ad) {
        const f16 = ad.features.has('shader-f16');
        list.push({ device: 'webgpu', dtype: { encoder_model: f16 ? 'fp16' : 'q4', decoder_model_merged: 'q4' }, label: '그래픽 가속' });
      }
    } catch (_) {}
  }
  list.push({ device: 'wasm', dtype: 'q8', label: 'CPU' });
  return list;
}

self.onmessage = async (e) => {
  const { audio, lang, model } = e.data;
  try {
    const files = {};
    // 기기에 이미 저장된 모델 파일 목록 (저장본을 읽을 때 '내려받는 중'으로 잘못 보이지 않게)
    let saved = new Set();
    try { if (env.useBrowserCache) saved = new Set((await (await caches.open('transformers-cache')).keys()).map((r) => r.url)); } catch (_) {}
    const isSaved = (p) => [...saved].some((u) => u.includes('/' + p.name + '/') && u.endsWith('/' + p.file));
    let asr = null, used = null, lastErr = null;
    for (const plan of await plans(model)) {
      try {
        self.postMessage({ type: 'load', progress: 0, text: `인식 모델 준비 중… (${plan.label})` });
        asr = await pipeline('automatic-speech-recognition', model, {
      dtype: plan.dtype,
      device: plan.device,
      progress_callback: (p) => {
        if (p.status === 'progress' && p.total) {
          if (!files[p.file]) files[p.file] = { saved: isSaved(p) };
          Object.assign(files[p.file], { loaded: p.loaded, total: p.total });
          const all = Object.values(files), net = all.filter((f) => !f.saved);
          const loaded = all.reduce((s, f) => s + f.loaded, 0), total = all.reduce((s, f) => s + f.total, 0);
          const text = net.length
            ? `인식 모델 내려받는 중… ${(net.reduce((s, f) => s + f.loaded, 0) / 1048576).toFixed(0)} / ${(net.reduce((s, f) => s + f.total, 0) / 1048576).toFixed(0)}MB (처음 한 번만)`
            : "기기에 저장된 모델 불러오는 중… (내려받기 없음)";
          self.postMessage({ type: 'load', progress: loaded / total, text });
        } else if (p.status === 'ready') {
          self.postMessage({ type: 'load', progress: 1, text: `인식 모델 준비 완료 (${plan.label})` });
        }
      },
    });
        used = plan; break;
      } catch (err) { lastErr = err; asr = null; }          // 그래픽 가속 실패 → CPU로 다시
    }
    if (!asr) throw lastErr || new Error('MODEL_LOAD');
    self.postMessage({ type: 'device', device: used.device, label: used.label });

    const baseOpts = { task: 'transcribe' };
    if (lang) baseOpts.language = lang;
    let wordMode = /_timestamped$/.test(model);
    const N = audio.length;
    let start = 0;
    let lastText = '';
    while (start < N) {
      let end = Math.min(N, start + WIN);
      if (end < N) end = quietCut(audio, start, end);
      const chunk = audio.subarray(start, end);
      const segments = [];
      if (rms(audio, start, end) > 0.004) {          // 무음 구간은 건너뜀 (헛소리 방지)
        const t0 = start / SR, tEnd = end / SR;
        let groups;
        if (wordMode) {
          try {
            const out = await asr(chunk, { ...baseOpts, return_timestamps: 'word' });
            const words = (out.chunks || []).map((c) => ({
              text: c.text || '', a: t0 + (c.timestamp?.[0] ?? 0), b: Math.min(tEnd, c.timestamp?.[1] == null ? tEnd : t0 + c.timestamp[1]),
            }));
            groups = groupWords(words);
          } catch (err) { console.warn('word timestamps unavailable', err); wordMode = false; }
        }
        if (!wordMode) {
          const out = await asr(chunk, { ...baseOpts, return_timestamps: true });
          groups = (out.chunks || [{ timestamp: [0, null], text: out.text }]).map((c) => ({
            text: (c.text || '').trim(), start: t0 + (c.timestamp?.[0] ?? 0), end: Math.min(tEnd, c.timestamp?.[1] == null ? tEnd : t0 + c.timestamp[1]),
          }));
        }
        for (const g of groups) {
          if (!g.text || JUNK.test(g.text) || g.text === lastText || g.end - g.start < 0.1) continue;
          segments.push(g);
          lastText = g.text;
        }
      }
      start = end;
      self.postMessage({ type: 'segments', segments, progress: start / N });
    }
    self.postMessage({ type: 'done' });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
