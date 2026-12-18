// Reads just enough of a file's header to report its real format.
// (Browsers decode audio but don't say what the original format was.)

const ascii = (u8, start, len) => String.fromCharCode(...u8.subarray(start, start + len));

function findAscii(u8, text) {
  const first = text.charCodeAt(0);
  outer: for (let i = 0; i <= u8.length - text.length; i++) {
    if (u8[i] !== first) continue;
    for (let j = 1; j < text.length; j++) if (u8[i + j] !== text.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
}

function readExtended(v, o) {
  const exp = (v.getUint16(o, false) & 0x7fff) - 16383;
  const hi = v.getUint32(o + 2, false);
  return Math.round(hi * Math.pow(2, exp - 31));
}

function probeWav(u8, v) {
  let o = 12;
  while (o + 8 <= u8.length) {
    const id = ascii(u8, o, 4);
    const size = v.getUint32(o + 4, true);
    if (id === 'fmt ') {
      let fmt = v.getUint16(o + 8, true);
      if (fmt === 0xfffe && size >= 40) fmt = v.getUint16(o + 32, true);
      const codec = { 1: 'PCM', 3: 'PCM float', 0x55: 'MP3', 0x50: 'MP2' }[fmt] || `WAV codec ${fmt}`;
      return {
        container: 'WAV',
        codec: codec.startsWith('PCM') ? `WAV (${codec})` : codec,
        channels: v.getUint16(o + 10, true),
        sampleRate: v.getUint32(o + 12, true),
        bitDepth: v.getUint16(o + 22, true),
      };
    }
    o += 8 + size + (size % 2);
  }
  return { container: 'WAV', codec: 'WAV' };
}

function probeAiff(u8, v) {
  const aifc = ascii(u8, 8, 4) === 'AIFC';
  let o = 12;
  while (o + 8 <= u8.length) {
    const id = ascii(u8, o, 4);
    const size = v.getUint32(o + 4, false);
    if (id === 'COMM') {
      return {
        container: 'AIFF',
        codec: aifc ? 'AIFF-C' : 'AIFF',
        channels: v.getUint16(o + 8, false),
        bitDepth: v.getUint16(o + 14, false),
        sampleRate: readExtended(v, o + 16),
      };
    }
    o += 8 + size + (size % 2);
  }
  return { container: 'AIFF', codec: 'AIFF' };
}

function probeFlac(u8) {
  // STREAMINFO starts at byte 8; sample rate is 20 bits at offset 18.
  const b = u8.subarray(18, 22);
  const sampleRate = (b[0] << 12) | (b[1] << 4) | (b[2] >> 4);
  const channels = ((b[2] >> 1) & 0x7) + 1;
  const bitDepth = (((b[2] & 1) << 4) | (b[3] >> 4)) + 1;
  return { container: 'FLAC', codec: 'FLAC', sampleRate, channels, bitDepth };
}

function probeMp3(u8) {
  let o = 0;
  if (ascii(u8, 0, 3) === 'ID3') {
    o = 10 + ((u8[6] << 21) | (u8[7] << 14) | (u8[8] << 7) | u8[9]);
  }
  const rates = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
  for (let i = o; i < Math.min(u8.length - 4, o + 65536); i++) {
    if (u8[i] === 0xff && (u8[i + 1] & 0xe0) === 0xe0) {
      const version = (u8[i + 1] >> 3) & 3;
      const layer = (u8[i + 1] >> 1) & 3;
      const srIdx = (u8[i + 2] >> 2) & 3;
      if (version === 1 || layer === 0 || srIdx === 3) continue;
      const mode = (u8[i + 3] >> 6) & 3;
      return {
        container: 'MP3',
        codec: layer === 1 ? 'MP3' : 'MP2',
        sampleRate: rates[version][srIdx],
        channels: mode === 3 ? 1 : 2,
      };
    }
  }
  return null;
}

/**
 * @param {File} file
 * @returns {Promise<{container?:string, codec?:string, sampleRate?:number, channels?:number, bitDepth?:number}>}
 */
export async function probeFile(file) {
  const head = new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer());
  return probeBytes(head, file.size > head.length ? new Uint8Array(await file.slice(-256 * 1024).arrayBuffer()) : null, file.name);
}

export function probeBytes(head, tail, name = '') {
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const id = ascii(head, 0, 4);
  try {
    if ((id === 'RIFF' || id === 'RF64') && ascii(head, 8, 4) === 'WAVE') return probeWav(head, v);
    if (id === 'FORM' && /AIF[FC]/.test(ascii(head, 8, 4))) return probeAiff(head, v);
    if (id === 'fLaC') return probeFlac(head);
    if (id === 'OggS') {
      if (findAscii(head, 'OpusHead') >= 0) return { container: 'Ogg', codec: 'Opus' };
      if (findAscii(head, 'vorbis') >= 0) return { container: 'Ogg', codec: 'Vorbis' };
      if (findAscii(head, 'FLAC') >= 0) return { container: 'Ogg', codec: 'FLAC' };
      return { container: 'Ogg' };
    }
    if (ascii(head, 4, 4) === 'ftyp') {
      // MP4/M4A/MOV: codec box may be at the start or end of the file.
      const has = (t) => findAscii(head, t) >= 0 || (tail && findAscii(tail, t) >= 0);
      if (has('alac')) return { container: 'MP4', codec: 'ALAC' };
      if (has('mp4a')) return { container: 'MP4', codec: 'AAC' };
      if (has('ac-3')) return { container: 'MP4', codec: 'AC-3' };
      return { container: 'MP4', codec: /\.(m4a|aac|mp4|mov)$/i.test(name) ? 'AAC' : undefined };
    }
    if (findAscii(head.subarray(0, 16), '\u0030\u0026\u00b2\u0075') === 0) return { container: 'ASF', codec: 'WMA' };
    const mp3 = probeMp3(head);
    if (mp3 && (id.startsWith('ID3') || /\.mp[23]$/i.test(name))) return mp3;
    if (/\.aac$/i.test(name)) return { container: 'ADTS', codec: 'AAC' };
    if (mp3) return mp3;
  } catch {
    /* fall through */
  }
  return {};
}
