// Heavy audio work runs here so the page stays responsive.
import { analyzeSource } from './audio/analyze.js';
import { processTrack } from './audio/process.js';
import { encodeWav, encodeAiff } from './encode/pcm.js';
import { crc32 } from './encode/zip.js';

function waveform(channels, buckets = 1500) {
  const n = channels[0].length;
  const out = new Float32Array(buckets);
  const per = n / buckets;
  for (let b = 0; b < buckets; b++) {
    const a = Math.floor(b * per), e = Math.min(n, Math.floor((b + 1) * per));
    let m = 0;
    for (const ch of channels) for (let i = a; i < e; i++) { const v = Math.abs(ch[i]); if (v > m) m = v; }
    out[b] = m;
  }
  return out;
}

self.onmessage = (e) => {
  const { id, type } = e.data;
  try {
    if (type === 'analyze') {
      const { channels, sampleRate, probe, fileSize, thresholdDb } = e.data;
      const analysis = analyzeSource(channels, sampleRate, probe, fileSize, thresholdDb);
      const wave = waveform(channels);
      self.postMessage({ id, ok: true, analysis, wave }, [wave.buffer]);
    } else if (type === 'render') {
      const { channels, sampleRate, opts, format, bitDepth } = e.data;
      const progress = (f) => self.postMessage({ id, progress: f * 0.9 });
      const { channels: out, report } = processTrack(channels, sampleRate, opts, progress);
      const buffer = format === 'aiff' ? encodeAiff(out, sampleRate, bitDepth) : encodeWav(out, sampleRate, bitDepth);
      const crc = crc32(new Uint8Array(buffer));
      self.postMessage({ id, ok: true, buffer, crc, report }, [buffer]);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: err.message || String(err) });
  }
};
