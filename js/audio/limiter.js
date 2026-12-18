// Offline look-ahead true-peak limiter. Because the whole file is available,
// the gain curve can "see" peaks coming and ramp down smoothly beforehand.

import { truePeakEnvelope } from './truepeak.js';

/**
 * Sliding-window minimum over [i - r, i + r] (monotonic deque, O(n)).
 */
function slidingMin(x, r) {
  const n = x.length;
  const out = new Float32Array(n);
  const dq = new Int32Array(n);
  let head = 0, tail = 0;
  let next = 0; // next index to push
  for (let i = 0; i < n; i++) {
    const hi = Math.min(n - 1, i + r);
    for (; next <= hi; next++) {
      while (tail > head && x[dq[tail - 1]] >= x[next]) tail--;
      dq[tail++] = next;
    }
    while (dq[head] < i - r) head++;
    out[i] = x[dq[head]];
  }
  return out;
}

/** Centred moving average of width 2r+1 (edges use the available samples). */
function boxSmooth(x, r) {
  const n = x.length;
  const out = new Float32Array(n);
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + x[i];
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - r);
    const b = Math.min(n - 1, i + r);
    out[i] = (prefix[b + 1] - prefix[a]) / (b - a + 1);
  }
  return out;
}

/**
 * Applies limiting in place so that the (true) peak stays below `ceilingDb`.
 * @returns {number} maximum gain reduction applied, in dB (positive number)
 */
export function limitInPlace(channels, fs, ceilingDb, { lookaheadMs = 2, releaseMs = 150 } = {}) {
  const ceiling = Math.pow(10, ceilingDb / 20);
  const env = truePeakEnvelope(channels);
  const n = env.length;
  const target = new Float32Array(n);
  let needed = false;
  for (let i = 0; i < n; i++) {
    const g = env[i] > ceiling ? ceiling / env[i] : 1;
    target[i] = g;
    if (g < 1) needed = true;
  }
  if (!needed) return 0;

  const r = Math.max(1, Math.round((lookaheadMs / 1000) * fs));
  const held = slidingMin(target, r);
  // Release: let gain recover slowly, never above the held target.
  const relCoef = Math.exp(-1 / ((releaseMs / 1000) * fs));
  let g = 1;
  for (let i = 0; i < n; i++) {
    g = 1 - (1 - g) * relCoef;
    if (held[i] < g) g = held[i];
    held[i] = g;
  }
  // Smoothing over the look-ahead window keeps gain <= target at every peak
  // (each value averaged is a minimum over a window that contains the peak).
  const gain = boxSmooth(held, r);

  let minGain = 1;
  for (let i = 0; i < n; i++) if (gain[i] < minGain) minGain = gain[i];
  for (const ch of channels) {
    for (let i = 0; i < n; i++) ch[i] *= gain[i];
  }
  return -20 * Math.log10(minGain);
}
