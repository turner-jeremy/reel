// Run with: npm test   (needs ffmpeg on PATH for the cross-check tests)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { measureLoudness } from '../js/audio/loudness.js';
import { truePeakDb, samplePeakDb } from '../js/audio/truepeak.js';
import { detectContent } from '../js/audio/trim.js';
import { processTrack } from '../js/audio/process.js';
import { analyzeSource } from '../js/audio/analyze.js';
import { encodeWav, encodeAiff } from '../js/encode/pcm.js';
import { buildZip, crc32 } from '../js/encode/zip.js';
import { buildFilename, titleFromFilename, uniqueNames } from '../js/naming.js';
import { probeBytes } from '../js/probe.js';

const FS = 48000;
const dir = mkdtempSync(join(tmpdir(), 'cueready-'));
let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }

function sine(freq, seconds, amp, phase = 0, fs = FS) {
  const n = Math.round(seconds * fs);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin((2 * Math.PI * freq * i) / fs + phase);
  return a;
}

// Deterministic "music-like" signal: noise bursts with a beat and silence padding.
function fakeMusic({ seconds = 12, gain = 0.5, leadSilence = 2, tailSilence = 3, seed = 1 } = {}) {
  let s = seed;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) * 2 - 1;
  const n = Math.round((leadSilence + seconds + tailSilence) * FS);
  const L = new Float32Array(n), R = new Float32Array(n);
  const a = Math.round(leadSilence * FS), b = a + Math.round(seconds * FS);
  let lp = 0;
  for (let i = a; i < b; i++) {
    const t = (i - a) / FS;
    const beat = Math.exp(-((t * 2) % 1) * 6); // kick every 0.5 s
    lp = lp * 0.9 + rnd() * 0.1;
    const v = gain * (0.6 * beat * Math.sin(2 * Math.PI * 60 * t) + 0.5 * lp * 3 + 0.15 * rnd());
    L[i] = v;
    R[i] = v * 0.8 + 0.05 * rnd() * gain;
  }
  return [L, R];
}

function ffmpegLoudness(path) {
  const res = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-']).stderr.toString();
  const I = parseFloat(res.match(/I:\s+(-?[\d.]+) LUFS/)[1]);
  const peak = parseFloat(res.match(/Peak:\s+(-?[\d.]+) dBFS/)[1]);
  return { I, peak };
}

test('1 kHz sine at -20 dBFS in both channels reads about -20 LUFS', () => {
  const s = sine(1000, 5, Math.pow(10, -20 / 20));
  const { integrated } = measureLoudness([s, s], FS);
  assert.ok(Math.abs(integrated - -20) < 0.1, `got ${integrated}`);
});

test('0 dBFS 997 Hz sine in one channel reads -3.01 LUFS (BS.1770 reference)', () => {
  const { integrated } = measureLoudness([sine(997, 5, 1)], FS);
  assert.ok(Math.abs(integrated - -3.01) < 0.05, `got ${integrated}`);
});

test('true peak finds an inter-sample peak that sample peak misses', () => {
  // fs/4 sine with 45 degree phase: samples sit at +-0.707 but the waveform reaches 1.0
  const s = sine(FS / 4, 1, 1, Math.PI / 4);
  assert.ok(Math.abs(samplePeakDb([s]) - -3.01) < 0.05);
  assert.ok(Math.abs(truePeakDb([s])) < 0.2, `got ${truePeakDb([s])}`);
});

test('silence detection finds the music between the gaps', () => {
  const ch = fakeMusic({ leadSilence: 2, tailSilence: 3, seconds: 5 });
  const { start, end } = detectContent(ch, FS, -50);
  assert.ok(Math.abs(start / FS - 2) < 0.02, `start ${start / FS}`);
  assert.ok(Math.abs(end / FS - 7) < 0.05, `end ${end / FS}`);
});

for (const [label, gain] of [['loud, peaky', 3.0], ['quiet', 0.05]]) {
  test(`processing a ${label} track hits -18 LUFS and stays under -1 dBTP`, () => {
    const ch = fakeMusic({ gain });
    const content = detectContent(ch, FS, -50);
    const { channels, report } = processTrack(ch, FS, {
      targetLufs: -18, ceilingDbtp: -1, stereo: true, start: content.start, end: content.end,
    });
    assert.ok(Math.abs(report.outputLufs - -18) < 0.3, `LUFS ${report.outputLufs}`);
    assert.ok(report.outputTruePeak <= -1.0, `TP ${report.outputTruePeak}`);
    assert.ok(Math.abs(report.duration - 12) < 0.1, `duration ${report.duration}`);
    if (hasFfmpeg) {
      const path = join(dir, `${label.replace(/\W/g, '')}.wav`);
      writeFileSync(path, Buffer.from(encodeWav(channels, FS, 24)));
      const m = ffmpegLoudness(path);
      assert.ok(Math.abs(m.I - -18) < 0.4, `ffmpeg I ${m.I}`);
      assert.ok(m.peak <= -0.9, `ffmpeg true peak ${m.peak}`);
    }
  });
}

test('mono file becomes stereo; one silent side gets copied across', () => {
  const [L] = fakeMusic({ seconds: 4 });
  const mono = processTrack([L], FS, { targetLufs: -18, ceilingDbtp: -1, stereo: true });
  assert.equal(mono.channels.length, 2);
  const silentRight = [L, new Float32Array(L.length)];
  const a = analyzeSource(silentRight, FS, { codec: 'WAV (PCM)' }, L.length * 4, -50);
  assert.equal(a.channelNote, 'rightSilent');
  const fixed = processTrack(silentRight, FS, { targetLufs: -18, ceilingDbtp: -1, stereo: true, channelNote: a.channelNote });
  assert.ok(Math.abs(fixed.channels[1][FS * 3] - fixed.channels[0][FS * 3]) < 1e-6);
});

test('quality check flags a low-bitrate MP3 and out-of-phase stereo', () => {
  const [L] = fakeMusic({ seconds: 6 });
  const R = L.map((x) => -x);
  const a = analyzeSource([L, R], FS, { codec: 'MP3' }, 96000 / 8 * (L.length / FS), -50);
  const labels = a.checks.map((c) => `${c.level}:${c.label}`);
  assert.ok(labels.includes('bad:Low-quality copy'), labels.join(', '));
  assert.ok(labels.includes('warn:Channels out of phase'), labels.join(', '));
});

test('WAV and AIFF files are readable by ffmpeg with the right format', { skip: !hasFfmpeg }, () => {
  const ch = [sine(440, 1, 0.5), sine(660, 1, 0.5)];
  for (const [ext, enc, codec] of [['wav', encodeWav, 'pcm_s24le'], ['aiff', encodeAiff, 'pcm_s24be']]) {
    const path = join(dir, `t.${ext}`);
    writeFileSync(path, Buffer.from(enc(ch, FS, 24)));
    const info = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels,duration', '-of', 'json', path]).toString();
    const s = JSON.parse(info).streams[0];
    assert.equal(s.codec_name, codec);
    assert.equal(+s.sample_rate, FS);
    assert.equal(s.channels, 2);
    assert.ok(Math.abs(+s.duration - 1) < 0.001);
    const p = probeBytes(new Uint8Array(readFileSync(path)), null, path);
    assert.equal(p.sampleRate, FS);
    assert.equal(p.bitDepth, 24);
  }
});

test('ZIP files open and pass integrity check', { skip: !hasFfmpeg }, () => {
  const a = new TextEncoder().encode('hello');
  const b = new Uint8Array(1000).map((_, i) => i % 251);
  const parts = buildZip([{ name: 'Dance Night-Year 9-Song.wav', data: a }, { name: 'b.bin', data: b, crc: crc32(b) }]);
  const path = join(dir, 't.zip');
  writeFileSync(path, Buffer.concat(parts.map((p) => Buffer.from(p))));
  const out = execFileSync('python3', ['-c', 'import sys,zipfile;z=zipfile.ZipFile(sys.argv[1]);print(z.testzip());print(z.namelist())', path]).toString();
  assert.match(out, /^None/);
  assert.match(out, /Dance Night-Year 9-Song\.wav/);
});

test('file names follow Event-Group-Title and are cleaned', () => {
  assert.equal(buildFilename({ event: 'Dance Night 2026', group: 'Year 9 Jazz', title: 'Shake It Off' }, 'wav'), 'Dance Night 2026-Year 9 Jazz-Shake It Off.wav');
  assert.equal(buildFilename({ event: '', group: 'Yr 7', title: 'A/B: "C"?' }, 'wav'), 'Yr 7-A B C.wav');
  assert.equal(titleFromFilename('y2mate.com - Taylor_Swift_Shake_It_Off_(Official Video)_320kbps.mp3'), 'Taylor Swift Shake It Off');
  assert.deepEqual(uniqueNames(['a.wav', 'A.wav', 'b.wav']), ['a.wav', 'A 2.wav', 'b.wav']);
});
