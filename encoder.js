// MP3 인코딩 워커 (LAME / lamejs, LGPL — https://lame.sourceforge.io)
importScripts('lame.min.js');

self.onmessage = (e) => {
  const { channels, sampleRate, kbps } = e.data;
  try {
    const numCh = channels.length;
    const enc = new lamejs.Mp3Encoder(numCh, sampleRate, kbps);
    const toInt16 = (f32) => {
      const out = new Int16Array(f32.length);
      for (let i = 0; i < f32.length; i++) {
        const s = Math.max(-1, Math.min(1, f32[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      return out;
    };
    const left = toInt16(channels[0]);
    const right = numCh > 1 ? toInt16(channels[1]) : null;
    const total = left.length;
    const block = 1152;
    const parts = [];
    let lastReport = 0;
    for (let i = 0; i < total; i += block) {
      const l = left.subarray(i, i + block);
      const buf = right ? enc.encodeBuffer(l, right.subarray(i, i + block)) : enc.encodeBuffer(l);
      if (buf.length) parts.push(new Uint8Array(buf));
      const p = i / total;
      if (p - lastReport > 0.02) { lastReport = p; self.postMessage({ type: 'progress', value: p }); }
    }
    const end = enc.flush();
    if (end.length) parts.push(new Uint8Array(end));
    self.postMessage({ type: 'done', blob: new Blob(parts, { type: 'audio/mpeg' }) });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
