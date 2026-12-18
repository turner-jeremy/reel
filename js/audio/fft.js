// Minimal radix-2 FFT and an average-spectrum helper.

export function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/**
 * Average power spectrum (dB) of the mono mix of [start, end), using up to `maxFrames` frames.
 * @returns {Float64Array} dB per bin, length size/2
 */
export function averageSpectrumDb(channels, start, end, size = 4096, maxFrames = 120) {
  const bins = size / 2;
  const power = new Float64Array(bins);
  const available = end - start - size;
  if (available < 0) return null;
  const frames = Math.min(maxFrames, Math.floor(available / size) + 1);
  const hop = frames > 1 ? available / (frames - 1) : 0;
  const win = new Float64Array(size);
  for (let i = 0; i < size; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  const re = new Float64Array(size), im = new Float64Array(size);
  for (let f = 0; f < frames; f++) {
    const off = start + Math.round(f * hop);
    for (let i = 0; i < size; i++) {
      let s = 0;
      for (const ch of channels) s += ch[off + i];
      re[i] = (s / channels.length) * win[i];
      im[i] = 0;
    }
    fftInPlace(re, im);
    for (let k = 0; k < bins; k++) power[k] += re[k] * re[k] + im[k] * im[k];
  }
  const out = new Float64Array(bins);
  for (let k = 0; k < bins; k++) out[k] = 10 * Math.log10(power[k] / frames + 1e-30);
  return out;
}
