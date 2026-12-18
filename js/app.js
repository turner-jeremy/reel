import { CONFIG } from './config.js';
import { probeFile } from './probe.js';
import { worstLevel } from './audio/analyze.js';
import { buildFilename, titleFromFilename, uniqueNames, cleanPart } from './naming.js';
import { buildZip } from './encode/zip.js';

const $ = (sel, root = document) => root.querySelector(sel);
const SETTINGS_KEY = 'cueready.settings.v1';

// ---------- Settings ----------
// Technician settings only appear (and only apply) when the page is opened with ?tech,
// so a curious student can't change how everyone else's files come out on their laptop.
const TECH = new URLSearchParams(location.search).has('tech');
$('#settings').hidden = !TECH;
const settings = loadSettings();
function loadSettings() {
  if (!TECH) return { ...CONFIG.defaults };
  try {
    return { ...CONFIG.defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...CONFIG.defaults };
  }
}
function saveSettings() {
  const diff = {};
  for (const k of Object.keys(CONFIG.defaults)) if (settings[k] !== CONFIG.defaults[k]) diff[k] = settings[k];
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(diff));
}
function syncSettingsUI() {
  document.querySelectorAll('[data-setting]').forEach((el) => { el.value = settings[el.dataset.setting]; });
  document.querySelectorAll('.target-text').forEach((el) => { el.textContent = `${settings.targetLufs} LUFS`; });
  document.querySelectorAll('.format-text').forEach((el) => {
    el.textContent = `${settings.format.toUpperCase()} (${settings.sampleRate / 1000} kHz, ${settings.bitDepth}-bit)`;
  });
  items.forEach(updateOutputName);
}
document.querySelectorAll('[data-setting]').forEach((el) => {
  el.addEventListener('change', () => {
    const key = el.dataset.setting;
    const num = typeof CONFIG.defaults[key] === 'number';
    const v = num ? parseFloat(el.value) : el.value;
    if (num && !Number.isFinite(v)) { el.value = settings[key]; return; }
    settings[key] = v;
    saveSettings();
    syncSettingsUI();
    if (key === 'silenceDb') items.forEach((it) => it.analysis && analyse(it));
    items.forEach(invalidate);
  });
});
$('#reset-settings').addEventListener('click', () => {
  Object.assign(settings, CONFIG.defaults);
  localStorage.removeItem(SETTINGS_KEY);
  syncSettingsUI();
  items.forEach(invalidate);
});

// ---------- Send-to setup ----------
document.querySelectorAll('.recipient').forEach((el) => { el.textContent = CONFIG.recipientName; });
if (CONFIG.uploadUrl) document.body.classList.add('can-send');
// Without a send option, Download all is the main action in the bottom bar.
else $('#zip-all').classList.replace('ghost', 'primary');
$('#send-all').textContent = `Send all to ${CONFIG.recipientName}`;
if (CONFIG.contactEmail) {
  $('#ask-link').href = `mailto:${CONFIG.contactEmail}?subject=${encodeURIComponent('Help with a song for Reel')}`;
} else {
  $('#ask-link').classList.remove('link');
}

// ---------- Worker ----------
const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
let jobId = 0;
const jobs = new Map();
worker.onmessage = (e) => {
  const job = jobs.get(e.data.id);
  if (!job) return;
  if ('progress' in e.data) { job.onProgress?.(e.data.progress); return; }
  jobs.delete(e.data.id);
  e.data.ok ? job.resolve(e.data) : job.reject(new Error(e.data.error));
};
function runJob(msg, transfer, onProgress) {
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    jobs.set(id, { resolve, reject, onProgress });
    worker.postMessage({ ...msg, id }, transfer);
  });
}

// Only one heavy job at a time keeps memory use predictable on school laptops.
let chain = Promise.resolve();
const queue = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

async function decode(file, sampleRate) {
  const data = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(1, 1, sampleRate);
  let buffer;
  try {
    buffer = await ctx.decodeAudioData(data);
  } catch {
    throw new Error("Couldn't read this file. It may be damaged, protected (e.g. Apple Music), or a format your browser can't open. Try an MP3, M4A or WAV copy.");
  }
  const channels = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c).slice());
  return channels;
}

// ---------- Items ----------
const items = [];
const list = $('#list');
const tpl = $('#card-template');
let nextId = 1;

function addFiles(files) {
  for (const file of files) {
    if (!/^(audio|video)\//.test(file.type) && !/\.(mp3|m4a|aac|wav|aif|aiff|flac|ogg|opus|mp4|mov|wma|caf)$/i.test(file.name)) continue;
    const item = {
      id: nextId++,
      file,
      title: titleFromFilename(file.name),
      group: $('#group-all').value,
      groupCustom: false,
      edit: null,
      auto: null,
      cache: null,
    };
    items.push(item);
    buildCard(item);
    analyse(item);
  }
  updateBatchBar();
}

function analyse(item) {
  item.analysis = null;
  setBadge(item, null, 'Checking…');
  showProgress(item, 0.05);
  return queue(async () => {
    if (!items.includes(item)) return;
    try {
      item.probe = item.probe || (await probeFile(item.file));
      const channels = await decode(item.file, settings.sampleRate);
      showProgress(item, 0.4);
      const res = await runJob({
        type: 'analyze', channels, sampleRate: settings.sampleRate, probe: item.probe,
        fileSize: item.file.size, thresholdDb: settings.silenceDb,
      }, channels.map((c) => c.buffer));
      const a = res.analysis;
      item.analysis = a;
      item.wave = res.wave;
      item.duration = a.duration;
      const fs = settings.sampleRate;
      item.auto = a.silent
        ? { start: 0, end: a.duration }
        : { start: Math.max(0, a.content.start / fs - 0.005), end: Math.min(a.duration, a.content.end / fs + 0.25) };
      if (!item.edit) item.edit = { ...item.auto, fadeIn: 0, fadeOut: 0, startMoved: false, endMoved: false };
      else {
        // Silence threshold changed: move only the handles the user hasn't moved.
        if (!item.edit.startMoved) item.edit.start = item.auto.start;
        if (!item.edit.endMoved) item.edit.end = item.auto.end;
      }
      showProgress(item, null);
      renderAnalysis(item);
    } catch (err) {
      showProgress(item, null);
      showError(item, err.message);
      setBadge(item, 'bad', "Can't read");
    }
  });
}

function invalidate(item) {
  item.cache = null;
  if (item.el) $('.result', item.el).textContent = '';
}

// ---------- Card UI ----------
const fmtTime = (s) => {
  if (!Number.isFinite(s)) return '–';
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return `${m}:${sec.toFixed(1).padStart(4, '0')}`;
};
const parseTime = (text) => {
  const t = String(text).trim();
  const m = t.match(/^(\d+):(\d+(?:\.\d*)?)$/);
  if (m) return +m[1] * 60 + +m[2];
  const n = parseFloat(t);
  return Number.isFinite(n) ? n : NaN;
};
const fmtSize = (b) => (b > 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.round(b / 1e3)} KB`);

function buildCard(item) {
  const el = tpl.content.firstElementChild.cloneNode(true);
  item.el = el;
  $('.orig-name', el).textContent = item.file.name;
  $('.orig-name', el).title = item.file.name;
  $('.meta', el).textContent = fmtSize(item.file.size);
  $('.in-title', el).value = item.title;
  $('.in-group', el).value = item.group;
  $('.send', el).textContent = `Send to ${CONFIG.recipientName}`;
  $('.send', el).hidden = !CONFIG.uploadUrl;
  // Without a send option, Download is the main action.
  if (!CONFIG.uploadUrl) $('.download', el).classList.add('primary');
  $('.download', el).textContent = 'Download song';

  $('.in-group', el).addEventListener('input', (e) => {
    item.group = e.target.value;
    // Typing here overrides the "for all songs" name for this song only.
    item.groupCustom = item.group !== '';
    markMissing($('.in-group', el), false);
    updateOutputName(item);
  });
  $('.in-title', el).addEventListener('input', (e) => { item.title = e.target.value; markMissing($('.in-title', el), false); updateOutputName(item); });
  $('.adjust', el).addEventListener('click', () => showAdjust(item, $('.trim-advanced', el).hidden));
  $('.remove', el).addEventListener('click', () => removeItem(item));
  $('.play', el).addEventListener('click', () => togglePlay(item, item.edit.start));
  $('.play-end', el).addEventListener('click', () => togglePlay(item, Math.max(item.edit.start, item.edit.end - 10), true));
  $('.reset-trim', el).addEventListener('click', () => {
    item.edit = { ...item.auto, fadeIn: 0, fadeOut: 0, startMoved: false, endMoved: false };
    editChanged(item);
  });
  const timeInput = (sel, key) => $(sel, el).addEventListener('change', (e) => {
    const v = parseTime(e.target.value);
    if (Number.isFinite(v)) setHandle(item, key, v);
    editChanged(item);
  });
  timeInput('.in-start', 'start');
  timeInput('.in-end', 'end');
  const fadeInput = (sel, key) => $(sel, el).addEventListener('change', (e) => {
    const v = parseFloat(e.target.value);
    item.edit[key] = Number.isFinite(v) ? Math.max(0, v) : 0;
    clampFades(item);
    editChanged(item);
  });
  fadeInput('.in-fadein', 'fadeIn');
  fadeInput('.in-fadeout', 'fadeOut');
  $('.download', el).addEventListener('click', () => downloadItem(item));
  $('.send', el).addEventListener('click', () => sendItem(item));
  setupWave(item);
  list.append(el);
  updateOutputName(item);
}

function removeItem(item) {
  stopPlayback();
  const i = items.indexOf(item);
  if (i >= 0) items.splice(i, 1);
  item.el.remove();
  if (item.audio) URL.revokeObjectURL(item.audio.src);
  updateBatchBar();
}

function setBadge(item, level, text) {
  const b = $('.badge', item.el);
  b.className = `badge ${level || ''}`;
  b.textContent = text;
  item.el.classList.remove('status-ok', 'status-info', 'status-warn', 'status-bad');
  if (level) item.el.classList.add(`status-${level}`);
}
function showProgress(item, fraction) {
  const p = $('.progress', item.el);
  p.hidden = fraction == null;
  if (fraction != null) $('.bar', p).style.width = `${Math.round(fraction * 100)}%`;
}
function showError(item, msg) {
  const e = $('.error', item.el);
  e.hidden = !msg;
  e.textContent = msg || '';
}

function outputName(item) {
  return buildFilename(
    { event: $('#event').value, group: item.group, title: item.title },
    settings.format === 'aiff' ? 'aiff' : 'wav',
    titleFromFilename(item.file.name),
  );
}
function updateOutputName(item) {
  if (!item.el) return;
  $('.out-name code', item.el).textContent = outputName(item);
}

// ---------- Name checks ----------
// Every file needs an event, a group and a title, so nothing arrives badly named.
function markMissing(input, missing) {
  input.closest('.field').classList.toggle('missing', missing);
  input.setAttribute('aria-invalid', String(missing));
  const need = $('.need', input.closest('.field'));
  if (need) need.hidden = !missing;
  const hint = $('.hint', input.closest('.field'));
  if (hint) hint.hidden = missing;
}
/** Flags empty name fields on the given items; focuses the first. Returns true when all are filled. */
function checkNames(list) {
  const empty = [];
  const ev = $('#event');
  if (!ev.value.trim()) { markMissing(ev, true); empty.push(ev); }
  const all = $('#group-all');
  if (items.length > 1 && !all.value.trim() && list.some((it) => !it.group.trim())) { markMissing(all, true); empty.push(all); }
  for (const item of list) {
    for (const sel of ['.in-group', '.in-title']) {
      const input = $(sel, item.el);
      if (!input.value.trim()) { markMissing(input, true); empty.push(input); }
    }
  }
  if (empty.length) {
    empty[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
    empty[0].focus({ preventScroll: true });
  }
  return empty.length === 0;
}

function showAdjust(item, open) {
  $('.trim-advanced', item.el).hidden = !open;
  const btn = $('.adjust', item.el);
  btn.setAttribute('aria-expanded', String(open));
  btn.textContent = open ? 'Hide' : 'Adjust start or end';
}

function renderAnalysis(item) {
  const { el, analysis: a } = item;
  showError(item, null);
  $('.card-body', el).hidden = false;
  const p = item.probe || {};
  $('.meta', el).textContent = [p.codec, fmtTime(a.duration), fmtSize(item.file.size)].filter(Boolean).join(' · ');
  const level = worstLevel(a.checks);
  setBadge(item, level, a.silent ? 'No sound' : { ok: 'Good to go', info: 'Good to go', warn: 'OK · see notes', bad: 'Low quality' }[level]);

  const problems = a.checks.filter((c) => c.level === 'warn' || c.level === 'bad');
  const summary = $('.checks summary', el);
  summary.textContent = problems.length
    ? `${problems.length} note${problems.length > 1 ? 's' : ''} about this song`
    : '✓ Sound quality checked: all good';
  $('.checks', el).open = problems.length > 0;
  const ul = $('.checks ul', el);
  ul.replaceChildren(...[...a.checks]
    .sort((x, y) => ['bad', 'warn', 'info', 'ok'].indexOf(x.level) - ['bad', 'warn', 'info', 'ok'].indexOf(y.level))
    .map((c) => {
      const li = document.createElement('li');
      li.className = c.level;
      const s = document.createElement('strong');
      s.textContent = c.label;
      li.append(s, document.createTextNode(c.detail));
      return li;
    }));
  const disabled = a.silent;
  $('.download', el).disabled = disabled;
  $('.send', el).disabled = disabled;
  editChanged(item, false);
  updateBatchBar();
}

// ---------- Trim editing ----------
const MIN_LENGTH = 0.5;

function clampFades(item) {
  const e = item.edit;
  const len = e.end - e.start;
  e.fadeIn = Math.min(e.fadeIn, len / 2);
  e.fadeOut = Math.min(e.fadeOut, len / 2);
}

function setHandle(item, key, t) {
  const e = item.edit;
  if (item.el && $('.trim-advanced', item.el).hidden) showAdjust(item, true);
  if (key === 'start') {
    e.start = Math.max(0, Math.min(t, e.end - MIN_LENGTH));
    const moved = e.start > item.auto.start + 0.05;
    if (moved && !e.startMoved && e.fadeIn === 0) e.fadeIn = settings.manualFadeIn;
    e.startMoved = Math.abs(e.start - item.auto.start) > 0.01;
  } else {
    e.end = Math.min(item.duration, Math.max(t, e.start + MIN_LENGTH));
    const moved = e.end < item.auto.end - 0.05;
    if (moved && !e.endMoved && e.fadeOut === 0) e.fadeOut = settings.manualFadeOut;
    e.endMoved = Math.abs(e.end - item.auto.end) > 0.01;
  }
  clampFades(item);
}

function editChanged(item, invalidateCache = true) {
  const { el, edit: e } = item;
  if (!e) return;
  $('.in-start', el).value = fmtTime(e.start);
  $('.in-end', el).value = fmtTime(e.end);
  $('.in-fadein', el).value = +e.fadeIn.toFixed(2);
  $('.in-fadeout', el).value = +e.fadeOut.toFixed(2);
  $('.length', el).textContent = `Length ${fmtTime(e.end - e.start)}`;
  drawWave(item);
  if (invalidateCache) invalidate(item);
}

function setupWave(item) {
  const canvas = $('.wave', item.el);
  let drag = null;
  const timeAt = (clientX) => {
    const r = canvas.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - r.left) / r.width)) * (item.duration || 0);
  };
  const pxPerSec = () => canvas.getBoundingClientRect().width / (item.duration || 1);
  canvas.addEventListener('pointerdown', (ev) => {
    if (!item.edit) return;
    const t = timeAt(ev.clientX);
    const grab = 14 / pxPerSec();
    const dS = Math.abs(t - item.edit.start), dE = Math.abs(t - item.edit.end);
    if (Math.min(dS, dE) <= grab) {
      drag = dS < dE ? 'start' : 'end';
      canvas.setPointerCapture(ev.pointerId);
      stopPlayback();
    } else {
      // Click on the waveform: play from there.
      togglePlay(item, Math.max(item.edit.start, Math.min(t, item.edit.end - 0.1)), false, true);
    }
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!item.edit) return;
    if (drag) {
      setHandle(item, drag, timeAt(ev.clientX));
      editChanged(item);
      return;
    }
    const t = timeAt(ev.clientX);
    const grab = 14 / pxPerSec();
    canvas.style.cursor = Math.min(Math.abs(t - item.edit.start), Math.abs(t - item.edit.end)) <= grab ? 'ew-resize' : 'pointer';
  });
  const end = () => { drag = null; };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  new ResizeObserver(() => drawWave(item)).observe(canvas);
}

function drawWave(item) {
  const canvas = $('.wave', item.el);
  if (!item.wave || !canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  if (!w || !h) return;
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const colWave = v('--wave'), colOff = v('--wave-off'), handle = v('--handle');
  ctx.clearRect(0, 0, w, h);
  const dur = item.duration;
  const { start, end, fadeIn, fadeOut } = item.edit;
  const xOf = (t) => (t / dur) * w;
  const mid = h / 2;
  const wave = item.wave;
  // Gentle curve so quiet intros are still visible without flattening loud parts.
  let peak = 0;
  for (let i = 0; i < wave.length; i++) if (wave[i] > peak) peak = wave[i];
  const scale = (x) => (peak > 0 ? Math.pow(x / peak, 0.6) : 0);
  // Kept audio: purple at the peaks, cerulean through the middle.
  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, handle);
  grad.addColorStop(0.5, colWave);
  grad.addColorStop(1, handle);
  // Slim bars with gaps.
  const barW = 2 * dpr, step = 3 * dpr;
  for (let x = 0; x < w; x += step) {
    const b0 = Math.floor((x / w) * wave.length);
    const b1 = Math.max(b0 + 1, Math.floor(((x + step) / w) * wave.length));
    let m = 0;
    for (let k = b0; k < b1 && k < wave.length; k++) if (wave[k] > m) m = wave[k];
    const t = ((x + barW / 2) / w) * dur;
    const inside = t >= start && t <= end;
    let gain = 1;
    if (inside && fadeIn > 0 && t < start + fadeIn) gain = (t - start) / fadeIn;
    else if (inside && fadeOut > 0 && t > end - fadeOut) gain = (end - t) / fadeOut;
    const hh = Math.max(dpr, scale(m) * (mid - 6 * dpr) * (inside ? Math.max(0.03, gain) : 1));
    ctx.fillStyle = inside ? grad : colOff;
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(x, mid - hh, barW, hh * 2, dpr); ctx.fill(); }
    else ctx.fillRect(x, mid - hh, barW, hh * 2);
  }
  // Dim trimmed areas
  ctx.fillStyle = v('--dim');
  ctx.fillRect(0, 0, xOf(start), h);
  ctx.fillRect(xOf(end), 0, w - xOf(end), h);
  // Fade guide lines
  ctx.strokeStyle = handle;
  ctx.lineWidth = 1.5 * dpr;
  ctx.setLineDash([4 * dpr, 4 * dpr]);
  if (fadeIn > 0) { ctx.beginPath(); ctx.moveTo(xOf(start), h); ctx.lineTo(xOf(start + fadeIn), 0); ctx.stroke(); }
  if (fadeOut > 0) { ctx.beginPath(); ctx.moveTo(xOf(end - fadeOut), 0); ctx.lineTo(xOf(end), h); ctx.stroke(); }
  ctx.setLineDash([]);
  // Handles: a line with a rounded grip tab.
  for (const t of [start, end]) {
    const x = Math.round(xOf(t));
    ctx.fillStyle = handle;
    ctx.fillRect(x - dpr, 0, 2 * dpr, h);
    const gw = 12 * dpr, gh = 26 * dpr, gy = mid - gh / 2;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x - gw / 2, gy, gw, gh, 6 * dpr) : ctx.rect(x - gw / 2, gy, gw, gh);
    ctx.fill();
    ctx.fillStyle = '#fff';
    for (const dy of [-4, 0, 4]) ctx.fillRect(x - 3 * dpr, mid + dy * dpr - dpr / 2, 6 * dpr, dpr);
  }
  // Playhead
  if (player.item === item && player.audio && !player.audio.paused) {
    const x = xOf(player.audio.currentTime);
    ctx.fillStyle = v('--playhead');
    ctx.fillRect(x - dpr, 0, 2 * dpr, h);
  }
}

// ---------- Preview playback ----------
// Plays the original file through Web Audio with the level change and fades applied,
// so it sounds close to the finished file without processing it first.
const player = { ctx: null, item: null, audio: null, raf: 0 };

function ensureAudioGraph(item) {
  if (!player.ctx) {
    player.ctx = new AudioContext();
    player.limiter = player.ctx.createDynamicsCompressor();
    player.limiter.threshold.value = -2;
    player.limiter.knee.value = 0;
    player.limiter.ratio.value = 20;
    player.limiter.attack.value = 0.002;
    player.limiter.release.value = 0.1;
    player.limiter.connect(player.ctx.destination);
  }
  if (!item.audio) {
    item.audio = new Audio(URL.createObjectURL(item.file));
    item.audio.preload = 'auto';
    item.fadeGain = player.ctx.createGain();
    item.levelGain = player.ctx.createGain();
    player.ctx.createMediaElementSource(item.audio).connect(item.fadeGain);
    item.fadeGain.connect(item.levelGain).connect(player.limiter);
  }
  const gainDb = Math.min(30, settings.targetLufs - (item.analysis?.loudness?.integrated ?? settings.targetLufs));
  item.levelGain.gain.value = Math.pow(10, gainDb / 20);
}

function stopPlayback() {
  if (player.audio) player.audio.pause();
  cancelAnimationFrame(player.raf);
  if (player.item) {
    $('.play', player.item.el).textContent = '▶ Play';
    drawWave(player.item);
  }
  player.item = null;
  player.audio = null;
}

async function togglePlay(item, from, isEnding = false, forceStart = false) {
  if (!item.edit) return;
  const wasThis = player.item === item;
  stopPlayback();
  if (wasThis && !forceStart && !isEnding) return;
  ensureAudioGraph(item);
  await player.ctx.resume();
  const audio = item.audio;
  player.item = item;
  player.audio = audio;
  audio.currentTime = from;
  $('.play', item.el).textContent = '■ Stop';
  try {
    await audio.play();
  } catch {
    stopPlayback();
    return;
  }
  const tick = () => {
    if (player.audio !== audio) return;
    const e = item.edit;
    const t = audio.currentTime;
    let g = 1;
    if (t < e.start + e.fadeIn && e.fadeIn > 0) g = Math.max(0, (t - e.start) / e.fadeIn);
    if (t > e.end - e.fadeOut && e.fadeOut > 0) g = Math.min(g, Math.max(0, (e.end - t) / e.fadeOut));
    item.fadeGain.gain.setTargetAtTime(g, player.ctx.currentTime, 0.02);
    drawWave(item);
    if (t >= e.end || audio.ended) { stopPlayback(); return; }
    player.raf = requestAnimationFrame(tick);
  };
  tick();
}

// ---------- Rendering & export ----------
function renderKey(item) {
  const { start, end, fadeIn, fadeOut } = item.edit;
  const s = settings;
  return JSON.stringify([start, end, fadeIn, fadeOut, s.targetLufs, s.ceilingDbtp, s.format, s.bitDepth, s.sampleRate]);
}

function render(item) {
  const key = renderKey(item);
  if (item.cache?.key === key) return Promise.resolve(item.cache);
  if (item.pending?.key === key) return item.pending.promise;
  const promise = queue(async () => {
    const fs = settings.sampleRate;
    showError(item, null);
    showProgress(item, 0.05);
    $('.result', item.el).textContent = 'Preparing…';
    try {
      const channels = await decode(item.file, fs);
      showProgress(item, 0.1);
      const e = item.edit;
      const res = await runJob({
        type: 'render', channels, sampleRate: fs, format: settings.format, bitDepth: +settings.bitDepth,
        opts: {
          targetLufs: settings.targetLufs, ceilingDbtp: settings.ceilingDbtp, stereo: true,
          channelNote: item.analysis.channelNote,
          start: e.start * fs, end: e.end * fs,
          fadeInMs: Math.max(10, e.fadeIn * 1000),
          fadeOutMs: Math.max(e.endMoved ? 20 : 250, e.fadeOut * 1000),
        },
      }, channels.map((c) => c.buffer), (f) => showProgress(item, 0.1 + f * 0.9));
      const type = settings.format === 'aiff' ? 'audio/aiff' : 'audio/wav';
      const out = { key, blob: new Blob([res.buffer], { type }), crc: res.crc, report: res.report };
      if (renderKey(item) === key) item.cache = out;
      const r = res.report;
      const resultEl = $('.result', item.el);
      resultEl.textContent = `✓ Ready (${fmtTime(r.duration)} long)`;
      // The technical numbers are kept for the sound team: hover tooltip and the ZIP's report.
      resultEl.title = `${r.outputLufs.toFixed(1)} LUFS · peak ${r.outputTruePeak.toFixed(1)} dBTP` +
        (r.limitingDb > 1 ? ` · limited ${r.limitingDb.toFixed(1)} dB` : '');
      return out;
    } catch (err) {
      $('.result', item.el).textContent = '';
      showError(item, `Couldn't process this file: ${err.message}`);
      throw err;
    } finally {
      showProgress(item, null);
      if (item.pending?.key === key) item.pending = null;
    }
  });
  item.pending = { key, promise };
  return promise;
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function downloadItem(item) {
  if (!checkNames([item])) return;
  const btn = $('.download', item.el);
  btn.disabled = true;
  try {
    const out = await render(item);
    saveBlob(out.blob, outputName(item));
  } catch { /* error shown on card */ } finally {
    btn.disabled = false;
  }
}

async function sendItem(item) {
  if (!checkNames([item])) return;
  await sendSongs([item], [outputName(item)]);
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens the send dialog, saves each song to Downloads, and explains how to upload them. */
async function sendSongs(list, names) {
  const dlg = $('#send-dialog');
  const step = $('.step-save', dlg);
  const many = list.length > 1;
  dlg.classList.toggle('many', many);
  const chip = (n) => Object.assign(document.createElement('span'), { className: 'file-chip', textContent: n });
  $('#send-files').replaceChildren(...names.map(chip));
  $('.finder-files', dlg).replaceChildren(...names.map((n) => Object.assign(document.createElement('span'), { className: 'finder-file', textContent: `♪ ${n}` })));
  $('#send-pick').textContent = many
    ? `Click “Select files” and choose all ${list.length} songs from Downloads.`
    : 'Click “Select files” and choose your song from Downloads.';
  step.classList.remove('done', 'failed');
  $('#send-link').href = CONFIG.uploadUrl;
  dlg.showModal();
  dlg.scrollTop = 0;
  let saved = 0;
  const failed = [];
  for (let i = 0; i < list.length; i++) {
    $('#send-state').textContent = many
      ? `Saving song ${i + 1} of ${list.length} to your Downloads folder…`
      : 'Saving your song to your Downloads folder…';
    try {
      const out = await render(list[i]);
      saveBlob(out.blob, names[i]);
      saved++;
      // Browsers can ignore downloads that start too close together.
      if (many) await pause(600);
    } catch {
      failed.push(names[i]);
    }
  }
  if (!failed.length) {
    $('#send-state').textContent = many
      ? `All ${saved} songs are saved in your Downloads folder.`
      : 'Your song is saved in your Downloads folder.';
    step.classList.add('done');
  } else {
    $('#send-state').textContent = saved
      ? `${saved} saved, but ${failed.length} couldn't be: ${failed.join(', ')}. See the note on ${failed.length > 1 ? 'those songs' : 'that song'}.`
      : "Sorry, the song couldn't be saved. See the note on the song.";
    step.classList.add('failed');
  }
}

// ---------- Batch ----------
let batchBusy = false;
function updateBatchBar() {
  const bar = $('#batch-bar');
  const many = items.length > 1;
  bar.hidden = !many;
  // With several songs, download/send happen once, from the bar, not on every song.
  if (many && !document.body.classList.contains('many')) {
    // Going from one song to several: if the first song already has a group, use it for all.
    const all = $('#group-all');
    const first = items[0];
    if (!all.value.trim() && first?.group.trim()) {
      all.value = first.group;
      first.groupCustom = false;
      applyGroupToAll();
    }
  }
  document.body.classList.toggle('many', many);
  $('#all-group').hidden = !many;
  const checking = items.some((i) => !i.analysis && !$('.error', i.el).textContent);
  $('#zip-all').disabled = batchBusy || checking;
  $('#send-all').disabled = batchBusy || checking;
  $('#batch-count').textContent = `${items.length} songs`;
  const ready = items.filter((i) => i.analysis);
  const flagged = ready.filter((i) => ['warn', 'bad'].includes(worstLevel(i.analysis.checks))).length;
  $('#batch-status').textContent = ready.length < items.length
    ? ` · checking ${items.length - ready.length}…`
    : flagged ? ` · ${flagged} with notes` : ' · all good';
}

const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

function applyGroupToAll() {
  const value = $('#group-all').value;
  for (const item of items) {
    if (item.groupCustom) continue;
    item.group = value;
    const input = $('.in-group', item.el);
    input.value = value;
    if (value.trim()) markMissing(input, false);
    updateOutputName(item);
  }
}
$('#group-all').addEventListener('input', () => { markMissing($('#group-all'), false); applyGroupToAll(); });

$('#send-all').addEventListener('click', async () => {
  const usable = items.filter((i) => i.analysis && !i.analysis.silent);
  if (!usable.length || !checkNames(usable)) return;
  batchBusy = true;
  updateBatchBar();
  try {
    await sendSongs(usable, uniqueNames(usable.map(outputName)));
  } finally {
    batchBusy = false;
    updateBatchBar();
  }
});

$('#zip-all').addEventListener('click', async () => {
  const btn = $('#zip-all');
  const usable = items.filter((i) => i.analysis && !i.analysis.silent);
  if (!checkNames(usable)) return;
  btn.disabled = true;
  const names = uniqueNames(usable.map(outputName));
  const files = [];
  const rows = [['File', 'Group', 'Title', 'Original file', 'Length', 'Original LUFS', 'Output LUFS', 'True peak dBTP', 'Limiting dB', 'Notes']];
  try {
    for (let i = 0; i < usable.length; i++) {
      const item = usable[i];
      $('#batch-status').textContent = ` · preparing ${i + 1} of ${usable.length}…`;
      let out;
      try { out = await render(item); } catch { continue; }
      files.push({ name: names[i], data: new Uint8Array(await out.blob.arrayBuffer()), crc: out.crc });
      const r = out.report;
      rows.push([names[i], item.group, item.title, item.file.name, fmtTime(r.duration), r.inputLufs.toFixed(1), r.outputLufs.toFixed(1),
        r.outputTruePeak.toFixed(1), r.limitingDb.toFixed(1),
        item.analysis.checks.filter((c) => c.level === 'warn' || c.level === 'bad').map((c) => c.label).join('; ')]);
    }
    if (!files.length) return;
    files.push({ name: 'Reel report.csv', data: new TextEncoder().encode('\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n')) });
    const event = cleanPart($('#event').value);
    saveBlob(new Blob(buildZip(files), { type: 'application/zip' }), `${event || 'Reel'} audio.zip`);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = false;
    updateBatchBar();
  }
});

$('#clear-all').addEventListener('click', () => {
  if (!confirm('Remove all files from the list?')) return;
  [...items].forEach(removeItem);
});

// ---------- Inputs ----------
$('#event').addEventListener('input', () => { markMissing($('#event'), false); items.forEach(updateOutputName); });
const drop = $('#drop');
const input = $('#file-input');
drop.addEventListener('click', () => input.click());
drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
input.addEventListener('change', () => { addFiles([...input.files]); input.value = ''; });
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => { e.preventDefault(); addFiles([...e.dataTransfer.files]); });
// Dropping anywhere on the page shouldn't open the file in the browser.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); if (!drop.contains(e.target)) addFiles([...e.dataTransfer.files]); });
window.addEventListener('beforeunload', (e) => { if (items.length) e.preventDefault(); });

syncSettingsUI();
