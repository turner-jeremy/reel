// Output file naming: "Event-Group-Track Title.wav"

const ILLEGAL = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;

/** Makes a single name part safe for macOS/Windows/QLab. */
export function cleanPart(text) {
  return String(text ?? '')
    .replace(ILLEGAL, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.\-]+|[\s.\-]+$/g, '')
    .slice(0, 80);
}

/** Builds "Event-Group-Title.ext", skipping empty parts. */
export function buildFilename({ event, group, title }, ext, fallback = 'Audio') {
  const parts = [event, group, title].map(cleanPart).filter(Boolean);
  const base = parts.length ? parts.join('-') : cleanPart(fallback) || 'Audio';
  return `${base}.${ext}`;
}

const JUNK = [
  /\b(y2mate\.com|ytmp3\.cc|savefrom\.net|mp3juices?|ytmp3|ssyoutube)\b\s*-?\s*/gi,
  /[([]\s*(official\s*)?(music\s*)?(video|audio|lyric(s)?|lyrics?\s*video|visuali[sz]er|hd|hq|4k|explicit|clean|radio\s*edit)\s*[)\]]/gi,
  /[([]\s*\d{2,3}\s*kbps\s*[)\]]/gi,
  /\b\d{2,3}\s*kbps\b/gi,
  /\s-\s*copy(\s*\(\d+\))?$/i,
  /\s\(\d+\)$/,
];

/** Guesses a tidy track title from an uploaded file name. */
export function titleFromFilename(name) {
  let t = name.replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_]+/g, ' ');
  for (const re of JUNK) t = t.replace(re, ' ');
  return cleanPart(t.replace(/\s+/g, ' '));
}

/** Ensures names are unique within a set, adding " 2", " 3"... before the extension. */
export function uniqueNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const key = n.toLowerCase();
    const count = (seen.get(key) || 0) + 1;
    seen.set(key, count);
    if (count === 1) return n;
    const dot = n.lastIndexOf('.');
    return `${n.slice(0, dot)} ${count}${n.slice(dot)}`;
  });
}
