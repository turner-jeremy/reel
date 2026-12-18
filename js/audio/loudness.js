// Loudness measurement following ITU-R BS.1770-4 / EBU R128.
// Integrated loudness (gated), loudness range (EBU Tech 3342) and
// maximum short-term loudness.

/** K-weighting biquad coefficients for any sample rate (same derivation as libebur128). */
export function kWeightingCoeffs(fs) {
  // Stage 1: high-shelf "head" filter
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / fs);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf = {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  // Stage 2: RLB high-pass
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / fs);
  a0 = 1 + K / Q + K * K;
  const highpass = {
    b0: 1,
    b1: -2,
    b2: 1,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  return { shelf, highpass };
}

/** BS.1770 channel weight. Assumes WAV channel order L R C LFE Ls Rs. */
function channelWeight(index, count) {
  if (count < 6) return 1;
  if (index === 3) return 0; // LFE
  if (index >= 4) return 1.41;
  return 1;
}

/**
 * Runs the K-weighting filter over one channel and returns the sum of
 * squares for each consecutive `step`-sample segment.
 */
function kWeightedSegmentEnergy(x, fs, step) {
  const { shelf: s, highpass: h } = kWeightingCoeffs(fs);
  const segments = Math.floor(x.length / step);
  const out = new Float64Array(segments);
  // Direct form II transposed, double precision state.
  let s1 = 0, s2 = 0, h1 = 0, h2 = 0;
  let idx = 0;
  for (let seg = 0; seg < segments; seg++) {
    let acc = 0;
    const end = idx + step;
    for (; idx < end; idx++) {
      const xi = x[idx];
      const y1 = s.b0 * xi + s1;
      s1 = s.b1 * xi - s.a1 * y1 + s2;
      s2 = s.b2 * xi - s.a2 * y1;
      const y2 = h.b0 * y1 + h1;
      h1 = h.b1 * y1 - h.a1 * y2 + h2;
      h2 = h.b2 * y1 - h.a2 * y2;
      acc += y2 * y2;
    }
    out[seg] = acc;
  }
  return out;
}

const toLufs = (meanSquare) => (meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity);
const fromLufs = (lufs) => Math.pow(10, (lufs + 0.691) / 10);

/**
 * Measures loudness of planar float audio.
 * @param {Float32Array[]} channels
 * @param {number} fs sample rate
 * @returns {{integrated:number, range:number, shortTermMax:number}}
 */
export function measureLoudness(channels, fs) {
  const step = Math.round(fs * 0.1); // 100 ms
  const perChannel = channels.map((ch) => kWeightedSegmentEnergy(ch, fs, step));
  const segCount = perChannel.length ? perChannel[0].length : 0;
  // Weighted sum of channel energies per 100 ms segment.
  const seg = new Float64Array(segCount);
  perChannel.forEach((e, i) => {
    const w = channelWeight(i, channels.length);
    if (!w) return;
    for (let k = 0; k < segCount; k++) seg[k] += w * e[k];
  });

  // Momentary blocks: 400 ms (4 segments), 75 % overlap.
  const blocks = [];
  for (let k = 0; k + 4 <= segCount; k++) {
    blocks.push((seg[k] + seg[k + 1] + seg[k + 2] + seg[k + 3]) / (4 * step));
  }
  const integrated = gatedLoudness(blocks, -10);

  // Short-term windows: 3 s (30 segments), 100 ms hop.
  const shortTerm = [];
  for (let k = 0; k + 30 <= segCount; k++) {
    let sum = 0;
    for (let j = 0; j < 30; j++) sum += seg[k + j];
    shortTerm.push(sum / (30 * step));
  }
  let shortTermMax = -Infinity;
  for (const ms of shortTerm) shortTermMax = Math.max(shortTermMax, toLufs(ms));

  return { integrated, range: loudnessRange(shortTerm), shortTermMax };
}

function gatedLoudness(blocks, relativeGateLu) {
  const absGate = fromLufs(-70);
  const aboveAbs = blocks.filter((z) => z > absGate);
  if (!aboveAbs.length) return -Infinity;
  const mean = aboveAbs.reduce((a, b) => a + b, 0) / aboveAbs.length;
  const relGate = fromLufs(toLufs(mean) + relativeGateLu);
  const gated = aboveAbs.filter((z) => z > relGate);
  if (!gated.length) return -Infinity;
  return toLufs(gated.reduce((a, b) => a + b, 0) / gated.length);
}

function loudnessRange(shortTerm) {
  const absGate = fromLufs(-70);
  const aboveAbs = shortTerm.filter((z) => z > absGate);
  if (aboveAbs.length < 2) return 0;
  const mean = aboveAbs.reduce((a, b) => a + b, 0) / aboveAbs.length;
  const relGate = fromLufs(toLufs(mean) - 20);
  const levels = aboveAbs.filter((z) => z > relGate).map(toLufs).sort((a, b) => a - b);
  if (levels.length < 2) return 0;
  const pct = (p) => levels[Math.min(levels.length - 1, Math.round((p / 100) * (levels.length - 1)))];
  return pct(95) - pct(10);
}
