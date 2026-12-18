// WAV and AIFF writers for planar float audio.

/** Converts float samples to integer PCM with TPDF dither (16-bit only). */
function quantizer(bitDepth) {
  const max = bitDepth === 16 ? 32767 : 8388607;
  const min = -max - 1;
  const dither = bitDepth === 16;
  return (x) => {
    let v = x * max;
    if (dither) v += Math.random() - Math.random();
    v = Math.round(v);
    return v > max ? max : v < min ? min : v;
  };
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function writeSamples(view, offset, channels, bitDepth, littleEndian) {
  const q = quantizer(bitDepth);
  const n = channels[0].length;
  const bytes = bitDepth / 8;
  let p = offset;
  for (let i = 0; i < n; i++) {
    for (const ch of channels) {
      const v = q(ch[i]);
      if (bytes === 2) {
        view.setInt16(p, v, littleEndian);
      } else if (littleEndian) {
        view.setUint8(p, v & 0xff);
        view.setUint8(p + 1, (v >> 8) & 0xff);
        view.setUint8(p + 2, (v >> 16) & 0xff);
      } else {
        view.setUint8(p, (v >> 16) & 0xff);
        view.setUint8(p + 1, (v >> 8) & 0xff);
        view.setUint8(p + 2, v & 0xff);
      }
      p += bytes;
    }
  }
}

export function encodeWav(channels, sampleRate, bitDepth = 24) {
  const n = channels[0].length;
  const nch = channels.length;
  const blockAlign = nch * (bitDepth / 8);
  const dataSize = n * blockAlign;
  const pad = dataSize % 2;
  const buffer = new ArrayBuffer(44 + dataSize + pad);
  const v = new DataView(buffer);
  writeAscii(v, 0, 'RIFF');
  v.setUint32(4, 36 + dataSize + pad, true);
  writeAscii(v, 8, 'WAVE');
  writeAscii(v, 12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, nch, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * blockAlign, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitDepth, true);
  writeAscii(v, 36, 'data');
  v.setUint32(40, dataSize, true);
  writeSamples(v, 44, channels, bitDepth, true);
  return buffer;
}

/** 80-bit IEEE extended float for an integer sample rate (AIFF COMM chunk). */
function writeExtended(view, offset, value) {
  const exp = Math.floor(Math.log2(value));
  view.setUint16(offset, 16383 + exp, false);
  const mantissa = BigInt(value) << BigInt(63 - exp);
  view.setBigUint64(offset + 2, mantissa, false);
}

export function encodeAiff(channels, sampleRate, bitDepth = 24) {
  const n = channels[0].length;
  const nch = channels.length;
  const dataSize = n * nch * (bitDepth / 8);
  const pad = dataSize % 2;
  const ssndSize = 8 + dataSize;
  const total = 12 + (8 + 18) + (8 + ssndSize) + pad;
  const buffer = new ArrayBuffer(total);
  const v = new DataView(buffer);
  writeAscii(v, 0, 'FORM');
  v.setUint32(4, total - 8, false);
  writeAscii(v, 8, 'AIFF');
  writeAscii(v, 12, 'COMM');
  v.setUint32(16, 18, false);
  v.setUint16(20, nch, false);
  v.setUint32(22, n, false);
  v.setUint16(26, bitDepth, false);
  writeExtended(v, 28, sampleRate);
  writeAscii(v, 38, 'SSND');
  v.setUint32(42, ssndSize, false);
  v.setUint32(46, 0, false); // offset
  v.setUint32(50, 0, false); // block size
  writeSamples(v, 54, channels, bitDepth, false);
  return buffer;
}
