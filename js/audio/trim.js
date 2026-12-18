// Silence detection and fades.

/**
 * Finds where audible content starts and ends.
 * Uses short RMS windows so an isolated click does not count as content,
 * then refines the edges to the first/last sample above the threshold.
 * @returns {{start:number, end:number}} sample indices (end exclusive); start === end if silent
 */
export function detectContent(channels, fs, thresholdDb = -50, windowMs = 10) {
  const n = channels[0].length;
  const win = Math.max(1, Math.round((windowMs / 1000) * fs));
  const thr = Math.pow(10, thresholdDb / 20);
  const thrSq = thr * thr;
  const windows = Math.ceil(n / win);
  const loud = (w) => {
    const a = w * win;
    const b = Math.min(n, a + win);
    for (const ch of channels) {
      let s = 0;
      for (let i = a; i < b; i++) s += ch[i] * ch[i];
      if (s / (b - a) > thrSq) return true;
    }
    return false;
  };
  let first = -1;
  for (let w = 0; w < windows; w++) if (loud(w)) { first = w; break; }
  if (first < 0) return { start: 0, end: 0 };
  let last = first;
  for (let w = windows - 1; w > first; w--) if (loud(w)) { last = w; break; }

  // Refine: back up from the first loud window to the first sample above threshold within it
  // (or the previous window, to keep the attack).
  const above = (i) => channels.some((ch) => Math.abs(ch[i]) > thr);
  let start = first * win;
  const lookBack = Math.max(0, start - win);
  for (let i = lookBack; i < start + win && i < n; i++) if (above(i)) { start = i; break; }
  let end = Math.min(n, (last + 1) * win);
  const lookFwd = Math.min(n, end + win);
  for (let i = lookFwd - 1; i >= last * win; i--) if (above(i)) { end = i + 1; break; }
  return { start, end };
}

/** Smooth (raised-cosine) fade-in, in place, on samples [from, from+len). */
export function fadeIn(channels, from, len) {
  if (len <= 0) return;
  for (const ch of channels) {
    for (let i = 0; i < len && from + i < ch.length; i++) {
      const t = i / len;
      ch[from + i] *= Math.sin((t * Math.PI) / 2) ** 2;
    }
  }
}

/** Smooth fade-out, in place, ending at sample `to` (exclusive). */
export function fadeOut(channels, to, len) {
  if (len <= 0) return;
  const from = to - len;
  for (const ch of channels) {
    for (let i = 0; i < len; i++) {
      const idx = from + i;
      if (idx < 0 || idx >= ch.length) continue;
      const t = 1 - (i + 1) / len;
      ch[idx] *= Math.sin((t * Math.PI) / 2) ** 2;
    }
  }
}
