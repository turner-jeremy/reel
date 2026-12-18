// Quality checks on a decoded source file.

import { measureLoudness } from './loudness.js';
import { truePeakDb } from './truepeak.js';
import { detectContent } from './trim.js';
import { averageSpectrumDb } from './fft.js';

const db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const fmtDb = (x, unit = 'dB') => (Number.isFinite(x) ? `${x.toFixed(1)} ${unit}` : `−∞ ${unit}`);

function rms(ch, start, end) {
  let s = 0;
  for (let i = start; i < end; i++) s += ch[i] * ch[i];
  return Math.sqrt(s / Math.max(1, end - start));
}

function mean(ch) {
  let s = 0;
  for (let i = 0; i < ch.length; i++) s += ch[i];
  return s / Math.max(1, ch.length);
}

/** Counts runs of >= 3 consecutive samples at (or beyond) full scale. */
function countClipRuns(ch) {
  let runs = 0, len = 0;
  for (let i = 0; i < ch.length; i++) {
    if (Math.abs(ch[i]) >= 0.999) {
      len++;
      if (len === 3) runs++;
    } else len = 0;
  }
  return runs;
}

function correlation(a, b, start, end) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = start; i < end; i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/** Highest frequency carrying real content: where the average spectrum falls off for good. */
function estimateBandwidth(channels, fs, start, end) {
  const size = 4096;
  const spec = averageSpectrumDb(channels, start, end, size);
  if (!spec) return null;
  const binHz = fs / size;
  // Smooth across ~200 Hz to ignore individual bins.
  const r = Math.max(1, Math.round(100 / binHz));
  const smooth = new Float64Array(spec.length);
  for (let k = 0; k < spec.length; k++) {
    let s = 0, c = 0;
    for (let j = Math.max(0, k - r); j <= Math.min(spec.length - 1, k + r); j++) { s += spec[j]; c++; }
    smooth[k] = s / c;
  }
  let ref = -Infinity;
  for (let k = Math.round(200 / binHz); k < Math.round(5000 / binHz); k++) ref = Math.max(ref, smooth[k]);
  const threshold = ref - 70;
  for (let k = smooth.length - 1; k > 0; k--) {
    if (smooth[k] > threshold) return Math.min(fs / 2, (k + 1) * binHz);
  }
  return 0;
}

const LOSSY = new Set(['MP3', 'AAC', 'Vorbis', 'Opus', 'WMA', 'AC-3']);

/**
 * @param {Float32Array[]} channels decoded source (any channel count)
 * @param {number} fs decode sample rate
 * @param {object} probe header info from probe.js
 * @param {number} fileSize bytes
 * @param {number} thresholdDb silence threshold
 */
export function analyzeSource(channels, fs, probe, fileSize, thresholdDb) {
  const n = channels[0].length;
  const duration = n / fs;
  const checks = [];
  const add = (level, label, detail) => checks.push({ level, label, detail });

  const content = detectContent(channels, fs, thresholdDb);
  const silent = content.end <= content.start;
  const loudness = measureLoudness(channels, fs);
  const truePeak = truePeakDb(channels);

  // --- Format ---
  const codec = probe.codec || 'Unknown';
  const lossy = LOSSY.has(codec);
  const kbps = duration > 0 ? (fileSize * 8) / duration / 1000 : 0;
  if (lossy) {
    const rate = `(${codec}, about ${Math.round(kbps)} kbps)`;
    if (kbps < 128) add('bad', 'Low-quality copy', `This looks like a low-quality download, for example from YouTube. You can still send it, but a better copy (bought from iTunes or Apple Music, or a WAV or AIFF file) will sound much better. ${rate}`);
    else if (kbps < 192) add('warn', 'Medium-quality copy', `Fine to send. A higher-quality copy would sound a little better. ${rate}`);
    else add('ok', 'Good-quality copy', rate);
  } else if (codec !== 'Unknown') {
    add('ok', 'Top-quality copy', `${codec}${probe.bitDepth ? `, ${probe.bitDepth}-bit` : ''}${probe.sampleRate ? `, ${(probe.sampleRate / 1000).toFixed(1)} kHz` : ''}.`);
  } else {
    add('info', 'Unusual file type', 'It plays fine, so this is nothing to worry about.');
  }
  if (probe.sampleRate && probe.sampleRate < 44100) {
    add('warn', 'Lower-quality recording', `Fine to send, but it may sound less clear. (${(probe.sampleRate / 1000).toFixed(1)} kHz)`);
  }
  if (probe.bitDepth && probe.bitDepth < 16) {
    add('warn', 'Lower-quality recording', `Fine to send, but you may hear some hiss. (${probe.bitDepth}-bit)`);
  }

  if (silent) {
    add('bad', 'No sound found', "This file is silent, so it can't be sent. Check you picked the right file.");
    return { duration, channels: channels.length, loudness, truePeak, content, checks, silent };
  }

  // --- Length ---
  if (duration < 3) add('warn', 'Very short', `Only ${duration.toFixed(1)} seconds long. Is this the right file?`);
  if (duration > 15 * 60) add('info', 'Long file', `${Math.round(duration / 60)} minutes long. Is this the right file?`);

  // --- Clipping ---
  const clipRuns = channels.reduce((a, ch) => a + countClipRuns(ch), 0);
  const perMin = clipRuns / Math.max(duration / 60, 1 / 60);
  if (clipRuns > 50 && perMin > 5) add('warn', 'Distorted in places', `The recording itself crackles or distorts in places, and Reel can't fix that. You can still send it; if you can find a cleaner copy, use that instead. (${clipRuns} clipped sections)`);
  else if (clipRuns > 0) add('info', 'Tiny bit of distortion', `Probably impossible to hear. Nothing to do. (${clipRuns} clipped section${clipRuns === 1 ? '' : 's'})`);

  // --- Channels ---
  let channelNote = null;
  if (channels.length === 1) {
    add('info', 'Mono file', 'Fixed automatically: it will play from both speakers. Nothing to do.');
  } else if (channels.length >= 2) {
    const [L, R] = channels;
    const lr = db(rms(L, content.start, content.end));
    const rr = db(rms(R, content.start, content.end));
    if (lr < -70 && rr > -50) channelNote = 'leftSilent';
    else if (rr < -70 && lr > -50) channelNote = 'rightSilent';
    if (channelNote) {
      add('warn', `${channelNote === 'leftSilent' ? 'Left' : 'Right'} channel is silent`, 'Fixed automatically: it will now play from both speakers. Nothing to do.');
    } else {
      const corr = correlation(L, R, content.start, content.end);
      if (corr < -0.7) {
        channelNote = 'invertRight';
        add('warn', 'Channels out of phase', 'Left and right were cancelling each other out, which can make music vanish on some speakers. Fixed automatically. Nothing to do.');
      } else if (corr < -0.2) {
        add('warn', 'Might sound thin', 'This may sound a bit thin on some speakers. Fine to send; the sound team will check it.');
      } else if (corr > 0.9995) {
        add('info', 'Mono recording', 'Left and right are the same. Nothing to do.');
      }
    }
    if (channels.length > 2) add('info', `${channels.length}-channel file`, 'Will be mixed down to stereo.');
  }

  // --- DC offset ---
  const dc = Math.max(...channels.map((ch) => Math.abs(mean(ch))));
  if (dc > 0.005) add('info', 'Small fault removed', `Fixed automatically. Nothing to do. (DC offset ${(dc * 100).toFixed(1)} %)`);

  // --- Bandwidth ---
  const bandwidth = estimateBandwidth(channels, fs, content.start, content.end);
  if (bandwidth != null) {
    const khz = (bandwidth / 1000).toFixed(1);
    if (bandwidth < 11000) add('bad', 'Sounds muffled', `This sounds like it was recorded on a phone or taken from a video. You can still send it, but a proper copy of the song will sound much better. (nothing above ${khz} kHz)`);
    else if (bandwidth < 15500) add('warn', 'Sounds a bit dull', `Typical of a low-quality download. Fine to send; a better copy would sound brighter. (nothing above about ${khz} kHz)`);
  }

  // --- Levels ---
  if (loudness.integrated < -40) add('warn', 'Very quiet recording', `Reel will turn it up, but you may hear background hiss. Fine to send. (${fmtDb(loudness.integrated, 'LUFS')})`);
  if (loudness.range > 20) add('info', 'Big quiet and loud parts', `The quiet parts will stay much quieter than the loud parts. Nothing to do. (loudness range ${loudness.range.toFixed(0)} LU)`);

  // --- Silence ---
  const lead = content.start / fs, tail = (n - content.end) / fs;
  if (lead > 0.5 || tail > 0.5) {
    add('info', 'Silence trimmed', `${lead.toFixed(1)} seconds at the start and ${tail.toFixed(1)} seconds at the end will be cut off. Nothing to do.`);
  }

  return { duration, channels: channels.length, loudness, truePeak, content, checks, channelNote, dc, bandwidth, clipRuns, kbps, silent };
}

export function worstLevel(checks) {
  const order = ['ok', 'info', 'warn', 'bad'];
  return checks.reduce((w, c) => (order.indexOf(c.level) > order.indexOf(w) ? c.level : w), 'ok');
}
