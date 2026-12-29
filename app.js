import { setupDecoder } from './decoder.js';
import { setupCatalog } from './catalog.js';
import { createFlow, sendFrames } from './isotp.js';
import { readAsc, writeAsc } from './asc.js';
import { GsUsb, FEATURE, VID, PID, lenToDlc, dlcToLen } from './gs_usb.js';
import { showDecoded } from './tree.js';

const $ = (sel, root = document) => root.querySelector(sel);
const hex = (v, w) => v.toString(16).toUpperCase().padStart(w, '0');
const hexBytes = (d) => Array.from(d, (b) => hex(b, 2)).join(' ');
const fmtRate = (r) => (r >= 1e6 ? `${r / 1e6} M` : `${r / 1e3} k`);

// ---------- persisted settings ----------
const DEFAULT_CH = { bitrate: 500000, sp: 0.875, fd: true, dbitrate: 2000000, dsp: 0.75, listen: false, loop: false, running: false };
const settings = load('canhans.settings', { channels: [], txChannel: 1 });
const customPresets = loadArr('canhans.presets');
function load(key, def) { try { return { ...def, ...JSON.parse(localStorage.getItem(key)) }; } catch { return def; } }
function loadArr(key) { try { return JSON.parse(localStorage.getItem(key)) ?? []; } catch { return []; } }
const saveSettings = () => localStorage.setItem('canhans.settings', JSON.stringify(settings));
const chSettings = (ch) => (settings.channels[ch] = { ...DEFAULT_CH, ...settings.channels[ch] });

const BUILTIN_PRESETS = [
  { name: 'Hello: 0x123 DE AD BE EF', id: '123', data: 'DE AD BE EF' },
  { name: 'Counter: 0x100, 8 bytes', id: '100', data: '00 00 00 00 CA FE 00 00', counter: true },
  { name: 'OBD-II request engine RPM: 0x7DF', id: '7DF', data: '02 01 0C 00 00 00 00 00' },
  { name: 'UDS diagnostic session: 0x18DA10F1 (ext.)', id: '18DA10F1', ext: true, data: '02 10 03 00 00 00 00 00' },
  { name: 'Remote frame: 0x321, DLC 2', id: '321', rtr: true, data: '00 00' },
  { name: 'CAN FD: 0x1F0, 64 bytes, BRS', id: '1F0', fd: true, brs: true,
    data: Array.from({ length: 64 }, (_, i) => hex(i, 2)).join(' ') },
  { name: 'CAN FD: 0x1F1, 12 bytes, no BRS', id: '1F1', fd: true, brs: false, data: '01 02 03 04 05 06 07 08 09 0A 0B 0C' },
];
let presets = [];

// ---------- state ----------
let gs = null;
let connecting = false;
const chUi = [];          // per channel: { el, stats }
let cyclicTimer = null;
let counter = 0;

// ---------- notices ----------
function notice(msg, kind = 'warn') {
  const n = $('#notice');
  if (!msg) { n.hidden = true; return; }
  n.className = `notice ${kind === 'error' ? 'error' : ''}`;
  n.innerHTML = msg;
  n.hidden = false;
}
function txStatus(msg, bad = false) {
  const s = $('#tx-status');
  s.textContent = msg;
  s.style.color = bad ? 'var(--bad)' : '';
}

function explainOpenError(e) {
  const m = String(e?.message || e);
  if (/linux/i.test(navigator.userAgent) && /claim|busy|access/i.test(m)) {
    return `Could not claim the adapter (${m}). On Linux the <code>gs_usb</code> kernel driver owns it: use SocketCAN, or
      release it first with <code>echo -n "$(basename $(readlink -f /sys/class/net/can0/device))" | sudo tee /sys/bus/usb/drivers/gs_usb/unbind</code>
      (needs a udev rule that gives your user access to 1209:ca01).`;
  }
  if (/claim|access|busy/i.test(m)) {
    return `Could not open the adapter (${m}). Is another program using it (Cangaroo, python-can, another browser tab)? Close it and try again.`;
  }
  return `Could not open the adapter: ${m}`;
}

// ---------- channel cards ----------
function buildChannels(n) {
  const host = $('#channels');
  host.innerHTML = '';
  chUi.length = 0;
  for (let ch = 0; ch < n; ch++) {
    const el = $('#channel-tpl').content.firstElementChild.cloneNode(true);
    $('.ch-name', el).textContent = `CAN${ch + 1}`;
    const s = chSettings(ch);
    $('.bitrate', el).value = s.bitrate;
    $('.sp', el).value = s.sp;
    $('.fd', el).checked = s.fd;
    $('.dbitrate', el).value = s.dbitrate;
    $('.dsp', el).value = s.dsp;
    $('.listen', el).checked = s.listen;
    $('.loop', el).checked = s.loop;
    const sync = () => {
      Object.assign(chSettings(ch), {
        bitrate: +$('.bitrate', el).value, sp: +$('.sp', el).value, fd: $('.fd', el).checked,
        dbitrate: +$('.dbitrate', el).value, dsp: +$('.dsp', el).value,
        listen: $('.listen', el).checked, loop: $('.loop', el).checked,
      });
      $('.dbitrate', el).disabled = $('.dsp', el).disabled = !$('.fd', el).checked || isStarted(ch);
      saveSettings();
    };
    el.addEventListener('change', sync);
    $('.start', el).addEventListener('click', () => toggleChannel(ch));
    let blinking = false;
    $('.identify', el).addEventListener('click', async () => {
      blinking = !blinking;
      try { await gs.identify(ch, blinking); } catch (e) { notice(`Identify failed: ${e.message}`, 'error'); }
      $('.identify', el).classList.toggle('active', blinking);
    });
    host.appendChild(el);
    chUi.push({ el, stats: { rx: 0, tx: 0, err: 0, lastRx: 0, lastTx: 0, rxRate: 0, txRate: 0 } });
    sync();
  }
  const sel = $('#tx-ch');
  sel.innerHTML = '';
  if (!imported) setDumpChannels(chUi.map((_, ch) => ch));
  for (let ch = 0; ch < n; ch++) {
    sel.add(new Option(`CAN${ch + 1}`, ch));
  }
  sel.value = Math.min(settings.txChannel ?? 0, n - 1);
  $('#catalog-channel').replaceChildren(...Array.from(sel.options, (o) => new Option(o.text, o.value)));
  refreshControls();
}

const isStarted = (ch) => !!gs?.channels[ch]?.started;

function refreshControls() {
  chUi.forEach(({ el }, ch) => {
    const started = isStarted(ch);
    const start = $('.start', el);
    start.disabled = !gs;
    start.textContent = started ? 'Stop' : 'Start';
    start.classList.toggle('primary', !started);
    el.querySelectorAll('select, input').forEach((i) => { i.disabled = started || !gs; });
    if (!started && gs) $('.dbitrate', el).disabled = $('.dsp', el).disabled = !$('.fd', el).checked;
    const ident = $('.identify', el);
    ident.hidden = !(gs && gs.has(ch, FEATURE.IDENTIFY));
    ident.disabled = !gs;
    $('.listen', el).closest('label').hidden = gs && !gs.has(ch, FEATURE.LISTEN_ONLY);
    $('.loop', el).closest('label').hidden = gs && !gs.has(ch, FEATURE.LOOP_BACK);
    if (!started) setBadge(ch, gs ? 'stopped' : 'offline');
  });
  const ch = +$('#tx-ch').value;
  const canSend = gs && isStarted(ch);
  $('#tx-send').disabled = !canSend;
  $('#tx-cycle').disabled = !canSend && !cyclicTimer;
  $('#connect').hidden = !!gs;
  $('#disconnect').hidden = !gs;
  // Both send forms use the same channel.
  $('#catalog-channel').value = $('#tx-ch').value;
  $('#catalog-channel').disabled = !!cyclicTimer;
  catalog.refresh();
}

function setBadge(ch, state, txerr, rxerr) {
  const b = $('.state', chUi[ch].el);
  b.textContent = state + (txerr !== undefined && state !== 'stopped' ? ` · TEC ${txerr} REC ${rxerr}` : '');
  b.className = 'badge state ' + ({ 'error-active': 'ok', 'error-warning': 'warn', 'error-passive': 'warn', 'bus-off': 'bad' }[state] ?? '');
}

async function toggleChannel(ch) {
  const el = chUi[ch].el;
  try {
    if (isStarted(ch)) {
      if (cyclicTimer && +$('#tx-ch').value === ch) stopCyclic();
      await gs.stop(ch);
      chSettings(ch).running = false;
      $('.timing', el).textContent = '';
    } else {
      const s = chSettings(ch);
      const { nominal, data } = await gs.start(ch, {
        bitrate: s.bitrate, samplePoint: s.sp, fd: s.fd, dbitrate: s.dbitrate, dSamplePoint: s.dsp,
        listenOnly: s.listen, loopback: s.loop,
      });
      s.running = true;
      const t = (x) => `${fmtRate(x.bitrate)}bit/s @ ${(x.samplePoint * 100).toFixed(1)} %`;
      $('.timing', el).textContent = t(nominal) + (data ? `  ·  data ${t(data)}` : '') +
        (s.listen ? '  ·  listen only' : '') + (s.loop ? '  ·  loopback' : '');
      setBadge(ch, 'error-active', 0, 0);
    }
    saveSettings();
    notice('');
  } catch (e) {
    notice(`CAN${ch + 1}: ${e.message}`, 'error');
  }
  refreshControls();
}

// ---------- connect ----------
async function connect(device) {
  if (gs || connecting) return;
  connecting = true;
  let g;
  try {
    g = device ? new GsUsb(device) : await GsUsb.request();
    await g.open();
  } catch (e) {
    connecting = false;
    if (e?.name === 'NotFoundError') return; // chooser cancelled
    notice(explainOpenError(e), 'error');
    try { await g?.close(); } catch { /* ignore */ }
    return;
  }
  gs = g;
  connecting = false;
  gs.onFrame = onFrame;
  gs.onError = (e) => { if (gs) notice(`USB error: ${e.message}`, 'error'); };
  const c0 = gs.channels[0].bt;
  $('#devinfo').textContent = `${gs.product ?? 'gs_usb'} · ${gs.channels.length} ch · ${c0.fclk / 1e6} MHz · SN ${gs.serial ?? '?'}`;
  $('#devinfo').classList.remove('muted');
  buildChannels(gs.channels.length);
  notice('');
  resetDumpClock();
  gs.startReading();
  for (let ch = 0; ch < gs.channels.length; ch++) if (chSettings(ch).running) await toggleChannel(ch);
}

async function disconnect(gone = false) {
  stopCyclic();
  const g = gs;
  gs = null;
  if (g && !gone) {
    const running = g.channels.map((c) => c.started);
    await g.close();
    running.forEach((r, ch) => { chSettings(ch).running = r; });  // restart them on the next connect
    saveSettings();
  } else if (g) {
    g.stopReading();
  }
  $('#devinfo').textContent = gone ? 'adapter unplugged' : 'not connected';
  $('#devinfo').classList.add('muted');
  chUi.forEach(({ el }) => { $('.timing', el).textContent = ''; });
  refreshControls();
}

// ---------- candump ----------
const MAX_LINES = 5000;
const MAX_DOM = 1500;
const lines = [];
let imported = null;
let page = 0;
let pendingRender = [];

function setDumpChannels(channels) {
  const select = $('#dump-ch');
  select.replaceChildren(new Option('all channels', 'all'));
  for (const ch of channels) select.add(new Option(`CAN${ch + 1}`, ch));
}

let paused = false;
let ts0 = null;         // first timestamp (µs) on our clock
let wall0 = 0;
let hwLast = null, hwWraps = 0;

function resetDumpClock() { ts0 = null; hwLast = null; hwWraps = 0; }

function frameTime(f) {
  let us;
  if (f.timestampUs !== null && f.timestampUs !== undefined) {
    if (hwLast !== null && f.timestampUs < hwLast && hwLast - f.timestampUs > 0x80000000) hwWraps++;
    hwLast = f.timestampUs;
    us = hwWraps * 0x100000000 + f.timestampUs;
  } else {
    us = performance.now() * 1000;
  }
  if (ts0 === null) { ts0 = us; wall0 = Date.now() * 1000; }
  return us - ts0;
}

function onFrame(f) {
  f.t = frameTime(f);
  const st = chUi[f.channel]?.stats;
  if (st) st[f.dir === 'rx' ? 'rx' : f.dir === 'tx' ? 'tx' : 'err']++;
  if (f.dir === 'err') {
    const m = f.text.match(/(error-active|error-warning|error-passive|bus-off)/);
    const c = f.text.match(/tec=(\d+) rec=(\d+)/);
    if (m) setBadge(f.channel, m[1], c?.[1], c?.[2]);
  }
  if (f.overflow) notice(`CAN${f.channel + 1}: the adapter dropped frames (RX overflow).`);
  transfer?.onFrame(f);
  track(f);
  lines.push(f);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
  if (!paused && !imported) {
    pendingRender.push(f);
    if (pendingRender.length === 1) requestAnimationFrame(flushRender);
  }
}

function parseFilter() {
  const txt = $('#dump-filter').value.trim();
  if (!txt) return null;
  const ranges = [];
  for (const part of txt.split(/[\s,;]+/).filter(Boolean)) {
    const [a, b] = part.split('-').map((x) => parseInt(x, 16));
    if (!Number.isNaN(a)) ranges.push([a, Number.isNaN(b) || b === undefined ? a : b]);
  }
  return ranges.length ? ranges : null;
}
let filterRanges = null;

function visible(f) {
  const ch = $('#dump-ch').value;
  if (ch !== 'all' && +ch !== f.channel) return false;
  if (f.dir === 'tx' && !$('#dump-tx').checked) return false;
  if (f.dir === 'err') return $('#dump-err').checked;
  if (filterRanges && !filterRanges.some(([a, b]) => f.id >= a && f.id <= b)) return false;
  return true;
}

function formatLine(f) {
  const t = `(${(f.t / 1e6).toFixed(6).padStart(11)})`;
  const ch = `CAN${f.channel + 1}`;
  if (f.dir === 'err') return { cls: 'err', text: `${t}  ${ch}  ERR  ${f.text}` };
  const dir = f.dir === 'tx' ? 'TX' : 'RX';
  const kind = f.fd ? `FD ${f.brs ? 'B' : '-'}${f.esi ? 'E' : '-'}` : 'CC --';
  const id = f.ext ? hex(f.id, 8) : hex(f.id, 3).padStart(8);
  const len = `[${f.rtr ? `R${f.len}` : f.len}]`.padStart(5);
  let data = f.rtr ? 'remote request' : hexBytes(f.data);
  if ($('#dump-ascii').checked && !f.rtr) {
    data = data.padEnd(f.fd ? 0 : 23) + "  '" + Array.from(f.data, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : '.')).join('') + "'";
  }
  return { cls: f.dir === 'tx' ? 'tx' : '', text: `${t}  ${ch}  ${dir}  ${kind}  ${id}  ${len}  ${data}` };
}

// Frames stay one line each. A click opens the decoded message below, with all its frames if it was split.
const opened = new Set(); // frames with an open message
const rows = new WeakMap(); // frame -> its line on the page

function lineEl(f) {
  const { cls, text } = formatLine(f);
  const d = document.createElement('div');
  if (cls) d.className = cls;
  d.textContent = text;
  d.frame = f;
  rows.set(f, d);
  if (f.dir !== 'err' && !f.rtr) {
    d.classList.add('inspectable');
    d.title = 'Show or hide the decoded message';
    d.onclick = (e) => {
      if (!e.target.closest('.details') && !window.getSelection().toString()) toggle(f);
    };
    if (opened.size) showMessage(f, d);
  }
  return d;
}

function toggle(f) {
  const group = framesOf(f), box = $('#dump'), row = rows.get(f);
  const open = !opened.has(f), top = row.getBoundingClientRect().top;
  // A message is open below one of its frames at a time.
  group.forEach((g) => opened.delete(g));
  if (open) opened.add(f);
  group.forEach((g) => { if (rows.has(g)) showMessage(g, rows.get(g)); });
  // Keep the clicked line in place, then reveal as much of the message as fits.
  box.scrollTop += row.getBoundingClientRect().top - top;
  const line = row.getBoundingClientRect(), view = box.getBoundingClientRect();
  if (open) box.scrollTop += Math.min(Math.max(0, line.bottom - view.top - box.clientHeight), line.top - view.top);
}

function showMessage(f, row) {
  const open = opened.has(f), group = framesOf(f);
  row.classList.toggle('open', open);
  row.classList.toggle('member', group.length > 1 && group.some((g) => opened.has(g)));
  $('.details', row)?.remove();
  if (open) row.append(messageEl(f));
}

const SHOWN_FRAMES = 8, SHOWN_BYTES = 64;
function messageEl(f) {
  const { decoded, transfer, done } = inspect(f);
  const add = (parent, tag, cls, text = '') => {
    const e = parent.appendChild(document.createElement(tag));
    e.className = cls;
    e.textContent = text;
    return e;
  };
  const box = document.createElement('div');
  box.className = 'details';
  if (transfer) {
    const { frames, received, data } = transfer, list = add(box, 'div', 'parts');
    const part = (name, info, bytes, cls = '') => {
      add(list, 'span', 'part ' + cls, name);
      add(list, 'span', 'ts', info);
      add(list, 'span', 'bytes', bytes);
    };
    const last = frames.length - 1, skipped = frames.length > SHOWN_FRAMES ? frames.length - SHOWN_FRAMES + 1 : 0;
    frames.forEach((g, i) => {
      if (skipped && i >= last - skipped && i < last) {
        if (i === last - skipped) part('…', '', `${skipped} more consecutive frames`);
        return;
      }
      const name = !last && done ? 'Single' : !i ? 'First' : i === last && done ? 'Last' : 'Consecutive';
      part(name, (g.t / 1e6).toFixed(6), hexBytes(g.data), g === f ? 'current' : '');
    });
    part('Joined', `${received} bytes`, hexBytes(data.subarray(0, Math.min(received, SHOWN_BYTES))) + (received > SHOWN_BYTES ? ' …' : ''), 'joined');
  }
  showDecoded(add(box, 'div', 'decoded'), decoded);
  add(box, 'button', 'small', 'Open in DBC editor ↗').onclick = () => editFrame(f);
  return box;
}

// The open message closest to the top of the page, if any.
const openRow = () => [...opened].map((f) => rows.get(f)).filter((row) => row?.isConnected).sort((a, b) => a.offsetTop - b.offsetTop)[0];
function reveal(row) {
  const box = $('#dump');
  box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - 10;
}

function flushRender() {
  const box = $('#dump'), view = box.getBoundingClientRect();
  // New frames must not push away a message someone is reading.
  const reading = [...opened].some((f) => {
    const line = rows.get(f)?.getBoundingClientRect();
    return line?.height && line.bottom > view.top && line.top < view.bottom;
  });
  const follow = !reading && box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  const frag = document.createDocumentFragment();
  for (const f of pendingRender) if (visible(f)) frag.appendChild(lineEl(f));
  // An open message grows while its frames arrive.
  if (opened.size) {
    const fresh = new Set(pendingRender);
    for (const f of opened) if (rows.has(f) && framesOf(f).some((g) => fresh.has(g))) showMessage(f, rows.get(f));
  }
  pendingRender = [];
  $('.empty', box)?.remove();
  box.appendChild(frag);
  while (box.childElementCount > MAX_DOM) {
    opened.delete(box.firstElementChild.frame);
    box.firstElementChild.remove();
  }
  if (follow) box.scrollTop = box.scrollHeight;
}

function showFilePage() {
  const { name, matches, frames, skipped, missingDate } = imported;
  const first = page * MAX_DOM;
  const slice = matches.slice(first, first + MAX_DOM);
  const box = $('#dump');
  box.replaceChildren(...slice.map(lineEl));
  box.scrollTop = 0;
  if (openRow()) reveal(openRow());
  $('#asc-info').textContent = [
    name, `${slice.length ? first + 1 : 0}–${first + slice.length} of ${matches.length} matching (${frames.length} total)`,
    skipped && `${skipped} invalid frames skipped`,
    missingDate && 'No readable date, using file modification time',
  ].filter(Boolean).join(' · ');
  $('#asc-prev').disabled = page === 0;
  $('#asc-next').disabled = first + MAX_DOM >= matches.length;
}

function setFile(file) {
  imported = file;
  opened.clear();
  if (file) trackAll(file.frames);
  $('#asc-view').hidden = !file;
  $('#dump-pause').hidden = $('#dump-clear').hidden = !!file;
  setDumpChannels(file ? [...new Set(file.frames.map(f => f.channel))].sort((a, b) => a - b) : chUi.map((_, ch) => ch));
  pendingRender = [];
  rerender();
}

function rerender() {
  filterRanges = parseFilter();
  if (imported) {
    imported.matches = imported.frames.filter(visible);
    page = 0;
    showFilePage();
    return;
  }
  const box = $('#dump');
  box.innerHTML = '';
  pendingRender = lines.slice(-MAX_DOM * 2);
  if (!pendingRender.length) {
    box.innerHTML = '<div class="empty">No frames yet. Start a channel, then send something or connect a bus.</div>';
    return;
  }
  flushRender();
  if (openRow()) reveal(openRow());
  else box.scrollTop = box.scrollHeight;
}

function saveLog() {
  const startUs = imported ? imported.startMs * 1000 : wall0;
  const out = (imported?.matches ?? lines.filter(visible)).filter(f => f.dir !== 'err').map((f) => {
    const t = ((startUs + f.t) / 1e6).toFixed(6);
    const id = f.ext ? hex(f.id, 8) : hex(f.id, 3);
    let body;
    if (f.rtr) body = `${id}#R${f.len}`;
    else if (f.fd) body = `${id}##${(f.brs ? 1 : 0) | (f.esi ? 2 : 0)}${hexBytes(f.data).replace(/ /g, '')}`;
    else body = `${id}#${hexBytes(f.data).replace(/ /g, '')}`;
    return `(${t}) can${f.channel} ${body}${f.dir === 'tx' ? ' T' : ' R'}`;
  });
  download(out.join('\n') + '\n', 'log');
}

function download(text, extension) {
  const blob = new Blob([text], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `canhans-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.${extension}`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// stats + state polling, once per second
setInterval(async () => {
  const parts = [];
  chUi.forEach(({ el, stats: s }, ch) => {
    s.rxRate = s.rx - s.lastRx; s.txRate = s.tx - s.lastTx;
    s.lastRx = s.rx; s.lastTx = s.tx;
    $('.counters', el).textContent = `RX ${s.rx} (${s.rxRate}/s) · TX ${s.tx} (${s.txRate}/s)` + (s.err ? ` · ${s.err} err` : '');
    parts.push(`CAN${ch + 1}: ${s.rx} RX, ${s.tx} TX`);
  });
  $('#dump-stats').textContent = [...parts, `${lines.length} live frames buffered`, ...(paused ? ['PAUSED'] : [])].join('  ·  ');
  if (!gs) return;
  for (let ch = 0; ch < gs.channels.length; ch++) {
    if (!isStarted(ch) || !gs.has(ch, FEATURE.GET_STATE)) continue;
    try {
      const st = await gs.getState(ch);
      if (isStarted(ch)) setBadge(ch, st.state, st.txerr, st.rxerr);
    } catch { /* device going away */ }
  }
}, 1000);

// ---------- send ----------
function parseHexBytes(txt) {
  const clean = txt.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (clean.length % 2) throw new Error('data needs an even number of hex digits');
  return Uint8Array.from(clean.match(/../g) ?? [], (b) => parseInt(b, 16));
}

function buildFrame() {
  const idTxt = $('#tx-id').value.trim().replace(/^0x/i, '');
  if (!/^[0-9a-f]+$/i.test(idTxt)) throw new Error('ID must be hex, e.g. 123');
  const id = parseInt(idTxt, 16);
  const ext = $('#tx-ext').checked || id > 0x7ff;
  const fd = $('#tx-fd').checked;
  const rtr = $('#tx-rtr').checked && !fd;
  let data = parseHexBytes($('#tx-data').value);
  if ($('#tx-counter').checked && !rtr) {
    if (data.length < 4) { const d = new Uint8Array(4); d.set(data); data = d; }
    new DataView(data.buffer).setUint32(0, counter >>> 0, false);
  }
  const max = fd ? 64 : 8;
  if (data.length > max) throw new Error(`${fd ? 'CAN FD' : 'classic CAN'} carries at most ${max} bytes (got ${data.length})`);
  if (fd) {
    const len = dlcToLen(lenToDlc(data.length));
    if (len !== data.length) { const d = new Uint8Array(len); d.set(data); data = d; }
  }
  return { id, ext, fd, brs: fd && $('#tx-brs').checked, rtr, data };
}

let sending = false;
async function sendOnce() {
  if (!gs) return false;
  if (sending) {
    if (transfer) txStatus('A long message is being sent.', true);
    return false;
  }
  const ch = +$('#tx-ch').value;
  sending = true;
  try {
    const f = buildFrame();
    await gs.send(ch, f);
    counter++;
    txStatus(`sent ${f.ext ? hex(f.id, 8) : hex(f.id, 3)} on CAN${ch + 1}${cyclicTimer ? ` · ${counter} total` : ''}`);
    return true;
  } catch (e) {
    txStatus(e.message, true);
    return false;
  } finally {
    sending = false;
  }
}

function startCyclic() {
  const period = Math.max(1, +$('#tx-period').value || 100);
  cyclicTimer = setInterval(async () => {
    if (!(await sendOnce()) && cyclicTimer) stopCyclic();
  }, period);
  $('#tx-cycle').textContent = 'Stop cyclic';
  $('#tx-cycle').classList.add('active');
  refreshControls();
}
function stopCyclic() {
  if (cyclicTimer) clearInterval(cyclicTimer);
  cyclicTimer = null;
  $('#tx-cycle').textContent = 'Start cyclic';
  $('#tx-cycle').classList.remove('active');
  refreshControls();
}

function fillPresets(selectName) {
  presets = [...BUILTIN_PRESETS, ...customPresets.map((p) => ({ ...p, custom: true }))];
  const sel = $('#tx-preset');
  sel.innerHTML = '';
  sel.add(new Option('— custom —', ''));
  presets.forEach((p, i) => sel.add(new Option((p.custom ? '★ ' : '') + p.name, i)));
  if (selectName) sel.value = presets.findIndex((p) => p.name === selectName);
  $('#tx-delete').hidden = !presets[sel.value]?.custom;
}

function applyPreset(i) {
  const p = presets[i];
  $('#tx-delete').hidden = !p?.custom;
  if (!p) return;
  $('#tx-id').value = p.id;
  $('#tx-data').value = p.data;
  $('#tx-ext').checked = !!p.ext;
  $('#tx-fd').checked = !!p.fd;
  $('#tx-brs').checked = p.brs ?? true;
  $('#tx-rtr').checked = !!p.rtr;
  $('#tx-counter').checked = !!p.counter;
  counter = 0;
  syncTxChecks();
}

function syncTxChecks() {
  $('#tx-brs').disabled = !$('#tx-fd').checked;
  $('#tx-rtr').disabled = $('#tx-fd').checked;
}

// ---------- wiring ----------
$('#connect').addEventListener('click', () => connect());
$('#disconnect').addEventListener('click', () => disconnect());
$('#tx-send').addEventListener('click', sendOnce);
$('#tx-cycle').addEventListener('click', () => (cyclicTimer ? stopCyclic() : startCyclic()));
$('#tx-ch').addEventListener('change', () => { settings.txChannel = +$('#tx-ch').value; saveSettings(); refreshControls(); });
$('#catalog-channel').addEventListener('change', () => {
  $('#tx-ch').value = $('#catalog-channel').value;
  $('#tx-ch').dispatchEvent(new Event('change'));
});
$('#tx-preset').addEventListener('change', (e) => applyPreset(e.target.value));
['#tx-id', '#tx-data'].forEach((s) => $(s).addEventListener('input', () => { $('#tx-preset').value = ''; $('#tx-delete').hidden = true; }));
['#tx-ext', '#tx-fd', '#tx-brs', '#tx-rtr', '#tx-counter'].forEach((s) => $(s).addEventListener('change', syncTxChecks));
$('#tx-data').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendOnce(); });
$('#tx-id').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendOnce(); });
$('#tx-save').addEventListener('click', () => {
  let f;
  try { f = buildFrame(); } catch (e) { txStatus(e.message, true); return; }
  const name = prompt('Name for this preset:', `${f.ext ? hex(f.id, 8) : hex(f.id, 3)}: ${$('#tx-data').value.trim().slice(0, 30)}`);
  if (!name) return;
  const p = {
    name, id: $('#tx-id').value.trim(), data: $('#tx-data').value.trim(), ext: $('#tx-ext').checked,
    fd: $('#tx-fd').checked, brs: $('#tx-brs').checked, rtr: $('#tx-rtr').checked, counter: $('#tx-counter').checked,
  };
  const i = customPresets.findIndex((x) => x.name === name);
  if (i >= 0) customPresets[i] = p; else customPresets.push(p);
  localStorage.setItem('canhans.presets', JSON.stringify(customPresets));
  fillPresets(name);
});
$('#tx-delete').addEventListener('click', () => {
  const p = presets[$('#tx-preset').value];
  if (!p?.custom) return;
  customPresets.splice(customPresets.findIndex((x) => x.name === p.name), 1);
  localStorage.setItem('canhans.presets', JSON.stringify(customPresets));
  fillPresets();
});

$('#dump-pause').addEventListener('click', (e) => {
  paused = !paused;
  e.target.textContent = paused ? 'Resume' : 'Pause';
  e.target.classList.toggle('active', paused);
  if (!paused) rerender();
});
$('#dump-clear').addEventListener('click', () => {
  lines.length = 0;
  opened.clear();
  chUi.forEach(({ stats }) => Object.assign(stats, { rx: 0, tx: 0, err: 0, lastRx: 0, lastTx: 0 }));
  resetDumpClock();
  rerender();
});
$('#dump-save').addEventListener('click', saveLog);
$('#asc-save').addEventListener('click', () => {
  const frames = imported?.matches ?? lines.filter(visible);
  if (!frames.length) return notice('No matching frames to export.');
  download(writeAsc(frames, imported?.startMs ?? wall0 / 1000), 'asc');
});
$('#asc-open').addEventListener('click', () => $('#asc-file').click());
$('#asc-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = '';
  try {
    const log = readAsc(await file.text());
    log.missingDate = !Number.isFinite(log.startMs);
    if (log.missingDate) log.startMs = file.lastModified;
    setFile({ ...log, name: file.name });
    notice('');
  } catch (error) {
    notice(`ASC import failed: ${error.message}`, 'error');
  }
});
$('#asc-prev').addEventListener('click', () => { page--; showFilePage(); });
$('#asc-next').addEventListener('click', () => { page++; showFilePage(); });
$('#asc-close').addEventListener('click', () => setFile(null));
['#dump-ch', '#dump-tx', '#dump-err', '#dump-ascii'].forEach((s) => $(s).addEventListener('change', rerender));
$('#dump-filter').addEventListener('input', rerender);

// ---------- start ----------
function sendState(frame) {
  const ch = +$('#tx-ch').value, mode = gs?.channels[ch]?.mode ?? 0;
  let reason = '';
  if (cyclicTimer) reason = 'Stop cyclic sending first.';
  else if (!gs) reason = 'Connect the adapter to send.';
  else if (!isStarted(ch)) reason = 'Start this channel to send.';
  else if (mode & FEATURE.LISTEN_ONLY) reason = 'This channel is listen only.';
  else if (frame?.fd && !(mode & FEATURE.FD)) reason = 'Start this channel with CAN FD to send this message.';
  return { ch, channel: `CAN${ch + 1}`, reason, cyclic: !!cyclicTimer };
}
// The long message being sent. It ends early when stopped or when its channel goes away.
let transfer = null;
async function sendLong(ch, frame, progress) {
  const { frames, reply, gap } = frame.split, adapter = gs;
  const flow = reply && createFlow();
  let confirm, stopped = false;
  const active = () => !stopped && gs === adapter && isStarted(ch);
  transfer = {
    onFrame(f) {
      if (f.channel !== ch) return;
      if (f.dir === 'tx') confirm?.();
      else if (flow && f.dir === 'rx' && f.id === reply.id && !!f.ext === reply.ext) flow.push(f.data);
    },
    stop() { stopped = true; flow?.stop(); confirm?.(); },
  };
  try {
    await sendFrames(frames, {
      flow, gap, progress,
      cancelled: () => !active(),
      async send(data) {
        // The next frame waits until the adapter reports this one as sent.
        const sent = new Promise((resolve) => { confirm = () => resolve(true); });
        await adapter.send(ch, { id: frame.id, ext: frame.ext, fd: frame.fd, brs: frame.brs, rtr: false, data });
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, 1000); });
        const ok = await Promise.race([sent, late]);
        clearTimeout(timer);
        if (!ok) throw new Error('No node on the bus acknowledges the frames');
      },
    });
  } finally {
    transfer = null;
  }
}
const catalog = setupCatalog({
  stop: () => transfer?.stop(),
  state: sendState,
  async send(frame, progress) {
    const { ch, channel, reason } = sendState(frame);
    if (reason) throw new Error(reason);
    if (sending) throw new Error('Another frame is being sent.');
    sending = true;
    try {
      if (frame.split) await sendLong(ch, frame, progress);
      else await gs.send(ch, frame);
      const parts = frame.split ? ` in ${frame.split.frames.length} frames` : '';
      return `Sent 0x${hex(frame.id, frame.ext ? 8 : 3)}${parts} on ${channel} at ${new Date().toLocaleTimeString()}`;
    } finally {
      sending = false;
    }
  },
  prepare(frame) {
    $('#tx-preset').value = '';
    $('#tx-delete').hidden = true;
    $('#tx-id').value = hex(frame.id, frame.ext ? 8 : 3);
    $('#tx-data').value = hexBytes(frame.data);
    $('#tx-ext').checked = frame.ext;
    $('#tx-fd').checked = frame.fd;
    $('#tx-brs').checked = frame.brs;
    $('#tx-rtr').checked = $('#tx-counter').checked = false;
    counter = 0;
    syncTxChecks();
    txStatus('Copied from the DBC');
    $('.send').scrollIntoView({ block: 'center' });
    $('#tx-data').focus({ preventScroll: true });
  },
});
const { inspect, framesOf, editFrame, track, trackAll } = setupDecoder({
  catalog,
  history: () => ({ recent: lines, file: imported?.frames ?? [] }),
  refresh: () => imported ? showFilePage() : rerender(),
  example: text => {
    const log = readAsc(text);
    $('#dump-filter').value = '';
    $('#dump-tx').checked = true;
    setFile({ ...log, name: 'demo.asc' });
  },
});
fillPresets();
$('#tx-preset').value = 0;
applyPreset(0);
buildChannels(2);
rerender();

if (!('usb' in navigator)) {
  notice(window.isSecureContext
    ? 'This browser has no WebUSB. Use Chrome, Edge, Brave or Opera on Windows, macOS, Android or ChromeOS.'
    : 'WebUSB needs a secure page: open it over https:// or from http://localhost.', 'error');
  $('#connect').disabled = true;
} else {
  // Plug and play: once the adapter has been allowed, connect automatically when it shows up.
  navigator.usb.addEventListener('connect', (e) => {
    if (e.device.vendorId === VID && e.device.productId === PID) connect(e.device);
  });
  navigator.usb.addEventListener('disconnect', (e) => {
    if (gs && e.device === gs.dev) disconnect(true);
  });
  navigator.usb.getDevices().then((devs) => {
    const d = devs.find((x) => x.vendorId === VID && x.productId === PID);
    if (d) connect(d);
  });
}
