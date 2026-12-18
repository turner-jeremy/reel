// True-peak measurement by 4x oversampling (ITU-R BS.1770-4 Annex 2 method),
// using a windowed-sinc polyphase interpolator.

const FACTOR = 4;
const TAPS_PER_PHASE = 16;

function besselI0(x) {
  let sum = 1, term = 1;
  for (let k = 1; k < 30; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
  }
  return sum;
}

/** phases[p][j] multiplies x[n - j] to produce the sample at n + p/4 (with fixed delay). */
const PHASES = (() => {
  const total = FACTOR * TAPS_PER_PHASE;
  const centre = (TAPS_PER_PHASE / 2) * FACTOR; // integer centre so phase 0 is a pure delay
  const beta = 8;
  const h = new Float64Array(total);
  for (let k = 0; k < total; k++) {
    const t = (k - centre) / FACTOR;
    const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
    const r = (k - centre) / centre;
    const w = Math.abs(r) <= 1 ? besselI0(beta * Math.sqrt(1 - r * r)) / besselI0(beta) : 0;
    h[k] = sinc * w;
  }
  const phases = [];
  for (let p = 0; p < FACTOR; p++) {
    const ph = new Float64Array(TAPS_PER_PHASE);
    let sum = 0;
    for (let j = 0; j < TAPS_PER_PHASE; j++) {
      ph[j] = h[j * FACTOR + p];
      sum += ph[j];
    }
    for (let j = 0; j < TAPS_PER_PHASE; j++) ph[j] /= sum; // unity DC gain per phase
    phases.push(ph);
  }
  return phases;
})();

/** Maximum absolute true-peak of one channel (linear). */
export function truePeakChannel(x) {
  let peak = 0;
  const n = x.length;
  const N = TAPS_PER_PHASE;
  // Phase 0 is the original sample (pure delay), so check samples directly.
  for (let i = 0; i < n; i++) {
    const a = x[i] < 0 ? -x[i] : x[i];
    if (a > peak) peak = a;
  }
  for (let p = 1; p < FACTOR; p++) {
    const c = PHASES[p];
    for (let i = 0; i < n + N; i++) {
      let acc = 0;
      // y = sum_j c[j] * x[i - j], zero outside the signal
      const jStart = i - (n - 1) > 0 ? i - (n - 1) : 0;
      const jEnd = i < N - 1 ? i : N - 1;
      for (let j = jStart; j <= jEnd; j++) acc += c[j] * x[i - j];
      const a = acc < 0 ? -acc : acc;
      if (a > peak) peak = a;
    }
  }
  return peak;
}

/**
 * Per-sample peak envelope including inter-sample peaks: env[n] is the largest
 * absolute value (over all channels) at sample n or between n and n+1.
 */
export function truePeakEnvelope(channels) {
  const n = channels[0].length;
  const env = new Float32Array(n);
  const N = TAPS_PER_PHASE;
  const delay = N / 2;
  for (const x of channels) {
    for (let i = 0; i < n; i++) {
      const a = x[i] < 0 ? -x[i] : x[i];
      if (a > env[i]) env[i] = a;
    }
    for (let p = 1; p < FACTOR; p++) {
      const c = PHASES[p];
      for (let i = delay; i < n + delay; i++) {
        let acc = 0;
        const jStart = i - (n - 1) > 0 ? i - (n - 1) : 0;
        const jEnd = i < N - 1 ? i : N - 1;
        for (let j = jStart; j <= jEnd; j++) acc += c[j] * x[i - j];
        const a = acc < 0 ? -acc : acc;
        const k = i - delay; // this value sits between sample k and k+1
        if (a > env[k]) env[k] = a;
      }
    }
  }
  return env;
}

/** True peak across all channels in dBTP. */
export function truePeakDb(channels) {
  let peak = 0;
  for (const ch of channels) peak = Math.max(peak, truePeakChannel(ch));
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}

export function samplePeakDb(channels) {
  let peak = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const a = Math.abs(ch[i]);
      if (a > peak) peak = a;
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}
