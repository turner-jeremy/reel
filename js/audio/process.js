// The processing chain: channel fixes -> trim -> fades -> loudness normalise -> true-peak limit.

import { measureLoudness } from './loudness.js';
import { truePeakDb } from './truepeak.js';
import { limitInPlace } from './limiter.js';
import { fadeIn, fadeOut } from './trim.js';

const MAX_GAIN_DB = 30;

/** Returns new channel arrays with mono/multichannel/phase/silent-side issues fixed. */
export function prepareChannels(channels, { stereo = true, channelNote = null } = {}) {
  let out;
  if (channels.length === 1) {
    out = stereo ? [channels[0].slice(), channels[0].slice()] : [channels[0].slice()];
  } else if (channels.length === 2 || !stereo) {
    out = channels.map((c) => c.slice());
  } else {
    // Simple 5.1 style downmix (L R C LFE Ls Rs); extra channels split evenly.
    const n = channels[0].length;
    const L = new Float32Array(n), R = new Float32Array(n);
    const k = Math.SQRT1_2;
    channels.forEach((ch, i) => {
      for (let j = 0; j < n; j++) {
        if (i === 0) L[j] += ch[j];
        else if (i === 1) R[j] += ch[j];
        else if (i === 3) continue;
        else if (i === 4) L[j] += k * ch[j];
        else if (i === 5) R[j] += k * ch[j];
        else { L[j] += k * ch[j]; R[j] += k * ch[j]; }
      }
    });
    out = [L, R];
  }
  if (out.length >= 2) {
    if (channelNote === 'leftSilent') out[0] = out[1].slice();
    else if (channelNote === 'rightSilent') out[1] = out[0].slice();
    else if (channelNote === 'invertRight') { const r = out[1]; for (let i = 0; i < r.length; i++) r[i] = -r[i]; }
  }
  // Remove DC offset.
  for (const ch of out) {
    let s = 0;
    for (let i = 0; i < ch.length; i++) s += ch[i];
    const m = s / Math.max(1, ch.length);
    if (Math.abs(m) > 1e-5) for (let i = 0; i < ch.length; i++) ch[i] -= m;
  }
  return out;
}

/**
 * @param {Float32Array[]} channels decoded source
 * @param {number} fs
 * @param {object} opts
 *   targetLufs, ceilingDbtp, stereo, channelNote,
 *   start, end (samples), fadeInMs, fadeOutMs
 * @param {(fraction:number)=>void} [progress]
 */
export function processTrack(channels, fs, opts, progress = () => {}) {
  const { targetLufs, ceilingDbtp } = opts;
  const prepared = prepareChannels(channels, opts);
  const n = prepared[0].length;
  const start = Math.max(0, Math.min(n, Math.round(opts.start ?? 0)));
  const end = Math.max(start, Math.min(n, Math.round(opts.end ?? n)));
  const trimmed = prepared.map((ch) => ch.slice(start, end));
  const len = end - start;
  if (len === 0) throw new Error('Nothing left after trimming.');

  fadeIn(trimmed, 0, Math.min(len, Math.round(((opts.fadeInMs ?? 10) / 1000) * fs)));
  fadeOut(trimmed, len, Math.min(len, Math.round(((opts.fadeOutMs ?? 20) / 1000) * fs)));
  progress(0.15);

  const before = measureLoudness(trimmed, fs);
  if (!Number.isFinite(before.integrated)) throw new Error('Audio is too quiet to measure.');
  let gainDb = Math.min(MAX_GAIN_DB, targetLufs - before.integrated);
  let margin = 0.1;
  let result, limitingDb = 0, after, tp;
  for (let pass = 0; pass < 4; pass++) {
    const g = Math.pow(10, gainDb / 20);
    result = trimmed.map((ch) => {
      const o = new Float32Array(ch.length);
      for (let i = 0; i < ch.length; i++) o[i] = ch[i] * g;
      return o;
    });
    limitingDb = limitInPlace(result, fs, ceilingDbtp - margin);
    progress(0.3 + pass * 0.15);
    tp = truePeakDb(result);
    if (tp > ceilingDbtp + 0.01) {
      margin += tp - ceilingDbtp + 0.05;
      continue;
    }
    after = measureLoudness(result, fs);
    const err = targetLufs - after.integrated;
    // Limiting lowers loudness a little; nudge the gain up and try again.
    if (Math.abs(err) > 0.2 && gainDb + err <= MAX_GAIN_DB && pass < 3) {
      gainDb += err;
      continue;
    }
    break;
  }
  if (tp > ceilingDbtp + 0.01) {
    // Last resort: a plain gain drop guarantees the ceiling.
    const g = Math.pow(10, (ceilingDbtp - tp - 0.05) / 20);
    for (const ch of result) for (let i = 0; i < ch.length; i++) ch[i] *= g;
    tp = truePeakDb(result);
    after = null;
  }
  if (!after) after = measureLoudness(result, fs);
  progress(1);
  return {
    channels: result,
    report: {
      inputLufs: before.integrated,
      outputLufs: after.integrated,
      outputTruePeak: tp,
      gainDb,
      limitingDb,
      duration: len / fs,
      trimmedStart: start / fs,
      trimmedEnd: (n - end) / fs,
    },
  };
}
