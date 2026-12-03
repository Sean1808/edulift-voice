/* 리프트 보이스 (Lift Voice) — 추출 · 텍스트 동기 편집 · 자막 생성 (모든 처리는 기기 안에서)
   developed by EDULIFT (개발자 정성윤) · Copyright © 2026 EDULIFT. All rights reserved. */
(() => {
'use strict';

/* ============================== 공통 ============================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const EXPORTS = {
  voice: { kbps: 64, mono: true, ext: 'mp3', label: '음성용 MP3' },
  std: { kbps: 128, mono: false, ext: 'mp3', label: '표준 MP3' },
  hq: { kbps: 192, mono: false, ext: 'mp3', label: '고음질 MP3' },
  wav: { mono: false, ext: 'wav', label: 'WAV' },
};
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pref = (k, v) => {
  try { if (v === undefined) return localStorage.getItem('ae.' + k); localStorage.setItem('ae.' + k, v); } catch (_) { return null; }
};
const fmtSize = (b) => b > 1048576 ? (b / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(b / 1024)) + 'KB';
const fmtClock = (t) => { t = Math.max(0, t); const m = Math.floor(t / 60); const s = t - m * 60; return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`; };
const fmtShort = (t) => { t = Math.max(0, Math.floor(t)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
const fmtDur = (t) => { t = Math.round(t); const m = Math.floor(t / 60); return m ? `${m}분 ${t % 60}초` : `${t}초`; };
const baseName = (n) => (n || 'audio').replace(/\.[^.]+$/, '') || 'audio';
const duration = (c) => c.channels[0].length / c.sampleRate;
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

let actx = null;
function audioCtx() {
  if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === 'suspended') actx.resume();
  return actx;
}

/* ============================== 저장소 (IndexedDB) ============================== */
const DB = (() => {
  let dbp = null;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('audio-extractor', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('clips', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('clips', mode); const req = fn(t.objectStore('clips'));
      t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  return {
    all: () => run('readonly', (s) => s.getAll()),
    put: (c) => run('readwrite', (s) => s.put(c)),
    del: (id) => run('readwrite', (s) => s.delete(id)),
  };
})();
let saveWarned = false;
async function persist(clip) {
  try { await DB.put(clip); }
  catch (e) { console.warn(e); if (!saveWarned) { saveWarned = true; toast('휴대폰 저장공간에 보관하지 못했어요. 앱을 닫기 전에 파일로 저장하세요.'); } }
}
const saveTimers = {};
function persistSoon(clip) { clearTimeout(saveTimers[clip.id]); saveTimers[clip.id] = setTimeout(() => persist(clip), 600); }

/* ============================== 오디오 처리 ============================== */
/* MP4·MOV 안의 AAC 음성 트랙만 꺼내 ADTS로 다시 묶기
   (아이폰 '공간 음향' 등 브라우저가 못 읽는 트랙이 함께 들어 있을 때 대비) */
const Mp4Aac = (() => {
  const fourcc = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  function boxes(v, start, end) {
    const out = [];
    for (let o = start; o + 8 <= end;) {
      let size = v.getUint32(o), hdr = 8;
      const type = fourcc(v, o + 4);
      if (size === 1) { size = Number(v.getBigUint64(o + 8)); hdr = 16; }
      else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) break;
      out.push({ type, start: o, body: o + hdr, end: o + size });
      o += size;
    }
    return out;
  }
  const child = (v, b, t) => boxes(v, b.body, b.end).find((x) => x.type === t);
  function asc(bytes) {                                    // AudioSpecificConfig
    let bit = 0;
    const rd = (n) => { let x = 0; for (let i = 0; i < n; i++, bit++) x = (x << 1) | ((bytes[bit >> 3] >> (7 - (bit & 7))) & 1); return x; };
    let aot = rd(5); if (aot === 31) aot = 32 + rd(6);
    let sfi = rd(4), freq = 0; if (sfi === 15) freq = rd(24);
    const ch = rd(4);
    const F = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
    if (sfi === 15) { sfi = F.reduce((bi, f, i) => (Math.abs(f - freq) < Math.abs(F[bi] - freq) ? i : bi), 0); }
    return { aot, sfi, ch };
  }
  function esdsConfig(v, from, to) {                     // stsd 항목 안 어딘가의 esds → 디코더 설정
    for (let o = from; o + 8 < to; o++) {
      if (fourcc(v, o) !== 'esds') continue;
      const end = Math.min(to, o - 4 + v.getUint32(o - 4));
      for (let p = o + 8; p < end - 2; p++) {
        if (v.getUint8(p) !== 0x05) continue;                // DecoderSpecificInfo
        let q = p + 1, len = 0, k = 0, b;
        do { b = v.getUint8(q++); len = (len << 7) | (b & 0x7f); } while ((b & 0x80) && ++k < 4);
        if (len >= 2 && len <= 64 && q + len <= end) return asc(new Uint8Array(v.buffer, v.byteOffset + q, len));
      }
    }
    return null;
  }
  function tracks(buf) {
    const v = new DataView(buf);
    const moov = boxes(v, 0, v.byteLength).find((b) => b.type === 'moov');
    if (!moov) return [];
    const list = [];
    for (const trak of boxes(v, moov.body, moov.end).filter((b) => b.type === 'trak')) {
      const mdia = child(v, trak, 'mdia'); if (!mdia) continue;
      const hdlr = child(v, mdia, 'hdlr'); if (!hdlr || fourcc(v, hdlr.body + 8) !== 'soun') continue;
      const stbl = (() => { const minf = child(v, mdia, 'minf'); return minf && child(v, minf, 'stbl'); })(); if (!stbl) continue;
      const stsd = child(v, stbl, 'stsd'); if (!stsd) continue;
      const entry = boxes(v, stsd.body + 8, stsd.end)[0]; if (!entry) continue;
      list.push({ v, stbl, codec: entry.type, entry });
    }
    return list;
  }
  function toAdts(t) {
    const { v, stbl } = t;
    const cfg = esdsConfig(v, t.entry.body, t.entry.end);
    if (!cfg || cfg.aot < 1 || cfg.aot > 4 && cfg.aot !== 5 && cfg.aot !== 29) return null;
    const stsz = child(v, stbl, 'stsz'), stsc = child(v, stbl, 'stsc'), stco = child(v, stbl, 'stco') || child(v, stbl, 'co64');
    if (!stsz || !stsc || !stco) return null;
    const fixed = v.getUint32(stsz.body + 4), n = v.getUint32(stsz.body + 8);
    const sizes = new Uint32Array(n);
    for (let i = 0; i < n; i++) sizes[i] = fixed || v.getUint32(stsz.body + 12 + i * 4);
    const big = stco.type === 'co64', nc = v.getUint32(stco.body + 4);
    const chunkOff = (i) => (big ? Number(v.getBigUint64(stco.body + 8 + i * 8)) : v.getUint32(stco.body + 8 + i * 4));
    const ne = v.getUint32(stsc.body + 4), runs = [];
    for (let i = 0; i < ne; i++) runs.push([v.getUint32(stsc.body + 8 + i * 12) - 1, v.getUint32(stsc.body + 12 + i * 12)]);
    const prof = (cfg.aot === 5 || cfg.aot === 29 ? 2 : cfg.aot) - 1;           // HE-AAC는 기본(LC) 계층으로
    const out = new Uint8Array(sizes.reduce((s, x) => s + x + 7, 0));
    let w = 0, s = 0;
    for (let c = 0; c < nc && s < n; c++) {
      let per = 0; for (const [first, cnt] of runs) if (first <= c) per = cnt;
      let off = chunkOff(c);
      for (let k = 0; k < per && s < n; k++, s++) {
        const len = sizes[s] + 7;
        if (off + sizes[s] > v.byteLength) return null;
        out[w] = 0xFF; out[w + 1] = 0xF1;
        out[w + 2] = (prof << 6) | (cfg.sfi << 2) | ((cfg.ch >> 2) & 1);
        out[w + 3] = ((cfg.ch & 3) << 6) | (len >> 11);
        out[w + 4] = (len >> 3) & 0xFF; out[w + 5] = ((len & 7) << 5) | 0x1F; out[w + 6] = 0xFC;
        out.set(new Uint8Array(v.buffer, off, sizes[s]), w + 7);
        w += len; off += sizes[s];
      }
    }
    return out.buffer.slice(0, w);
  }
  // 반환: { adts } 또는 { reason }
  function extract(buf) {
    let ts; try { ts = tracks(buf); } catch (_) { return { reason: 'PARSE' }; }
    if (!ts.length) return { reason: ts.length === 0 ? 'NO_TRACK' : 'PARSE' };
    for (const t of ts) if (t.codec === 'mp4a') { try { const a = toAdts(t); if (a) return { adts: a }; } catch (_) {} }
    return { reason: ts.some((t) => t.codec === 'apac') ? 'SPATIAL' : 'CODEC:' + ts.map((t) => t.codec).join(',') };
  }
  return { extract };
})();
window.__mp4aac = Mp4Aac;

// 1차: 브라우저가 파일 전체를 바로 읽기 → 실패하면 2차: AAC 음성 트랙만 꺼내서 읽기
async function decode(buf, reread) {
  try { return await decodeRaw(buf); }
  catch (e) {
    if (!reread) throw e;
    const r = Mp4Aac.extract(await reread());               // decodeAudioData가 원본을 비우므로 파일을 다시 읽음
    if (r.adts) { try { return await decodeRaw(r.adts); } catch (_) {} }
    if (r.reason === 'SPATIAL') throw new Error('SPATIAL_AUDIO');
    throw e;
  }
}
function decodeRaw(buf) {
  const ctx = audioCtx();
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (a) => { if (!settled) { settled = true; resolve(a); } };
    const no = (e) => { if (!settled) { settled = true; reject(e || new Error('DECODE')); } };
    const p = ctx.decodeAudioData(buf, ok, no);
    if (p && p.then) p.then(ok, no);
  });
}
function mixMono(channels) {
  if (channels.length === 1) return channels[0];
  const a = channels[0], b = channels[1], m = new Float32Array(a.length);
  for (let i = 0; i < m.length; i++) m[i] = (a[i] + b[i]) * 0.5;
  return m;
}
async function resample(channels, from, to) {
  if (from === to) return channels;
  const len = Math.ceil(channels[0].length * to / from);
  const off = new (window.OfflineAudioContext || window.webkitOfflineAudioContext)(channels.length, len, to);
  const b = off.createBuffer(channels.length, channels[0].length, from);
  channels.forEach((c, i) => b.getChannelData(i).set(c));
  const s = off.createBufferSource(); s.buffer = b; s.connect(off.destination); s.start();
  const r = await off.startRendering();
  return channels.map((_, i) => r.getChannelData(i).slice());
}
function hasSound(ch) {
  const step = Math.max(1, Math.floor(ch.length / 50000));
  for (let i = 0; i < ch.length; i += step) if (Math.abs(ch[i]) > 1e-4) return true;
  return false;
}
function fade(arr, from, to, fadeIn) { // 편집 경계의 "딱" 소리 방지
  const n = to - from; if (n <= 0) return;
  for (let i = 0; i < n; i++) { const g = fadeIn ? i / n : 1 - i / n; arr[from + i] *= g; }
}
function encodeMp3(channels, sampleRate, kbps, onProgress) {
  return new Promise((resolve, reject) => {
    const w = new Worker('encoder.js');
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onProgress(m.value);
      else if (m.type === 'done') { w.terminate(); resolve(m.blob); }
      else { w.terminate(); reject(new Error(m.message)); }
    };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'MP3 인코더 오류')); };
    const copies = channels.map((c) => c.slice());
    w.postMessage({ channels: copies, sampleRate, kbps }, copies.map((c) => c.buffer));
  });
}
function encodeWav(channels, sampleRate) {
  const n = channels.length, len = channels[0].length;
  const buf = new ArrayBuffer(44 + len * n * 2), v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + len * n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, n, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * n * 2, true); v.setUint16(32, n * 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, len * n * 2, true);
  let o = 44;
  for (let i = 0; i < len; i++) for (let c = 0; c < n; c++) {
    const s = clamp(channels[c][i], -1, 1); v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2;
  }
  return new Blob([buf], { type: 'audio/wav' });
}
function friendlyError(err) {
  const m = String(err && (err.message || err.name) || err);
  if (m === 'NO_AUDIO') return '이 영상에는 소리가 없어요.';
  if (m === 'SPATIAL_AUDIO') return '아이폰 ‘공간 음향’으로 녹음된 영상이라 브라우저가 소리를 읽지 못해요. 아이폰 설정 → 카메라 → 사운드 녹음에서 ‘공간 음향’ 대신 ‘스테레오’를 고른 뒤 다시 촬영해 주세요.';
  if (/decode|EncodingError|DECODE|unable/i.test(m)) return '이 형식은 브라우저가 읽지 못해요. 다른 영상으로 시도해 보세요.';
  if (/memory|allocation|RangeError/i.test(m)) return '파일이 너무 길어 메모리가 부족해요. 짧게 나눠서 시도해 보세요.';
  return m;
}

/* ============================== 목록 화면 ============================== */
let clips = [];
const library = $('#library');
const optMono = $('#optMono');
optMono.checked = pref('mono') !== '0';
optMono.addEventListener('change', () => pref('mono', optMono.checked ? '1' : '0'));

$('#file').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
// 휴대폰: 동영상·음성을 함께 받으면 안드로이드가 '어느 앱에서?' 창을 띄워 구글 포토·녹음 앱·내 파일에서 고를 수 있음
if (!matchMedia('(hover: hover) and (pointer: fine)').matches) $('#fileAudio').accept = 'video/*,audio/*';
$('#fileAudio').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });

const jobs = []; let jobBusy = false;
function addFiles(files) {
  for (const f of files) {
    const el = document.createElement('div');
    el.className = 'clip job';
    el.innerHTML = `<span></span><div><div class="name"></div><div class="bar"><i></i></div><div class="status">대기 중…</div></div>`;
    $('.name', el).textContent = f.name || '동영상';
    if (f.load) $('.status', el).textContent = '드라이브에서 받기 대기 중…';
    library.prepend(el);
    jobs.push({ file: f, el, mono: optMono.checked });
  }
  updateEmpty();
  runJobs();
}
async function runJobs() {
  if (jobBusy) return; jobBusy = true;
  while (jobs.length) {
    const j = jobs.shift();
    const st = $('.status', j.el), bar = $('.bar i', j.el);
    try {
      if (j.file.load) {                                   // 구글 드라이브에서 고른 파일
        st.textContent = '드라이브에서 받는 중…'; bar.style.width = '5%';
        j.file = await j.file.load((p) => { st.textContent = `드라이브에서 받는 중… ${Math.round(p * 100)}%`; bar.style.width = (5 + p * 15) + '%'; });
      }
      st.textContent = '영상 읽는 중…'; bar.style.width = '20%';
      const data = await j.file.arrayBuffer();
      st.textContent = '소리 분리 중…'; bar.style.width = '55%';
      const audio = await decode(data, () => j.file.arrayBuffer());
      let channels = [];
      for (let c = 0; c < Math.min(2, audio.numberOfChannels); c++) channels.push(audio.getChannelData(c).slice());
      if (j.mono) channels = [mixMono(channels)];
      if (!hasSound(channels[0])) throw new Error('NO_AUDIO');
      bar.style.width = '100%';
      const clip = { id: uid(), name: baseName(j.file.name), created: Date.now(), sampleRate: audio.sampleRate, channels, segments: null,
        source: { name: j.file.name || '', size: j.file.size || 0, type: j.file.type || '', lastModified: j.file.lastModified || null }, editLog: [] };
      clips.unshift(clip);
      await persist(clip);
      j.el.remove();
      renderLibrary();
    } catch (err) {
      console.error(err);
      st.textContent = '추출 실패: ' + friendlyError(err); st.className = 'status err';
      setTimeout(() => { j.el.remove(); updateEmpty(); }, 8000);
    }
  }
  jobBusy = false;
}
function updateEmpty() {
  const has = clips.length || $('.job', library);
  let e = $('.empty', library);
  if (has && e) e.remove();
  if (!has && !e) library.innerHTML = '<p class="empty">동영상을 고르면 자동으로 음성을 뽑아 여기에 보관해요.</p>';
}
// 여러 파일 선택 모드 (합치기 · 여러 개 삭제) — 고른 순서를 기억
let selectMode = false;
let picked = [];
function renderLibrary() {
  $$('.clip:not(.job)', library).forEach((n) => n.remove());
  picked = picked.filter((id) => clips.some((c) => c.id === id));
  if (selectMode && !clips.length) selectMode = false;
  library.classList.toggle('selecting', selectMode);
  const frag = document.createDocumentFragment();
  for (const c of clips) {
    const el = document.createElement('div');
    const order = picked.indexOf(c.id) + 1;
    el.className = 'clip' + (order ? ' picked' : '');
    el.innerHTML = `<span class="pick-num" aria-hidden="true">${order || ''}</span><div class="name"></div><div class="meta"></div>
      <div class="acts"><button class="btn small primary" data-a="edit">편집 · 자막</button>
      <button class="btn small ghost" data-a="save">저장</button><button class="btn small danger" data-a="del">삭제</button></div>`;
    $('.name', el).textContent = c.name;
    const ch = c.channels.length === 1 ? '모노' : '스테레오';
    $('.meta', el).innerHTML = `${fmtDur(duration(c))} · ${ch}` + (c.segments ? ' <span class="tag">텍스트 있음</span>' : '');
    el.dataset.id = c.id;
    if (selectMode) { el.setAttribute('role', 'button'); el.setAttribute('aria-pressed', String(!!order)); el.tabIndex = 0; }
    el.addEventListener('click', (e) => {
      if (selectMode) { togglePick(c.id); return; }
      const a = e.target.dataset.a; if (!a) return;
      if (a === 'edit') openEditor(c);
      if (a === 'save') { cur = c; openSheet(); }
      if (a === 'del' && confirm(`“${c.name}”을(를) 삭제할까요?`)) {
        clips = clips.filter((x) => x !== c); DB.del(c.id).catch(() => {}); renderLibrary();
      }
    });
    frag.append(el);
  }
  library.append(frag);
  updateEmpty(); updateSelectUI();
}
function togglePick(id) {
  const i = picked.indexOf(id);
  if (i >= 0) picked.splice(i, 1); else picked.push(id);
  renderLibrary();
}
function setSelectMode(on) { selectMode = on; picked = []; renderLibrary(); }
// 버튼·문구 앞 아이콘 (icons/ 폴더 이미지)
function ICON(n) { return `<span class="ico i-${n}" aria-hidden="true"></span>`; }
function iconLabel(el, n, text) { el.innerHTML = ICON(n) + escapeHtml(text); }
function escapeHtml(t) { return String(t).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }
function updateSelectUI() {
  $('#selectBtn').hidden = selectMode || clips.length < 1;
  $('#selectBar').hidden = !selectMode;
  const n = picked.length;
  const m = $('#mergeBtn'), d = $('#delSelBtn');
  m.disabled = n < 2; m.textContent = n >= 2 ? `${n}개 합치기` : '합치기';
  d.disabled = n < 1; d.textContent = n ? `${n}개 삭제` : '삭제';
  $('#selectHint').innerHTML = n === 0 ? '파일을 <b>순서대로</b> 눌러 고르세요. 합치기는 고른 순서대로 이어 붙여요.'
    : n === 1 ? '하나 더 고르면 합칠 수 있어요.'
    : '고른 순서: ' + picked.map((id, k) => `${k + 1}. ${escapeHtml(clips.find((c) => c.id === id).name)}`).join(' → ');
}
$('#selectBtn').addEventListener('click', () => setSelectMode(true));
$('#selectCancel').addEventListener('click', () => setSelectMode(false));
$('#delSelBtn').addEventListener('click', () => {
  if (!picked.length || !confirm(`고른 ${picked.length}개 파일을 삭제할까요?`)) return;
  const n = picked.length;
  for (const id of picked) DB.del(id).catch(() => {});
  clips = clips.filter((c) => !picked.includes(c.id));
  toast(`${n}개 파일을 삭제했어요`);
  setSelectMode(false);
});
$('#mergeBtn').addEventListener('click', async () => {
  const list = picked.map((id) => clips.find((c) => c.id === id)).filter(Boolean); // 고른 순서대로
  if (list.length < 2) return;
  const b = $('#mergeBtn'); b.disabled = true; b.textContent = '합치는 중…';
  try {
    const sr = list[0].sampleRate;
    const nch = Math.max(...list.map((c) => c.channels.length));
    const parts = [];
    for (const c of list) {
      let ch = await resample(c.channels, c.sampleRate, sr);
      if (ch.length < nch) ch = [ch[0], ch[0]];
      parts.push(ch);
    }
    const total = parts.reduce((s, p) => s + p[0].length, 0);
    const channels = Array.from({ length: nch }, () => new Float32Array(total));
    let off = 0; let segs = []; let anySegs = false;
    parts.forEach((p, k) => {
      p.forEach((arr, i) => channels[i].set(arr, off));
      const t0 = off / sr;
      if (list[k].segments) { anySegs = true; segs = segs.concat(list[k].segments.map((s) => ({ ...s, id: uid(), start: s.start + t0, end: s.end + t0 }))); }
      off += p[0].length;
    });
    const clip = { id: uid(), name: `${list[0].name} 외 ${list.length - 1}개 합침`, created: Date.now(), sampleRate: sr, channels, segments: anySegs ? segs : null };
    clips.unshift(clip); await persist(clip);
    toast(`${list.length}개 파일을 합쳤어요`);
    setSelectMode(false);
  } catch (e) { console.error(e); toast('합치지 못했어요: ' + friendlyError(e)); b.disabled = false; updateSelectUI(); }
});

/* ============================== 편집 화면 ============================== */
let cur = null;           // 현재 클립
let sel = null;           // {s, e} 선택 구간(초)
let playhead = 0;
let zoom = 1, viewStart = 0;
let undoStack = [];
let peaks = null;
let extendMode = false;
const canvas = $('#wave'), g = canvas.getContext('2d');
const segList = $('#segList');

function openEditor(c) {
  cur = c; sel = null; playhead = 0; zoom = 1; viewStart = 0; undoStack = []; extendMode = false;
  $('#extendBtn').setAttribute('aria-pressed', 'false');
  $('#home').hidden = true; $('#editor').hidden = false;
  window.scrollTo(0, 0);
  history.pushState({ editor: true }, '');
  onAudioChanged(); renderTranscript(); updateSelUI();
}
function closeEditor() {
  stop();
  $('#editor').hidden = true; $('#home').hidden = false;
  if (cur) persist(cur);
  renderLibrary();
}
$('#edBack').addEventListener('click', () => history.back());
window.addEventListener('popstate', () => { if (!$('#impSheet').hidden) { $('#impSheet').hidden = true; return; } if (!$('#driveSheet').hidden) { $('#driveSheet').hidden = true; return; } if (!$('#traceSheet').hidden) { $('#traceSheet').hidden = true; return; } if (!$('#sheet').hidden) { closeSheet(); return; } if (!$('#editor').hidden) closeEditor(); });
$('#edTitle').addEventListener('click', () => {
  const n = prompt('파일 이름', cur.name); if (n && n.trim()) { cur.name = n.trim(); $('#edTitle').textContent = cur.name; persistSoon(cur); }
});

function onAudioChanged() {
  peaks = buildPeaks(cur);
  playBuf = null;
  const d = duration(cur);
  playhead = clamp(playhead, 0, d);
  $('#edTitle').textContent = cur.name;
  $('#edDur').textContent = '/ ' + fmtClock(d);
  $('#edUndo').disabled = !undoStack.length;
  setZoom(zoom, true);
  draw();
}

/* ---------- 파형 ---------- */
const BLOCK = 256;
function buildPeaks(c) {
  const ch = c.channels, N = ch[0].length, nb = Math.ceil(N / BLOCK);
  const mn = new Float32Array(nb), mx = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    let lo = 1, hi = -1; const end = Math.min(N, (b + 1) * BLOCK);
    for (const a of ch) for (let i = b * BLOCK; i < end; i++) { const v = a[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    mn[b] = lo; mx[b] = hi;
  }
  return { mn, mx };
}
const viewLen = () => duration(cur) / zoom;
const xToTime = (x) => viewStart + (x / canvas.clientWidth) * viewLen();
const timeToX = (t) => ((t - viewStart) / viewLen()) * canvas.clientWidth;

function setZoom(z, keep) {
  const d = duration(cur);
  const maxZ = Math.max(1, Math.min(256, Math.floor(d / 1.5)));
  zoom = clamp(z, 1, maxZ);
  if (!keep) {
    const center = sel ? (sel.s + sel.e) / 2 : playhead;
    viewStart = center - viewLen() / 2;
  }
  viewStart = clamp(viewStart, 0, Math.max(0, d - viewLen()));
  $('#zoomLabel').textContent = zoom + '×';
  $('#zoomOut').disabled = zoom <= 1; $('#zoomIn').disabled = zoom >= maxZ;
  const pos = $('#wavePos'); pos.hidden = zoom <= 1;
  pos.value = d - viewLen() > 0 ? Math.round(viewStart / (d - viewLen()) * 1000) : 0;
  draw();
}
$('#zoomIn').addEventListener('click', () => setZoom(zoom * 2));
$('#zoomOut').addEventListener('click', () => setZoom(zoom / 2));
$('#wavePos').addEventListener('input', (e) => {
  viewStart = (e.target.value / 1000) * Math.max(0, duration(cur) - viewLen()); draw();
});

let drawQueued = false;
function draw() {
  if (drawQueued) return; drawQueued = true;
  requestAnimationFrame(() => { drawQueued = false; drawNow(); });
}
function drawNow() {
  if (!cur || $('#editor').hidden) return;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const css = getComputedStyle(document.documentElement);
  const col = (n) => css.getPropertyValue(n).trim();
  const vEnd = viewStart + viewLen();

  // 문장 구간 띠
  if (cur.segments) {
    cur.segments.forEach((s, i) => {
      if (s.end < viewStart || s.start > vEnd) return;
      const x0 = timeToX(s.start), x1 = timeToX(s.end);
      g.fillStyle = s.muted ? col('--mute-soft') : (i % 2 ? 'rgba(127,127,160,.07)' : 'rgba(127,127,160,.13)');
      g.fillRect(x0, 0, Math.max(1, x1 - x0), H);
    });
  }
  // 선택 구간
  if (sel) {
    const x0 = timeToX(sel.s), x1 = timeToX(sel.e);
    g.fillStyle = col('--sel'); g.fillRect(x0, 0, x1 - x0, H);
    g.fillStyle = col('--accent');
    g.fillRect(x0 - 1, 0, 2, H); g.fillRect(x1 - 1, 0, 2, H);
    g.beginPath(); g.arc(x0, H - 8, 6, 0, 7); g.arc(x1, H - 8, 6, 0, 7); g.fill();
  }
  // 파형
  const ch = cur.channels, sr = cur.sampleRate, N = ch[0].length, mid = H / 2, amp = H * 0.46;
  const waveCol = col('--wave'), dimCol = col('--wave-dim');
  for (let x = 0; x < W; x++) {
    const t0 = xToTime(x), t1 = xToTime(x + 1);
    const i0 = Math.max(0, Math.floor(t0 * sr)), i1 = Math.min(N, Math.ceil(t1 * sr));
    if (i1 <= i0) continue;
    let lo = 1, hi = -1;
    if (i1 - i0 >= BLOCK * 2) {
      for (let b = Math.floor(i0 / BLOCK), be = Math.ceil(i1 / BLOCK); b < be && b < peaks.mn.length; b++) { if (peaks.mn[b] < lo) lo = peaks.mn[b]; if (peaks.mx[b] > hi) hi = peaks.mx[b]; }
    } else {
      for (const a of ch) for (let i = i0; i < i1; i++) { const v = a[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    const inSel = sel && t0 >= sel.s && t1 <= sel.e;
    g.fillStyle = (sel && !inSel) ? dimCol : waveCol;
    const y0 = mid - hi * amp, y1 = mid - lo * amp;
    g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
  // 재생 위치
  const px = timeToX(playhead);
  if (px >= 0 && px <= W) { g.fillStyle = col('--play'); g.fillRect(px - 1, 0, 2, H); }
  // 시간 눈금
  g.fillStyle = col('--muted'); g.font = '10px sans-serif';
  const step = niceStep(viewLen() / 4);
  for (let t = Math.ceil(viewStart / step) * step; t < vEnd; t += step) g.fillText(fmtShort(t) + (step < 1 ? '.' + Math.round((t % 1) * 10) : ''), timeToX(t) + 3, 11);
}
function niceStep(raw) { for (const s of [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200]) if (s >= raw) return s; return 1800; }
window.addEventListener('resize', draw);
if (window.matchMedia) window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', draw);

/* 파형 터치: 끌어서 선택 · 가장자리 끌어 조정 · 탭하면 그 위치로 이동 */
let drag = null;
canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  const x = e.offsetX, t = clamp(xToTime(x), 0, duration(cur));
  if (sel && Math.abs(x - timeToX(sel.s)) < 16) drag = { mode: 's', x0: x };
  else if (sel && Math.abs(x - timeToX(sel.e)) < 16) drag = { mode: 'e', x0: x };
  else drag = { mode: 'new', x0: x, t0: t };
});
canvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const t = clamp(xToTime(e.offsetX), 0, duration(cur));
  if (drag.mode === 'new') {
    if (Math.abs(e.offsetX - drag.x0) < 6) return;
    sel = { s: Math.min(drag.t0, t), e: Math.max(drag.t0, t) };
  } else if (drag.mode === 's') sel.s = Math.min(t, sel.e - 0.02);
  else sel.e = Math.max(t, sel.s + 0.02);
  updateSelUI(); draw();
});
canvas.addEventListener('pointerup', (e) => {
  if (!drag) return;
  if (drag.mode === 'new' && Math.abs(e.offsetX - drag.x0) < 6) { // 탭
    const t = clamp(xToTime(e.offsetX), 0, duration(cur));
    if (sel && t >= sel.s && t <= sel.e) seek(t); else { sel = null; seek(t); }
    updateSelUI();
  }
  drag = null; draw();
});
canvas.addEventListener('pointercancel', () => { drag = null; });

/* ---------- 선택 UI ---------- */
function updateSelUI() {
  const has = !!sel && sel.e - sel.s >= 0.02;
  if (sel && !has) sel = null;
  $('#selInfo').innerHTML = has
    ? `선택 <b>${fmtClock(sel.s)} – ${fmtClock(sel.e)}</b> (${(sel.e - sel.s).toFixed(1)}초)`
    : '파형을 끌거나 문장을 눌러 구간을 고르세요';
  $('#nudge').hidden = !has;
  $$('.op').forEach((b) => { b.disabled = !has; });
  markRows();
}
$('#nudge').addEventListener('click', (e) => {
  const n = e.target.dataset.n; if (!n || !sel) return;
  const [k, d] = n.split(','); const dur = duration(cur);
  if (k === 's') sel.s = clamp(sel.s + +d, 0, sel.e - 0.05); else sel.e = clamp(sel.e + +d, sel.s + 0.05, dur);
  updateSelUI(); draw();
});
$('#selClear').addEventListener('click', () => { sel = null; updateSelUI(); draw(); });

/* ---------- 재생 ---------- */
let playBuf = null, src = null, playT0 = 0, playFrom = 0, playTo = 0, raf = 0;
function seek(t) { const was = !!src; stop(); playhead = t; draw(); highlightPlaying(); $('#edTime').textContent = fmtClock(t); if (was) play(); }
function play(from, to) {
  const ctx = audioCtx();
  if (!playBuf) {
    playBuf = ctx.createBuffer(cur.channels.length, cur.channels[0].length, cur.sampleRate);
    cur.channels.forEach((c, i) => playBuf.getChannelData(i).set(c));
  }
  const d = duration(cur);
  if (from === undefined) {
    if (sel) { from = (playhead >= sel.s && playhead < sel.e - 0.05) ? playhead : sel.s; to = sel.e; }
    else { from = playhead >= d - 0.05 ? 0 : playhead; to = d; }
  }
  stop();
  src = ctx.createBufferSource(); src.buffer = playBuf; src.connect(ctx.destination);
  playFrom = from; playTo = to; playT0 = ctx.currentTime;
  src.start(0, from, Math.max(0.01, to - from));
  const me = src;
  src.onended = () => { if (src === me) { src = null; playhead = Math.min(playTo, playhead); updatePlayBtn(); draw(); } };
  updatePlayBtn(); tick();
}
function stop() {
  if (src) { const s = src; src = null; try { s.stop(); } catch (_) {} }
  cancelAnimationFrame(raf); updatePlayBtn();
}
function tick() {
  if (!src) return;
  playhead = Math.min(playTo, playFrom + (actx.currentTime - playT0));
  $('#edTime').textContent = fmtClock(playhead);
  if (zoom > 1 && (playhead > viewStart + viewLen() * 0.92 || playhead < viewStart)) { viewStart = clamp(playhead - viewLen() * 0.1, 0, duration(cur) - viewLen()); setZoom(zoom, true); }
  highlightPlaying(); draw();
  raf = requestAnimationFrame(tick);
}
function updatePlayBtn() { const b = $('#edPlay'); b.textContent = src ? '❚❚' : '▶'; b.setAttribute('aria-label', src ? '일시정지' : '재생'); }
$('#edPlay').addEventListener('click', () => { if (src) { stop(); draw(); } else play(); });

/* ---------- 편집 동작 (음성 + 텍스트 동시) ---------- */
function logEdit(op, range, n) {
  cur.editLog = cur.editLog || [];
  cur.editLog.push({ op, from: range ? +range.s.toFixed(2) : null, to: range ? +range.e.toFixed(2) : null, count: n || undefined, at: new Date().toISOString() });
}
function snapshot() {
  undoStack.push({ channels: cur.channels, segments: cur.segments && cur.segments.map((s) => ({ ...s })), editLog: (cur.editLog || []).slice() });
  if (undoStack.length > 20) undoStack.shift();
  $('#edUndo').disabled = false;
}
$('#edUndo').addEventListener('click', () => {
  const u = undoStack.pop(); if (!u) return;
  stop(); cur.channels = u.channels; cur.segments = u.segments; cur.editLog = u.editLog || []; sel = null;
  onAudioChanged(); renderTranscript(); updateSelUI(); persistSoon(cur); toast('되돌렸어요');
});

function remapSegments(f) {
  if (!cur.segments) return;
  cur.segments = cur.segments.map((s) => ({ ...s, start: f(s.start), end: f(s.end) })).filter((s) => s.end - s.start >= 0.08);
}
function cutRange(s, e) { // [s,e] 삭제 (스냅샷 없이)
  const sr = cur.sampleRate, N = cur.channels[0].length;
  const a = clamp(Math.round(s * sr), 0, N), b = clamp(Math.round(e * sr), 0, N);
  const F = Math.min(Math.round(sr * 0.008), a, N - b);
  cur.channels = cur.channels.map((ch) => {
    const out = new Float32Array(N - (b - a));
    out.set(ch.subarray(0, a)); out.set(ch.subarray(b), a);
    fade(out, a - F, a, false); fade(out, a, a + F, true);
    return out;
  });
  const len = (b - a) / sr;
  remapSegments((t) => t <= s ? t : t >= e ? t - len : s);
}
const OPS = {
  delete() { cutRange(sel.s, sel.e); playhead = sel.s; sel = null; return '선택한 구간을 삭제했어요'; },
  mute() {
    const sr = cur.sampleRate, N = cur.channels[0].length;
    const a = clamp(Math.round(sel.s * sr), 0, N), b = clamp(Math.round(sel.e * sr), 0, N);
    const F = Math.min(Math.round(sr * 0.008), a, N - b);
    cur.channels = cur.channels.map((ch) => {
      const out = ch.slice(); out.fill(0, a, b);
      fade(out, a - F, a, false); fade(out, b, b + F, true);
      return out;
    });
    if (cur.segments) cur.segments.forEach((sg) => {
      const ov = Math.min(sg.end, sel.e) - Math.max(sg.start, sel.s);
      if (ov > (sg.end - sg.start) * 0.6) sg.muted = true;
    });
    return '선택한 구간을 묵음 처리했어요';
  },
  crop() {
    const { s, e } = sel, sr = cur.sampleRate;
    const a = Math.round(s * sr), b = Math.round(e * sr);
    cur.channels = cur.channels.map((ch) => ch.slice(a, b));
    remapSegments((t) => clamp(t, s, e) - s);
    sel = null; playhead = 0; viewStart = 0;
    return '선택한 구간만 남겼어요';
  },
};
$$('.op').forEach((b) => b.addEventListener('click', async () => {
  if (!sel) return;
  const op = b.dataset.op;
  if (op === 'copy') {
    const sr = cur.sampleRate, a = Math.round(sel.s * sr), z = Math.round(sel.e * sr);
    const { s, e } = sel;
    const segs = cur.segments && cur.segments.filter((x) => x.end > s + 0.05 && x.start < e - 0.05)
      .map((x) => ({ ...x, id: uid(), start: clamp(x.start, s, e) - s, end: clamp(x.end, s, e) - s }));
    const c = { id: uid(), name: `${cur.name} (${fmtShort(s)}~${fmtShort(e)})`, created: Date.now(), sampleRate: sr,
      channels: cur.channels.map((ch) => ch.slice(a, z)), segments: segs && segs.length ? segs : null };
    clips.unshift(c); await persist(c);
    toast('선택 구간을 새 파일로 저장했어요 (목록에서 확인)');
    return;
  }
  stop(); snapshot();
  logEdit(op, sel);
  const msg = OPS[op]();
  onAudioChanged(); renderTranscript(); updateSelUI(); persistSoon(cur); toast(msg);
}));

/* 공백 줄이기: 말 없는 구간(문장 사이 1초 이상)을 0.3초로 */
$('#gapBtn').addEventListener('click', () => {
  if (!cur.segments || !cur.segments.length) return;
  const gaps = findGaps(1.0);
  if (!gaps.length) { toast('줄일 공백(1초 이상)이 없어요'); return; }
  const total = gaps.reduce((s, g) => s + (g.e - g.s) - 0.3, 0);
  if (!confirm(`문장 사이 공백 ${gaps.length}곳을 0.3초로 줄일까요? (약 ${total.toFixed(1)}초 짧아짐)`)) return;
  stop(); snapshot();
  logEdit('gaps', { s: 0, e: duration(cur) }, gaps.length);
  for (let i = gaps.length - 1; i >= 0; i--) { const g = gaps[i]; cutRange(g.s + 0.15, g.e - 0.15); }
  sel = null; onAudioChanged(); renderTranscript(); updateSelUI(); persistSoon(cur);
  toast(`공백 ${gaps.length}곳을 줄였어요`);
});
function findGaps(min) {
  const segs = cur.segments || [], out = [], d = duration(cur);
  let prev = 0;
  for (const s of segs) { if (s.start - prev >= min) out.push({ s: prev, e: s.start }); prev = Math.max(prev, s.end); }
  if (segs.length && d - prev >= min) out.push({ s: prev, e: d });
  return out;
}

/* ---------- 텍스트 창 ---------- */
function renderTranscript() {
  const has = !!(cur.segments && cur.segments.length);
  const running = asrRunningFor === cur.id;
  $('#asrPanel').hidden = has && !running;
  $('#txTools').hidden = !has || running;
  $('#asrStart').hidden = running;
  $('#asrProg').hidden = !running;
  segList.innerHTML = '';
  if (!cur.segments) return;
  const frag = document.createDocumentFragment();
  const gapsBefore = new Map(findGaps(1.0).map((g) => [g.e, g]));
  cur.segments.forEach((s, i) => {
    const gp = gapsBefore.get(s.start);
    if (gp) frag.append(gapRow(gp));
    const li = document.createElement('li');
    li.className = 'seg' + (s.muted ? ' muted' : '');
    li.dataset.i = i;
    li.innerHTML = `<button class="t" aria-label="이 문장 재생">${fmtShort(s.start)}</button><div class="txt" contenteditable="true" spellcheck="false" enterkeyhint="done"></div>`;
    $('.txt', li).textContent = s.text;
    frag.append(li);
  });
  const tail = findGaps(1.0).find((g) => cur.segments.length && Math.abs(g.e - duration(cur)) < 1e-6 && g.s >= cur.segments[cur.segments.length - 1].end - 1e-6);
  if (tail) frag.append(gapRow(tail));
  segList.append(frag);
  markRows(); highlightPlaying(true);
}
function gapRow(gp) {
  const b = document.createElement('button');
  b.className = 'gap'; b.dataset.s = gp.s; b.dataset.e = gp.e;
  b.textContent = `⋯ ${(gp.e - gp.s).toFixed(1)}초 공백 ⋯`;
  return b;
}
segList.addEventListener('click', (e) => {
  const gapBtn = e.target.closest('.gap');
  if (gapBtn) { sel = { s: +gapBtn.dataset.s, e: +gapBtn.dataset.e }; seek(sel.s); updateSelUI(); revealSel(); return; }
  const li = e.target.closest('.seg'); if (!li) return;
  const s = cur.segments[+li.dataset.i];
  if (extendMode && sel) sel = { s: Math.min(sel.s, s.start), e: Math.max(sel.e, s.end) };
  else sel = { s: s.start, e: s.end };
  updateSelUI(); revealSel();
  if (e.target.classList.contains('t')) { playhead = sel.s; play(s.start, s.end); }
  else { stop(); playhead = s.start; $('#edTime').textContent = fmtClock(playhead); highlightPlaying(); draw(); }
});
segList.addEventListener('input', (e) => {
  const li = e.target.closest('.seg'); if (!li) return;
  cur.segments[+li.dataset.i].text = e.target.textContent.replace(/\s*\n\s*/g, ' ');
  persistSoon(cur);
});
segList.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList.contains('txt')) { e.preventDefault(); e.target.blur(); } });
function revealSel() {
  if (!sel || zoom <= 1) { draw(); return; }
  if (sel.s < viewStart || sel.e > viewStart + viewLen()) { viewStart = sel.s - viewLen() * 0.1; setZoom(zoom, true); }
  draw();
}
function markRows() {
  $$('.seg', segList).forEach((li) => {
    const s = cur.segments[+li.dataset.i];
    li.classList.toggle('selected', !!sel && s.start < sel.e - 0.01 && s.end > sel.s + 0.01);
  });
  $$('.gap', segList).forEach((b) => b.classList.toggle('selected', !!sel && Math.abs(+b.dataset.s - sel.s) < 1e-3 && Math.abs(+b.dataset.e - sel.e) < 1e-3));
}
let lastPlaying = -1;
function highlightPlaying(force) {
  if (!cur.segments) return;
  const i = cur.segments.findIndex((s) => playhead >= s.start && playhead < s.end);
  if (i === lastPlaying && !force) return;
  lastPlaying = i;
  $$('.seg.playing', segList).forEach((n) => n.classList.remove('playing'));
  if (i < 0) return;
  const li = $(`.seg[data-i="${i}"]`, segList); if (!li) return;
  li.classList.add('playing');
  if (src && document.activeElement?.classList?.contains('txt') !== true) {
    const stickyH = matchMedia('(min-width: 1000px)').matches ? 0 : $('.ed-sticky').offsetHeight, r = li.getBoundingClientRect();
    if (r.top < stickyH + 8 || r.bottom > window.innerHeight - 20) window.scrollBy({ top: r.top - stickyH - 60, behavior: 'smooth' });
  }
}
$('#extendBtn').addEventListener('click', (e) => {
  extendMode = !extendMode; e.currentTarget.setAttribute('aria-pressed', String(extendMode));
  toast(extendMode ? '이제 문장을 누르면 선택이 이어서 넓어져요' : '이어서 선택을 껐어요');
});
$('#redoAsr').addEventListener('click', () => {
  if (!confirm('텍스트를 새로 인식할까요? 지금 고친 텍스트는 사라져요. (음성은 그대로)')) return;
  snapshot(); cur.segments = null; persistSoon(cur); renderTranscript(); markRows(); draw();
});

/* ---------- 음성 인식 (Whisper, 기기 안에서) ---------- */
let asrWorker = null, asrRunningFor = null, asrDevice = '';
$('#asrLang').value = pref('lang') ?? 'korean';
// 기본은 최고 정확도(large-v3-turbo). 예전 설정(model)은 쓰지 않고 새 키(model2)로 기억
$('#asrModel').value = pref('model3') || 'auto';
if (!$('#asrModel').value) $('#asrModel').value = 'auto';
$('#asrLang').addEventListener('change', (e) => pref('lang', e.target.value));
$('#asrModel').addEventListener('change', (e) => pref('model3', e.target.value));
// '자동': 그래픽 가속이 되는 PC는 최고 정확도(large), 휴대폰·그래픽 가속 없는 기기는 균형형(small), 메모리가 적으면 base
async function pickModel() {
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  let gpu = false;
  try { if (!mobile && navigator.gpu) gpu = !!(await navigator.gpu.requestAdapter()); } catch (_) {}
  if (gpu) return { model: 'onnx-community/whisper-large-v3-turbo_timestamped', label: '최고 정확도 · 그래픽 가속' };
  const mem = navigator.deviceMemory || 8;
  if (mem < 4) return { model: 'onnx-community/whisper-base_timestamped', label: '보통 · 이 기기에 맞춤' };
  return { model: 'onnx-community/whisper-small_timestamped', label: mobile ? '정확 · 휴대폰에 맞춤' : '정확 · 그래픽 가속 없음' };
}
$('#asrStart').addEventListener('click', startAsr);
$('#asrCancel').addEventListener('click', () => { cancelAsr(); toast('인식을 취소했어요'); });

/* ---------- 다른 앱(클로바노트·갤럭시 녹음 등)에서 받아 적은 텍스트 불러오기 ---------- */
const Imp = (() => {
  // "00:12", "1:02:03", "00:00:12,345", "00:00:12.345" → 초
  const TS = /(\d{1,2}:)?\d{1,2}:\d{2}([.,]\d{1,3})?/;
  function secs(t) {
    const [hms, frac] = t.replace(',', '.').split('.');
    const p = hms.split(':').map(Number);
    let v = p.reduce((a, b) => a * 60 + b, 0);
    if (frac) v += Number('0.' + frac);
    return v;
  }
  // 자막(SRT/VTT): 시작 --> 끝
  function parseCues(txt) {
    const out = [];
    const re = /((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})[^\n]*\n([\s\S]*?)(?=\n\s*\n|$)/g;
    let m;
    while ((m = re.exec(txt))) {
      const text = m[3].split('\n').map((l) => l.trim()).filter((l) => l && !/^\d+$/.test(l)).join(' ')
        .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
      if (text) out.push({ start: secs(m[1]), end: secs(m[2]), text });
    }
    return out;
  }
  // 대화록: "참석자 1 00:12" / "00:12 화자 1" / "[00:12] 이름:" 같은 줄이 새 덩어리의 시작
  function parseBlocks(txt) {
    const T = TS.source;
    const head = new RegExp('^(?:([^\\[\\]:：]{1,16}?)\\s+)?[\\[(]?(' + T + ')[\\])]?(?:\\s+([^\\[\\]:：]{1,16}?))?\\s*[:：]?$');   // "참석자 1 00:12", "00:12 화자 1"
    const lead = new RegExp('^[\\[(]?(' + T + ')[\\])]?\\s+(?:([^\\s:：]{1,12})\\s*[:：]\\s*)?(.+)$');                         // "[00:12] 이름: 내용", "00:12 내용"
    const blocks = [];
    for (const raw of txt.split(/\r?\n/)) {
      const line = raw.trim(); if (!line) continue;
      const dateLine = /\d{4}[.\-/년]\s?\d{1,2}|오전|오후|\b[AP]M\b/i.test(line);   // 클로바노트 머리의 날짜·시각 줄
      let m = dateLine ? null : line.match(head);
      if (m) { blocks.push({ t: secs(m[2]), spk: ((m[1] || '') + (m[5] || '')).replace(/[-–·|]+$/, '').trim(), lines: [] }); continue; }
      m = line.match(lead);
      if (m) { blocks.push({ t: secs(m[1]), spk: (m[4] || '').trim(), lines: [m[5]] }); continue; }
      if (blocks.length) blocks[blocks.length - 1].lines.push(line);
      else blocks.push({ t: null, spk: '', lines: [line] });
    }
    return blocks;
  }
  // 문장으로 나누기 (너무 길면 쉼표에서 한 번 더)
  function sentences(text) {
    const parts = text.replace(/\s+/g, ' ').match(/[^.?!。？！]+[.?!。？！]+["'”’)]*|[^.?!。？！]+$/g) || [];
    const out = [];
    for (let p of parts) {
      p = p.trim(); if (!p) continue;
      while (p.length > 90) {
        const cut = p.lastIndexOf(',', 80) > 25 ? p.lastIndexOf(',', 80) + 1 : p.lastIndexOf(' ', 80) > 25 ? p.lastIndexOf(' ', 80) : 80;
        out.push(p.slice(0, cut).trim()); p = p.slice(cut).trim();
      }
      if (p) out.push(p);
    }
    return out;
  }
  // 말소리 구간 찾기(20ms 단위 에너지) → 글자 수 비율로 시간 나누기
  function voiced(clip) {
    const sr = clip.sampleRate, ch = clip.channels, hop = Math.round(sr * 0.02), n = Math.floor(ch[0].length / hop);
    const e = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (const c of ch) for (let k = i * hop, z = k + hop; k < z; k += 2) s += c[k] * c[k];
      e[i] = Math.sqrt(s / (hop / 2) / ch.length);
    }
    const sorted = Array.from(e).sort((a, b) => a - b);
    const floor = sorted[Math.floor(n * 0.1)] || 0, peak = sorted[Math.floor(n * 0.95)] || 0;
    const th = Math.max(floor * 3, floor + (peak - floor) * 0.12, 0.003);
    const v = new Uint8Array(n);
    for (let i = 0; i < n; i++) v[i] = e[i] > th ? 1 : 0;
    // 0.25초 안쪽 끊김은 이어 붙이기
    for (let i = 0, last = -1; i < n; i++) if (v[i]) { if (last >= 0 && i - last <= 12) v.fill(1, last, i); last = i; }
    return { v, hop: 0.02 };
  }
  function spread(sents, t0, t1, vo) {
    if (!sents.length) return [];
    const a = Math.max(0, Math.floor(t0 / vo.hop)), b = Math.min(vo.v.length, Math.ceil(t1 / vo.hop));
    const idx = [];
    for (let i = a; i < b; i++) if (vo.v[i]) idx.push(i);
    const w = sents.map((s) => Math.max(2, s.replace(/\s/g, '').length)), tot = w.reduce((x, y) => x + y, 0);
    const out = [];
    let acc = 0;
    sents.forEach((text, k) => {
      const f0 = acc / tot, f1 = (acc + w[k]) / tot; acc += w[k];
      let s, e;
      if (idx.length >= 5) {
        s = idx[Math.min(idx.length - 1, Math.floor(f0 * idx.length))] * vo.hop;
        e = (idx[Math.min(idx.length - 1, Math.max(0, Math.ceil(f1 * idx.length) - 1))] + 1) * vo.hop;
      } else { s = t0 + (t1 - t0) * f0; e = t0 + (t1 - t0) * f1; }
      out.push({ start: s, end: Math.max(e, s + 0.3), text });
    });
    for (let i = 0; i < out.length - 1; i++) if (out[i].end > out[i + 1].start) out[i].end = out[i + 1].start;
    return out;
  }
  // 전체: 글 → 문장(시작·끝·내용)
  function build(txt, clip, withSpk) {
    const d = duration(clip);
    txt = txt.replace(/^﻿/, '');
    let segs, timed = true, kind;
    const cues = parseCues(txt);
    let lastT = 0;
    if (cues.length) { segs = cues; kind = '자막'; lastT = Math.max(...cues.map((c) => c.start)); }
    else {
      const blocks = parseBlocks(txt);
      const vo = voiced(clip);
      const tb = blocks.filter((b) => b.t != null);
      if (tb.length) lastT = Math.max(...tb.map((b) => b.t));
      const spks = new Set(tb.map((b) => b.spk).filter(Boolean));
      if (tb.length) {
        kind = '대화록';
        // 시각 없는 앞부분(제목·날짜 줄)은 버림
        const bl = blocks.filter((b) => b.t != null && b.lines.length);
        segs = [];
        bl.forEach((b, i) => {
          const t1 = i + 1 < bl.length ? bl[i + 1].t : d;
          const pre = withSpk && spks.size > 1 && b.spk ? `[${b.spk}] ` : '';
          const ss = spread(sentences(b.lines.join(' ')), Math.min(b.t, d), Math.min(Math.max(t1, b.t + 0.5), d), vo);
          if (ss.length && pre) ss[0].text = pre + ss[0].text;
          segs.push(...ss);
        });
      } else {
        kind = '글'; timed = false;
        const text = blocks.map((b) => b.lines.join(' ')).join(' ');
        segs = spread(sentences(text), 0, d, vo);
      }
    }
    const over = segs.filter((s) => s.start >= d - 0.1).length;      // 음성보다 뒤의 시각 → 버려질 문장
    segs = segs.filter((s) => s.start < d - 0.1)
      .map((s) => ({ id: uid(), start: s.start, end: Math.min(Math.max(s.end, s.start + 0.1), d), text: s.text }))
      .filter((s) => s.end - s.start >= 0.08 && s.text.trim());
    segs.sort((x, y) => x.start - y.start);
    return { segs, timed, kind, over, lastT };
  }
  return { build, parseCues, parseBlocks, sentences };
})();
window.__imp = Imp;

function openImport() {
  if (asrRunningFor) { toast('받아쓰기가 끝난 뒤에 해 주세요'); return; }
  $('#impFile').value = ''; $('#impText').value = ''; $('#impStatus').textContent = ''; $('#impStatus').className = 'status';
  $('#impSpk').checked = pref('impSpk') !== '0';
  $('#impSheet').hidden = false;
  history.pushState({ imp: true }, '');
}
$('#impBtn').addEventListener('click', openImport);
$('#impBtn2').addEventListener('click', openImport);
$('#impClose').addEventListener('click', () => history.back());
$('#impSheet').addEventListener('click', (e) => { if (e.target.id === 'impSheet') history.back(); });
$('#impPick').addEventListener('click', () => $('#impFile').click());
$('#impSpk').addEventListener('change', (e) => pref('impSpk', e.target.checked ? '1' : '0'));
$('#impFile').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  if (f.size > 5 * 1024 * 1024) { toast('텍스트 파일이 너무 커요(5MB 이하)'); return; }
  const buf = await f.arrayBuffer();
  let t = new TextDecoder('utf-8').decode(buf);
  if (t.includes('�')) { try { t = new TextDecoder('euc-kr').decode(buf); } catch (_) {} }   // 옛 한글 인코딩 파일
  $('#impText').value = t;
  $('#impStatus').textContent = `${f.name} 을(를) 읽었어요. 내용을 확인하고 ‘이 음성에 붙이기’를 누르세요.`;
});
$('#impApply').addEventListener('click', () => {
  const txt = $('#impText').value.trim(), st = $('#impStatus');
  if (!txt) { st.textContent = '파일을 고르거나 내용을 붙여 넣어 주세요.'; st.className = 'status err'; return; }
  const r = Imp.build(txt, cur, $('#impSpk').checked);
  if (!r.segs.length) { st.textContent = '붙일 문장을 찾지 못했어요. 내용을 확인해 주세요.'; st.className = 'status err'; return; }
  if (r.over && !confirm(`불러온 내용의 시각(마지막 ${fmtShort(r.lastT)})이 이 음성(${fmtShort(duration(cur))})보다 길어요. 다른 녹음이거나 음성을 잘라 냈을 수 있어요.\n\n그래도 붙일까요? 음성 끝을 넘는 문장 ${r.over}개는 빠져요.`)) return;
  if (cur.segments && cur.segments.length && !confirm('지금 있는 텍스트를 불러온 내용으로 바꿀까요? (되돌리기로 돌아올 수 있어요)')) return;
  stop(); snapshot();
  cur.segments = r.segs; persistSoon(cur);
  history.back();
  renderTranscript(); markRows(); draw(); renderLibrary();
  const warn = r.over ? ` (음성 끝을 넘는 문장 ${r.over}개는 뺐어요)` : '';
  toast(r.timed ? `${r.kind}에서 문장 ${r.segs.length}개를 시각에 맞춰 붙였어요${warn}` : `문장 ${r.segs.length}개를 말소리에 맞춰 대략 나눠 붙였어요. 들어 보며 확인해 주세요`);
});

function asrUI(on, text, p) {
  $('#asrProg').hidden = !on; $('#asrStart').hidden = on;
  if (text !== undefined) $('#asrStatus').textContent = text;
  if (p !== undefined) $('#asrProg .bar i').style.width = Math.round(p * 100) + '%';
}
function cancelAsr() {
  if (asrWorker) { asrWorker.terminate(); asrWorker = null; }
  const was = asrRunningFor; asrRunningFor = null;
  asrUI(false);
  if (was && cur && cur.id === was && cur.segments && !cur.segments.length) { cur.segments = null; }
  if (cur && !$('#editor').hidden) renderTranscript();
}
async function startAsr() {
  if (asrWorker) { toast('다른 파일을 인식하는 중이에요. 끝난 뒤에 해 주세요.'); return; }
  const clip = cur;
  const lang = $('#asrLang').value;
  let model = $('#asrModel').value, autoLabel = '';
  if (model === 'auto') { const pk = await pickModel(); model = pk.model; autoLabel = pk.label; }
  asrRunningFor = clip.id;
  asrUI(true, '음성 준비 중…', 0.01);
  let audio16;
  try { audio16 = (await resample([mixMono(clip.channels)], clip.sampleRate, 16000))[0]; }
  catch (e) { asrRunningFor = null; asrUI(false); toast('음성 준비 실패: ' + friendlyError(e)); return; }
  const audioLen = clip.channels[0].length; // 인식 중 편집되면 결과를 버리기 위해
  clip.segments = [];
  renderTranscript();
  const live = document.createElement('li'); live.className = 'live'; live.textContent = '받아 적는 중…';
  segList.append(live);

  asrWorker = new Worker('asr-worker.js', { type: 'module' });
  const myWorker = asrWorker;
  asrWorker.onmessage = (e) => {
    if (myWorker !== asrWorker) return;
    const m = e.data;
    if (m.type === 'load') asrUI(true, (autoLabel ? `[자동: ${autoLabel}] ` : '') + m.text, m.progress * 0.25);
    else if (m.type === 'device') { asrDevice = m.label; }
    else if (m.type === 'segments') {
      if (clip.channels[0].length !== audioLen) return;
      clip.segments.push(...m.segments.map((s) => ({ id: uid(), start: s.start, end: s.end, text: s.text })));
      asrUI(true, `받아 적는 중… ${Math.round(m.progress * 100)}%${asrDevice ? ' · ' + asrDevice : ''}`, 0.25 + m.progress * 0.75);
      if (cur === clip) { renderTranscript(); segList.append(live); draw(); }
    } else if (m.type === 'done') {
      asrWorker.terminate(); asrWorker = null; asrRunningFor = null;
      asrUI(false);
      if (clip.channels[0].length !== audioLen) { clip.segments = null; toast('인식 중 음성이 바뀌어서 결과를 버렸어요. 다시 해 주세요.'); }
      else if (!clip.segments.length) { clip.segments = null; toast('알아들을 수 있는 말을 찾지 못했어요'); }
      else toast(`문장 ${clip.segments.length}개를 받아 적었어요`);
      persist(clip);
      if (cur === clip) { renderTranscript(); draw(); }
    } else if (m.type === 'error') {
      asrWorker.terminate(); asrWorker = null; asrRunningFor = null; clip.segments = null;
      asrUI(false);
      if (cur === clip) renderTranscript();
      alert('음성 인식 실패: ' + (/fetch|network|Failed to load/i.test(m.message)
        ? '모델을 내려받지 못했어요. 인터넷 연결을 확인해 주세요.'
        : /memory|allocat|OrtRun|out of|Aborted|RangeError/i.test(m.message) ? '이 기기의 메모리로는 이 모델을 돌리기 어려워요. 정확도를 ‘정확’이나 ‘보통’으로 낮춰 다시 해 주세요.'
        : friendlyError(new Error(m.message))));
    }
  };
  asrWorker.onerror = (e) => { if (myWorker === asrWorker) asrWorker.onmessage({ data: { type: 'error', message: e.message || '작업자 오류' } }); };
  asrWorker.postMessage({ audio: audio16, lang, model }, [audio16.buffer]);
}

/* ============================== 저장 시트 ============================== */
function openSheet() {
  $('#sheet').hidden = false; $('#sheetOut').innerHTML = '';
  const hasText = !!(cur.segments && cur.segments.some((s) => !s.muted));
  $$('#textExports .exp').forEach((b) => { b.disabled = !hasText; });
  $('#textHint').hidden = hasText;
  history.pushState({ sheet: true }, '');
}
function closeSheet() { $('#sheet').hidden = true; }
$('#edExport').addEventListener('click', () => { stop(); openSheet(); });
$('#sheetClose').addEventListener('click', () => history.back());
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') history.back(); });

$$('.exp').forEach((b) => b.addEventListener('click', async () => {
  const kind = b.dataset.exp, out = $('#sheetOut');
  const segs = (cur.segments || []).filter((s) => !s.muted && s.text.trim());
  if (kind === 'trace') { openTraceSheet(); return; }
  if (kind === 'gdoc') {
    if (!Drive.ready()) { openDriveSettings('먼저 구글 드라이브를 연결해 주세요'); return; }
    const prep = Drive.prepare();                    // 로그인 창은 클릭 직후에 열어야 함
    const text = segs.map((s) => s.text.trim()).join('\n');
    out.innerHTML = '<div class="out-file"><div class="status">구글 문서를 만드는 중…</div><div class="acts"></div></div>';
    b.disabled = true;
    try {
      await prep;
      const r = await Drive.doc(cur.name, text);
      driveDone(out, r, '구글 문서');
    } catch (e) { driveFail(out, e); }
    b.disabled = false;
    return;
  }
  if (kind === 'copy') {
    const text = segs.map((s) => s.text.trim()).join('\n');
    try { await navigator.clipboard.writeText(text); toast('텍스트를 복사했어요'); }
    catch (_) { out.innerHTML = '<div class="out-file"><div class="status">아래 글을 길게 눌러 복사하세요</div><textarea style="width:100%;height:160px"></textarea></div>'; $('textarea', out).value = text; }
    return;
  }
  if (kind === 'vtt' || kind === 'srt' || kind === 'txt') {
    const text = kind === 'txt' ? segs.map((s) => s.text.trim()).join('\n') + '\n' : toSubtitle(segs, kind);
    const mime = kind === 'vtt' ? 'text/vtt' : 'text/plain';
    showOutput(new Blob([text], { type: mime + ';charset=utf-8' }), `${cur.name}.${kind}`, false);
    return;
  }
  const opt = EXPORTS[kind];
  $$('.exp').forEach((x) => { x.disabled = true; });
  out.innerHTML = '<div class="out-file"><div class="bar"><i></i></div><div class="status">만드는 중…</div></div>';
  try {
    const ch = opt.mono ? [mixMono(cur.channels)] : cur.channels;
    let blob;
    if (opt.ext === 'wav') blob = encodeWav(ch, cur.sampleRate);
    else blob = await encodeMp3(ch, cur.sampleRate, opt.kbps, (p) => {
      const i = $('.bar i', out); if (i) i.style.width = Math.round(p * 100) + '%';
      const s = $('.status', out); if (s) s.textContent = `MP3 만드는 중… ${Math.round(p * 100)}%`;
    });
    showOutput(blob, `${cur.name}.${opt.ext}`, true);
  } catch (e) {
    out.innerHTML = '<div class="out-file"><div class="status err"></div></div>';
    $('.status', out).textContent = '만들지 못했어요: ' + friendlyError(e);
  }
  openSheetButtons();
}));
function openSheetButtons() {
  const hasText = !!(cur.segments && cur.segments.some((s) => !s.muted));
  $$('.exp').forEach((x) => { x.disabled = x.closest('#textExports') ? !hasText : false; });
}
function showOutput(blob, name, isAudio) {
  const out = $('#sheetOut'), url = URL.createObjectURL(blob);
  out.innerHTML = `<div class="out-file"><div class="status ok"></div>${isAudio ? '<audio controls preload="metadata"></audio>' : ''}<div class="acts"></div></div>`;
  $('.status', out).textContent = `완료! ${name} · ${fmtSize(blob.size)}`;
  if (isAudio) $('audio', out).src = url;
  const a = document.createElement('a');
  a.className = 'btn primary'; a.href = url; a.download = name; iconLabel(a, 'save', '파일 저장');
  $('.acts', out).append(a);
  // 공유: 휴대폰 공유 창 (카톡·파일에 저장·드라이브 앱 등)
  const type = (blob.type || 'application/octet-stream').split(';')[0];
  const ext = (name.split('.').pop() || '').toLowerCase();
  const file = new File([blob], name, { type });
  // 크롬은 정해진 확장자만 파일 공유를 허용 → 자막(vtt·srt)은 글자로 공유
  const SHAREABLE = ['mp3', 'wav', 'm4a', 'ogg', 'oga', 'opus', 'flac', 'weba', 'txt', 'text', 'csv'];
  let canFile = false;
  try { canFile = SHAREABLE.includes(ext) && !!navigator.canShare && navigator.canShare({ files: [file] }); } catch (_) {}
  const asText = !isAudio && !canFile && !!navigator.share;
  let textCache = '';
  if (!isAudio) blob.text().then((t) => { textCache = t; });
  // PC(윈도우·맥)의 공유 창은 보낼 곳이 적어 헷갈리므로 휴대폰·태블릿에서만 표시
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (isMobile && (canFile || asText)) {
    const s = document.createElement('button'); s.className = 'btn ghost'; iconLabel(s, 'share', canFile ? '공유/저장' : '글로 공유');
    s.addEventListener('click', async () => {
      try {
        if (canFile) await navigator.share({ files: [file] });
        else await navigator.share({ title: name, text: textCache });
      } catch (e) {
        if (e.name === 'AbortError') return;
        console.warn('share', e);
        toast(`공유하지 못했어요 (${e.name || '오류'}). ‘파일 저장’을 이용해 주세요.`);
      }
    });
    $('.acts', out).append(s);
  }
  const up = document.createElement('button'); up.className = 'btn ghost'; iconLabel(up, 'drive', '드라이브');
  up.addEventListener('click', async () => {
    if (!Drive.ready()) { openDriveSettings('먼저 구글 드라이브를 연결해 주세요'); return; }
    const prep = Drive.prepare();
    up.disabled = true; up.textContent = '올리는 중…';
    const st = $('.status', out); st.className = 'status'; st.textContent = `드라이브에 올리는 중… (${fmtSize(blob.size)})`;
    try {
      await prep;
      const r = await Drive.upload(blob, name);
      up.remove(); driveDone(out, r, name);
    } catch (e) { up.disabled = false; iconLabel(up, 'drive', '다시 올리기'); driveFail(out, e); }
  });
  $('.acts', out).append(up);
}

/* ============================== 구글 드라이브 (구글 로그인 · drive.file) ============================== */
const CFG = window.AE_CONFIG || {};
const G_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const G_FOLDER = '리프트 보이스';
function loadScript(src) {
  return new Promise((res, rej) => {
    if ($(`script[src="${src}"]`)) { const t = setInterval(() => { if (window.google?.accounts || window.gapi) { clearInterval(t); res(); } }, 50); setTimeout(() => { clearInterval(t); res(); }, 8000); return; }
    const el = document.createElement('script'); el.src = src; el.async = true; el.onload = () => res(); el.onerror = () => rej(new Error('GIS_LOAD')); document.head.append(el);
  });
}
const GDrive = {
  enabled: !!CFG.googleClientId,
  canPick: !!(CFG.googleClientId && CFG.googleApiKey && CFG.googleAppId),
  client: null, token: null, exp: 0, pending: null,
  get email() { return pref('gEmail') || ''; },
  init() {
    if (!this.enabled) return;
    loadScript('https://accounts.google.com/gsi/client').then(() => {
      this.client = google.accounts.oauth2.initTokenClient({
        client_id: CFG.googleClientId, scope: G_SCOPE,
        callback: (r) => this._done(r),
        error_callback: (e) => this._fail(e && e.type === 'popup_closed' ? 'POPUP_CLOSED' : e && e.type === 'popup_failed_to_open' ? 'POPUP_BLOCKED' : (e && (e.message || e.type)) || 'AUTH'),
      });
    }).catch(() => {});
  },
  // 반드시 클릭 직후(await 전에) 호출해야 팝업이 막히지 않음
  getToken(selectAccount) {
    if (!selectAccount && this.token && Date.now() < this.exp - 60000) return Promise.resolve(this.token);
    if (!this.client) return Promise.reject(new Error(navigator.onLine === false ? 'OFFLINE' : 'GIS_NOT_READY'));
    if (this.pending) this.pending.rej(new Error('POPUP_CLOSED'));
    return new Promise((res, rej) => {
      this.pending = { res, rej };
      const opt = { prompt: selectAccount ? 'select_account' : '' };
      if (!selectAccount && this.email) opt.login_hint = this.email;
      this.client.requestAccessToken(opt);
    });
  },
  _done(r) {
    const p = this.pending; this.pending = null;
    if (r.error) { p && p.rej(new Error(r.error)); return; }
    if (google.accounts.oauth2.hasGrantedAllScopes && !google.accounts.oauth2.hasGrantedAllScopes(r, G_SCOPE)) { p && p.rej(new Error('access_denied')); return; }
    this.token = r.access_token; this.exp = Date.now() + (Number(r.expires_in) || 3600) * 1000;
    p && p.res(this.token);
  },
  _fail(code) { const p = this.pending; this.pending = null; p && p.rej(new Error(code)); },
  async api(path, opts = {}) {
    const t = await this.getToken();
    const res = await fetch('https://www.googleapis.com/' + path, { ...opts, headers: { Authorization: 'Bearer ' + t, ...(opts.headers || {}) } });
    if (res.status === 401) { this.token = null; throw new Error('AUTH_EXPIRED'); }
    if (!res.ok) { let m = 'HTTP ' + res.status; try { m = (await res.json()).error.message || m; } catch (_) {} throw new Error(m); }
    return res;
  },
  async signIn() {
    await this.getToken(true);
    const u = (await (await this.api('drive/v3/about?fields=user(displayName,emailAddress,photoLink)')).json()).user;
    if (u.emailAddress !== this.email) { pref('gFolderId', ''); pref('gFolderName', ''); }
    pref('gEmail', u.emailAddress); pref('gName', u.displayName || ''); pref('gPhoto', u.photoLink || '');
    return u;
  },
  signOut() {
    try { if (this.token && window.google?.accounts) google.accounts.oauth2.revoke(this.token, () => {}); } catch (_) {}
    this.token = null; ['gEmail', 'gName', 'gPhoto', 'gFolderId', 'gFolderName'].forEach((k) => pref(k, ''));
  },
  async folder() {
    const id = pref('gFolderId');
    if (id) {
      try {
        const f = await (await this.api(`drive/v3/files/${id}?fields=id,name,trashed,webViewLink&supportsAllDrives=true`)).json();
        if (!f.trashed) { pref('gFolderName', f.name); return { id: f.id, name: f.name, url: f.webViewLink }; }
      } catch (e) { if (!/not ?found/i.test(e.message)) throw e; }
    }
    const q = encodeURIComponent(`name='${G_FOLDER}' and mimeType='application/vnd.google-apps.folder' and trashed=false`);
    const list = await (await this.api(`drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,webViewLink)`)).json();
    let f = list.files && list.files[0];
    if (!f) f = await (await this.api('drive/v3/files?fields=id,name,webViewLink', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: G_FOLDER, mimeType: 'application/vnd.google-apps.folder' }) })).json();
    pref('gFolderId', f.id); pref('gFolderName', f.name);
    return { id: f.id, name: f.name, url: f.webViewLink };
  },
  async upload(blob, name, asDoc, folder) {
    const fo = folder || await this.folder();
    const type = (blob.type || 'application/octet-stream').split(';')[0];
    const meta = { name: asDoc ? name : name, parents: [fo.id] };
    if (asDoc) meta.mimeType = 'application/vnd.google-apps.document';
    const q = 'fields=id,name,webViewLink&supportsAllDrives=true';
    let file;
    const init = await this.api(`upload/drive/v3/files?uploadType=resumable&${q}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': type }, body: JSON.stringify(meta),
    });
    const loc = init.headers.get('Location');
    if (loc) {
      const res = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': type }, body: blob });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      file = await res.json();
    } else {                                          // Location을 못 읽으면 한 번에 올리기
      const bd = 'aeb' + Math.random().toString(36).slice(2);
      const body = new Blob([`--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${bd}\r\nContent-Type: ${type}\r\n\r\n`, blob, `\r\n--${bd}--`]);
      file = await (await this.api(`upload/drive/v3/files?uploadType=multipart&${q}`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${bd}` }, body })).json();
    }
    return { url: file.webViewLink || `https://drive.google.com/file/d/${file.id}/view`, folder: fo.name, folderUrl: fo.url };
  },
  // 드라이브에서 동영상·음성 고르기 (고른 파일만 이 앱이 읽을 수 있음: drive.file)
  async pickMedia() {
    const t = await this.getToken();
    await loadScript('https://apis.google.com/js/api.js');
    await new Promise((r) => gapi.load('picker', r));
    const MT = ['video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/3gpp', 'video/x-msvideo', 'video/x-m4v', 'video/mpeg',
      'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/aac', 'audio/wav', 'audio/x-wav', 'audio/wave', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/amr', 'audio/3gpp'].join(',');
    return new Promise((res) => {
      const mine = new google.picker.DocsView(google.picker.ViewId.DOCS).setMimeTypes(MT).setIncludeFolders(true).setOwnedByMe(true).setLabel('내 드라이브');
      const shared = new google.picker.DocsView(google.picker.ViewId.DOCS).setMimeTypes(MT).setOwnedByMe(false).setLabel('공유 문서함');
      const recent = new google.picker.DocsView(google.picker.ViewId.RECENTLY_PICKED).setLabel('최근 고른 파일');
      new google.picker.PickerBuilder()
        .addView(mine).addView(shared).addView(recent)
        .enableFeature(google.picker.Feature.MULTISELECT_ENABLED)
        .setOAuthToken(t).setDeveloperKey(CFG.googleApiKey).setAppId(CFG.googleAppId)
        .setLocale('ko').setTitle('동영상이나 음성 파일을 고르세요 (여러 개 가능)')
        .setCallback((d) => {
          if (d.action === google.picker.Action.PICKED) res(d.docs.map((f) => ({ id: f.id, name: f.name, type: f.mimeType, size: Number(f.sizeBytes) || 0, time: f.lastEditedUtc || null })));
          else if (d.action === google.picker.Action.CANCEL) res([]);
        }).build().setVisible(true);
    });
  },
  // 파일 내려받기 (진행률 표시)
  async download(f, onProgress) {
    const res = await this.api(`drive/v3/files/${f.id}?alt=media&supportsAllDrives=true`);
    const total = Number(res.headers.get('content-length')) || f.size || 0;
    const rd = res.body && res.body.getReader ? res.body.getReader() : null;
    let blob;
    if (!rd) blob = await res.blob();
    else {
      const parts = []; let got = 0;
      for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; if (total && onProgress) onProgress(Math.min(1, got / total)); }
      blob = new Blob(parts);
    }
    return new File([blob], f.name, { type: f.type || res.headers.get('content-type') || '', lastModified: f.time || Date.now() });
  },
  async pickFolder() {
    const t = await this.getToken();
    await loadScript('https://apis.google.com/js/api.js');
    await new Promise((r) => gapi.load('picker', r));
    return new Promise((res) => {
      const view = new google.picker.DocsView(google.picker.ViewId.FOLDERS)
        .setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes('application/vnd.google-apps.folder');
      new google.picker.PickerBuilder()
        .addView(view).setOAuthToken(t).setDeveloperKey(CFG.googleApiKey).setAppId(CFG.googleAppId)
        .setLocale('ko').setTitle('저장할 폴더를 고르세요')
        .setCallback((d) => {
          if (d.action === google.picker.Action.PICKED) { const f = d.docs[0]; pref('gFolderId', f.id); pref('gFolderName', f.name); res(f); }
          else if (d.action === google.picker.Action.CANCEL) res(null);
        }).build().setVisible(true);
    });
  },
};

/* 저장 창에서 쓰는 드라이브 기능 */
const Drive = {
  mode() { return GDrive.enabled && GDrive.email ? 'google' : null; },
  ready() { return !!this.mode(); },
  prepare() { return GDrive.getToken(); },
  upload(blob, name) { return GDrive.upload(blob, name); },
  doc(name, text) { return GDrive.upload(new Blob([text], { type: 'text/plain' }), name, true); },
  folderName() { return pref('gFolderName') || G_FOLDER; },
};

function driveError(e) {
  const m = String(e && e.message || e);
  if (m === 'POPUP_CLOSED') return '로그인 창이 닫혔어요. 다시 눌러 주세요.';
  if (m === 'POPUP_BLOCKED') return '로그인 팝업이 차단됐어요. 브라우저에서 이 사이트의 팝업을 허용해 주세요.';
  if (m === 'AUTH_EXPIRED') return '로그인이 만료됐어요. 한 번 더 눌러 주세요.';
  if (m === 'access_denied') return '드라이브 권한을 허용해야 올릴 수 있어요. 다시 로그인할 때 체크 표시를 켜 주세요.';
  if (m === 'GIS_NOT_READY' || m === 'GIS_LOAD') return '구글 로그인을 불러오는 중이에요. 인터넷 연결을 확인하고 잠시 후 다시 눌러 주세요.';
  if (m === 'OFFLINE') return '인터넷에 연결되어 있지 않아요.';
  if (/admin|policy|org_internal|disallowed/i.test(m)) return '이 구글 계정은 관리자 설정으로 외부 앱 연결이 막혀 있어요. 개인 Gmail 계정으로 로그인하거나 ‘파일 저장’을 이용해 주세요.';
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) return '구글 드라이브에 연결하지 못했어요. 인터넷 연결을 확인해 주세요.';
  return m;
}
function driveDone(out, r, label) {
  const st = $('.status', out); st.className = 'status ok';
  st.innerHTML = `${ICON('drive')}드라이브 “${escapeHtml(r.folder)}” 폴더에 저장했어요`;
  const acts = $('.acts', out);
  const a = document.createElement('a'); a.className = 'btn ghost'; a.href = r.url; a.target = '_blank'; a.rel = 'noopener';
  if (label === '구글 문서') iconLabel(a, 'docs', '문서 열기'); else iconLabel(a, 'drive', '드라이브에서 보기');
  acts.append(a);
  // 구글 클래스룸 공유: 클래스룸 창에서 수업·게시 형태(공지/과제/자료)를 고름
  const cr = document.createElement('a'); cr.className = 'btn ghost';
  cr.href = 'https://classroom.google.com/share?url=' + encodeURIComponent(r.url) + '&title=' + encodeURIComponent(label === '구글 문서' ? cur.name : label);
  cr.target = '_blank'; cr.rel = 'noopener'; iconLabel(cr, 'classroom', '클래스룸에 공유');
  acts.append(cr);
}
function driveFail(out, e) {
  const st = $('.status', out); st.className = 'status err'; st.textContent = '드라이브 저장 실패: ' + driveError(e);
}
function updateDriveCard() {
  const m = Drive.mode();
  $('#driveCardStatus').textContent = m === 'google' ? `연결됨 · ${GDrive.email} · “${Drive.folderName()}” 폴더`
    : '구글 계정으로 로그인하면 드라이브·클래스룸에 바로 올려요';
  $('#driveCard').classList.toggle('on', !!m);
  renderGoogle();
}
function renderGoogle() {
  const inn = GDrive.enabled && !!GDrive.email;
  $('#gOut').hidden = inn; $('#gIn').hidden = !inn;
  if (inn) {
    $('#gName').textContent = pref('gName') || GDrive.email; $('#gEmail').textContent = GDrive.email;
    $('#gFolder').textContent = `“${Drive.folderName()}”`;
    $('#gPick').hidden = !GDrive.canPick;
    const ph = pref('gPhoto'), av = $('#gAvatar');
    av.textContent = ph ? '' : (pref('gName') || GDrive.email).slice(0, 1).toUpperCase();
    av.style.backgroundImage = ph ? `url("${ph}")` : '';
  }
}
function openDriveSettings(msg) {
  const st = $('#gStatus');
  st.className = 'status' + (msg ? ' err' : ''); st.textContent = msg || (GDrive.enabled ? '' : '구글 로그인 설정(config.js)이 비어 있어요.');
  renderGoogle();
  $('#driveSheet').hidden = false;
  history.pushState({ drive: true }, '');
}
$('#gSignIn').addEventListener('click', async () => {
  const st = $('#gStatus');
  const pr = GDrive.signIn();                         // 클릭 직후 로그인 창
  st.className = 'status'; st.textContent = '구글 로그인 창에서 계정을 고르고 권한을 허용해 주세요…';
  try {
    const u = await pr;
    st.textContent = '드라이브 폴더 확인 중…';
    const fo = await GDrive.folder();
    st.className = 'status ok'; st.textContent = `연결됐어요! ${u.emailAddress} 드라이브의 “${fo.name}” 폴더에 저장돼요.`;
  } catch (e) { st.className = 'status err'; st.textContent = driveError(e); }
  updateDriveCard();
});
$('#gSignOut').addEventListener('click', () => {
  GDrive.signOut(); updateDriveCard();
  $('#gStatus').className = 'status'; $('#gStatus').textContent = '로그아웃했어요. (드라이브에 올린 파일은 그대로예요)';
});
$('#gPick').addEventListener('click', async () => {
  const st = $('#gStatus');
  const pr = GDrive.pickFolder();
  try {
    const f = await pr;
    if (f) { st.className = 'status ok'; st.textContent = `이제 “${f.name}” 폴더에 저장돼요.`; }
  } catch (e) { st.className = 'status err'; st.textContent = driveError(e); }
  updateDriveCard();
});
GDrive.init();
$('#pickDrive').hidden = !GDrive.enabled;
$('#pickDrive').addEventListener('click', async () => {
  const pr = GDrive.pickMedia();                      // 클릭 직후 로그인 창을 띄워야 막히지 않음
  try {
    const docs = await pr;
    if (!docs.length) return;
    if (!GDrive.email) GDrive.signIn().then(updateDriveCard).catch(() => {});
    const big = docs.filter((d) => d.size > 1.5 * 1024 ** 3);
    if (big.length && !confirm(`${big.map((d) => d.name).join(', ')}\n\n1.5GB가 넘는 큰 파일이 있어요. 내려받는 데 오래 걸리고 휴대폰에서는 멈출 수 있어요. 계속할까요?`)) return;
    addFiles(docs.map((d) => ({ name: d.name, load: (p) => GDrive.download(d, p) })));
    toast(`드라이브에서 ${docs.length}개를 가져오고 있어요`);
  } catch (e) { toast(driveError(e)); }
});
$('#driveCard').addEventListener('click', () => openDriveSettings());
$('#sheetDrive').addEventListener('click', () => openDriveSettings());
$('#driveClose').addEventListener('click', () => history.back());
$('#driveSheet').addEventListener('click', (e) => { if (e.target.id === 'driveSheet') history.back(); });
updateDriveCard();
updateDriveCard();

/* ============================== Google 드라이브로 제출 (학생 정보 + 원본 음성) ============================== */
const TRACE_ROOT = '구술평가 제출';
const safeName = (s) => String(s || '').trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_');
const pad2 = (n) => String(n).padStart(2, '0');
function stamp(d) { return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`; }
function traceInfo() {
  const v = (id) => $(id).value.trim();
  const task = v('#trTask'), g = v('#trGrade'), c = v('#trClass'), no = v('#trNo'), name = v('#trName');
  const sid = g && c && no ? `${g}${pad2(c)}${pad2(no)}` : '';
  const when = cur.source && cur.source.lastModified ? new Date(cur.source.lastModified) : new Date(cur.created || Date.now());
  const base = [safeName(task) || '과제', sid || '학번', safeName(name) || '이름', stamp(when)].join('_');
  return { task, grade: g, cls: c, no, name, sid, when, base };
}
function updateTracePreview() {
  const i = traceInfo();
  $('#trFile').textContent = i.base + '.mp3';
  $('#trPath').textContent = `내 드라이브 › ${TRACE_ROOT} › ${i.task || '과제 코드'}`;
}
function openTraceSheet() {
  $('#trTask').value = pref('trTask') || ''; $('#trGrade').value = pref('trGrade') || ''; $('#trClass').value = pref('trClass') || '';
  const prev = cur.trace || {};
  $('#trNo').value = prev.no || ''; $('#trName').value = prev.name || '';
  $('#trEdited').hidden = !(cur.editLog && cur.editLog.length);
  $('#trStatus').textContent = ''; $('#trStatus').className = 'status'; $('#trOut').innerHTML = '';
  updateTracePreview();
  $('#traceSheet').hidden = false;
  history.pushState({ trace: true }, '');
}
['#trTask', '#trGrade', '#trClass', '#trNo', '#trName'].forEach((id) => $(id).addEventListener('input', updateTracePreview));
$('#traceClose').addEventListener('click', () => history.back());
$('#traceSheet').addEventListener('click', (e) => { if (e.target.id === 'traceSheet') history.back(); });
async function sha256Hex(blob) {
  if (!(window.crypto && crypto.subtle)) return null;      // 보안 연결(https)이 아니면 계산 불가 → 기록만 비움
  const h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
// 드라이브에서 폴더 찾기(이 앱이 만든 폴더) → 없으면 만들기
async function ensureFolder(name, parentId) {
  const esc = name.replace(/'/g, "\\'");
  const q = encodeURIComponent(`name='${esc}' and mimeType='application/vnd.google-apps.folder' and trashed=false and '${parentId}' in parents`);
  const list = await (await GDrive.api(`drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,webViewLink)`)).json();
  if (list.files && list.files[0]) return list.files[0];
  return (await GDrive.api('drive/v3/files?fields=id,name,webViewLink', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }) })).json();
}
$('#trSubmit').addEventListener('click', async () => {
  const i = traceInfo(), st = $('#trStatus'), btn = $('#trSubmit');
  const fail = (m) => { st.className = 'status err'; st.textContent = m; };
  if (!i.task) return fail('과제 코드를 입력해 주세요.');
  if (!i.grade || !i.cls || !i.no) return fail('학년·반·번호를 입력해 주세요.');
  if (!i.name) return fail('학생 이름을 입력해 주세요.');
  if (!Drive.ready()) { openDriveSettings('드라이브로 제출하려면 구글 로그인이 필요해요'); return; }
  const prep = Drive.prepare();                       // 로그인 창은 클릭 직후
  pref('trTask', i.task); pref('trGrade', i.grade); pref('trClass', i.cls);
  btn.disabled = true; $('#trOut').innerHTML = '';
  try {
    await prep;
    st.className = 'status'; st.textContent = '음성 파일 만드는 중… 0%';
    const mp3 = await encodeMp3([mixMono(cur.channels)], cur.sampleRate, 64, (p) => { st.textContent = `음성 파일 만드는 중… ${Math.round(p * 100)}%`; });
    st.textContent = '원본 확인값 계산 중…';
    const hash = await sha256Hex(mp3);
    st.textContent = '드라이브 폴더 준비 중…';
    const root = await ensureFolder(TRACE_ROOT, 'root');
    const folder = await ensureFolder(i.task, root.id);
    const fo = { id: folder.id, name: folder.name, url: folder.webViewLink };
    st.textContent = `드라이브로 올리는 중… (${fmtSize(mp3.size)})`;
    const audio = await GDrive.upload(new File([mp3], i.base + '.mp3', { type: 'audio/mpeg' }), i.base + '.mp3', false, fo);
    const info = {
      app: 'Lift Voice (리프트 보이스)', format: 'liftvoice-submission/1',
      task: i.task, student: { grade: +i.grade, class: +i.cls, number: +i.no, id: i.sid, name: i.name },
      audio: { file: i.base + '.mp3', url: audio.url, mime: 'audio/mpeg', bitrateKbps: 64, channels: 1, sampleRate: cur.sampleRate,
        durationSec: +duration(cur).toFixed(2), sizeBytes: mp3.size, sha256: hash },
      source: { file: (cur.source && cur.source.name) || cur.name, recordedAt: i.when.toISOString(), sizeBytes: (cur.source && cur.source.size) || null },
      edited: !!(cur.editLog && cur.editLog.length), editLog: cur.editLog || [],
      submittedAt: new Date().toISOString(),
    };
    await GDrive.upload(new File([JSON.stringify(info, null, 2)], i.base + '.json', { type: 'application/json' }), i.base + '.json', false, fo);
    cur.trace = { no: i.no, name: i.name, task: i.task, at: info.submittedAt, url: audio.url, folderUrl: fo.url };
    persistSoon(cur);
    st.className = 'status ok'; st.textContent = `제출 완료! ${TRACE_ROOT} › ${i.task} 폴더에 올렸어요.`;
    const a1 = document.createElement('a'); a1.className = 'btn ghost'; a1.href = fo.url; a1.target = '_blank'; a1.rel = 'noopener'; iconLabel(a1, 'drive', '폴더 열기');
    const a2 = document.createElement('button'); a2.className = 'btn ghost'; a2.textContent = '다음 학생'; a2.addEventListener('click', () => history.back());
    $('#trOut').append(a1, a2);
    toast(`${i.name} 학생 음성을 드라이브에 제출했어요`);
  } catch (e) { console.error(e); fail('제출 실패: ' + driveError(e)); }
  btn.disabled = false;
});

function toSubtitle(segs, kind) {
  const ts = (t) => {
    const ms = Math.round(t * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    const p = (n, l = 2) => String(n).padStart(l, '0');
    return `${p(h)}:${p(m)}:${p(s)}${kind === 'srt' ? ',' : '.'}${p(ms % 1000, 3)}`;
  };
  const body = segs.map((s, i) => `${i + 1}\n${ts(s.start)} --> ${ts(s.end)}\n${s.text.trim()}\n`).join('\n');
  return (kind === 'vtt' ? 'WEBVTT\n\n' : '') + body;
}

/* ============================== 시작 ============================== */
async function loadShared() {
  const params = new URLSearchParams(location.search);
  if (!params.has('shared') || !('caches' in window)) return;
  history.replaceState(null, '', location.pathname);
  const cache = await caches.open('shared-files');
  const files = [];
  for (const r of await cache.keys()) {
    const res = await cache.match(r);
    const name = decodeURIComponent(res.headers.get('X-File-Name') || 'video.mp4');
    files.push(new File([await res.blob()], name, { type: res.headers.get('Content-Type') || 'video/mp4' }));
    await cache.delete(r);
  }
  if (files.length) addFiles(files);
}
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; $('#install').hidden = false; });
$('#install').addEventListener('click', async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt(); await deferredInstall.userChoice; deferredInstall = null; $('#install').hidden = true;
});
window.addEventListener('appinstalled', () => { $('#install').hidden = true; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

(async () => {
  try { clips = (await DB.all()).sort((a, b) => b.created - a.created); } catch (e) { console.warn(e); }
  renderLibrary();
  loadShared().catch((e) => console.error(e));
})();

/* ============================== PC 편의 기능 ============================== */
// 1) 파일 끌어다 놓기
const dropZone = $('#dropOverlay');
let dragDepth = 0;
const isFileDrag = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => { if (!isFileDrag(e)) return; e.preventDefault(); dragDepth++; dropZone.hidden = false; });
window.addEventListener('dragover', (e) => { if (isFileDrag(e)) e.preventDefault(); });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; dropZone.hidden = true; } });
window.addEventListener('drop', (e) => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); dragDepth = 0; dropZone.hidden = true;
  const files = [...e.dataTransfer.files].filter((f) => /^(video|audio)\//.test(f.type) || /\.(mp4|mov|m4v|webm|mkv|avi|3gp|mp3|m4a|wav|aac|ogg|flac)$/i.test(f.name));
  if (!files.length) { toast('동영상이나 음성 파일만 넣을 수 있어요'); return; }
  if (!$('#editor').hidden) toast(`${files.length}개 파일을 목록에 추가하고 있어요`);
  addFiles(files);
});

// 2) 설치한 PC 앱에서 '연결 프로그램 → 리프트보이스'로 연 파일 받기
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    if (!params.files || !params.files.length) return;
    const files = await Promise.all(params.files.map((h) => h.getFile()));
    addFiles(files);
  });
}

// 3) 단축키
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') {
    if (!$('#impSheet').hidden || !$('#driveSheet').hidden || !$('#traceSheet').hidden || !$('#sheet').hidden) { history.back(); return; }
    if (typing) { t.blur(); return; }
    if (sel) { sel = null; updateSelUI(); draw(); }
    return;
  }
  if ($('#editor').hidden || !$('#sheet').hidden) return;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); stop(); openSheet(); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); $('#edUndo').click(); return; }
  if (mod) return;
  const op = (name) => { const b = $(`.op[data-op=${name}]`); if (!b.disabled) b.click(); };
  switch (e.key) {
    case ' ': e.preventDefault(); $('#edPlay').click(); break;
    case 'Delete': case 'Backspace': e.preventDefault(); op('delete'); break;
    case 'm': case 'M': op('mute'); break;
    case 'k': case 'K': op('crop'); break;
    case '+': case '=': setZoom(zoom * 2); break;
    case '-': case '_': setZoom(zoom / 2); break;
    case 'ArrowLeft': case 'ArrowRight': {
      e.preventDefault();
      const d = (e.shiftKey ? 5 : 1) * (e.key === 'ArrowLeft' ? -1 : 1);
      seek(clamp(playhead + d, 0, duration(cur)));
      break;
    }
    case 'ArrowUp': case 'ArrowDown': { // 이전/다음 문장 선택
      if (!cur.segments || !cur.segments.length) return;
      e.preventDefault();
      const segs = cur.segments;
      const dir = e.key === 'ArrowUp' ? -1 : 1;
      let i = sel ? segs.findIndex((x) => Math.abs(x.start - sel.s) < 1e-3) : -1;
      if (i >= 0) i = clamp(i + dir, 0, segs.length - 1);
      else { i = segs.findIndex((x) => playhead < x.end); if (i < 0) i = segs.length - 1; }
      const li = $(`.seg[data-i="${i}"] .t`, segList);
      sel = { s: segs[i].start, e: segs[i].end }; playhead = segs[i].start;
      updateSelUI(); revealSel(); highlightPlaying();
      if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      break;
    }
  }
});

// 테스트용 훅
window.__ae = { get clips() { return clips; }, get cur() { return cur; }, renderTranscript, draw, openEditor };
})();
