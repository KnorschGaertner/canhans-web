import { dlcToLen, lenToDlc } from './gs_usb.js';

const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');
const days = 'Sun Mon Tue Wed Thu Fri Sat'.split(' ');
const pad = (n, width = 2) => String(n).padStart(width, '0');
const hex = (n) => n.toString(16).toUpperCase();

function formatDate(ms) {
  const d = new Date(ms);
  const time = [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => pad(n)).join(':');
  return `${days[d.getDay()]} ${months[d.getMonth()]} ${pad(d.getDate())} ${time}.${pad(d.getMilliseconds(), 3)} ${d.getFullYear()}`;
}

function parseDate(value) {
  // ASC uses local time, sometimes with German weekday and month names.
  const parts = value.split(/\s+/);
  const month = { Mär: 'Mar', Mrz: 'Mar', Mai: 'May', Okt: 'Oct', Dez: 'Dec' }[parts[1]] ?? parts[1];
  return Date.parse([month, ...parts.slice(2)].join(' '));
}

export function writeAsc(frames, startMs) {
  const date = formatDate(startMs);
  const out = [`date ${date}`, 'base hex  timestamps absolute', 'internal events logged',
    `Begin Triggerblock ${date}`, '   0.000000 Start of measurement'];
  for (const f of frames) {
    const time = (f.t / 1e6).toFixed(6).padStart(11);
    const ch = f.channel + 1;
    if (f.dir === 'err') {
      out.push(`${time} ${ch}  ErrorFrame`);
      continue;
    }
    const id = hex(f.id) + (f.ext ? 'x' : '');
    const dir = f.dir === 'tx' ? 'Tx' : 'Rx';
    const bytes = f.rtr ? '' : Array.from(f.data, b => hex(b).padStart(2, '0')).join(' ');
    if (f.fd) {
      const flags = 0x1000 | (f.brs ? 0x2000 : 0) | (f.esi ? 0x4000 : 0);
      // No symbolic name, measured frame duration, bit count, CRC or bit timing.
      out.push(`${time} CANFD ${ch} ${dir} ${id}  ${+!!f.brs} ${+!!f.esi} ${hex(lenToDlc(f.len))} ${f.len} ${bytes} 0 0 ${hex(flags)} 0 0 0 0 0`);
    } else {
      out.push(`${time} ${ch}  ${id.padEnd(15)} ${dir}   ${f.rtr ? 'r' : 'd'} ${f.len} ${bytes}`.trimEnd());
    }
  }
  return [...out, 'End TriggerBlock', ''].join('\r\n');
}

function number(token, base, max) {
  const pattern = base === 16 ? /^[\da-f]+$/i : /^\d+$/;
  if (!pattern.test(token)) throw new Error('Invalid number');
  const n = parseInt(token, base);
  if (n > max) throw new Error('Out of range');
  return n;
}

function readFrame(fields, base, t) {
  const fd = /^CANFD$/i.test(fields[0]);
  let i = fd ? 1 : 0;
  if (!/^\d+$/.test(fields[i])) return;
  const channel = number(fields[i++], 10, 65535) - 1;
  if (channel < 0) throw new Error('Invalid channel');
  if (/^ErrorFrame$/i.test(fields[i])) return { t, channel, dir: 'err', text: 'ErrorFrame' };
  if (!fd && !/^(rx|tx)$/i.test(fields[i + 1])) return; // Statistics and other events
  const dir = fields[fd ? i : i + 1]?.toLowerCase();
  const rawId = fields[fd ? i + 1 : i];
  i += 2;
  if (dir !== 'rx' && dir !== 'tx') throw new Error('Invalid direction');
  const ext = /x$/i.test(rawId);
  const id = number(rawId.replace(/x$/i, ''), base, ext ? 0x1fffffff : 0x7ff);
  let brs = false, esi = false, rtr = false, len;
  if (fd) {
    if (!/^[01]$/.test(fields[i])) i++; // optional symbolic name
    brs = !!number(fields[i++], 10, 1);
    esi = !!number(fields[i++], 10, 1);
    const dlc = number(fields[i++], base, 15);
    len = number(fields[i++], 10, 64);
    if (dlcToLen(dlc) !== len) throw new Error('DLC mismatch');
  } else {
    const kind = fields[i++]?.toLowerCase();
    if (kind !== 'd' && kind !== 'r') throw new Error('Invalid frame type');
    rtr = kind === 'r';
    len = rtr && (!fields[i] || /^Length$/i.test(fields[i])) ? 0 : number(fields[i++], base, 8);
  }
  const data = new Uint8Array(rtr ? 0 : len);
  for (let j = 0; j < data.length; j++) data[j] = number(fields[i++], base, 255);
  return { t, channel, dir, id, ext, fd, brs, esi, rtr, len, data };
}

export function readAsc(text) {
  const frames = [];
  let startMs = NaN, base = 16, relative = false, t = 0, skipped = 0, block = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = line.match(/^base\s+(hex|dec)\s+timestamps\s+(absolute|relative)/i);
    if (header) {
      base = header[1].toLowerCase() === 'hex' ? 16 : 10;
      relative = header[2].toLowerCase() === 'relative';
      continue;
    }
    const date = line.match(/^(date|begin\s+triggerblock)\s+(.+)/i);
    if (date) {
      if (date[1].toLowerCase() !== 'date') {
        if (block) throw new Error('Please import one trigger block at a time.');
        block = true;
      }
      const ms = parseDate(date[2]);
      if (Number.isFinite(ms)) startMs = ms;
      continue;
    }
    const event = line.match(/^(-?\d+(?:\.\d+)?)\s+(.+)/);
    if (!event) continue;
    // Relative deltas include status events even when we do not display them.
    const us = Math.round(Number(event[1]) * 1e6);
    t = relative ? t + us : us;
    if (!Number.isSafeInteger(t)) throw new Error('Invalid ASC timestamp.');
    try {
      const frame = readFrame(event[2].split(/\s+/), base, t);
      if (frame) frames.push(frame);
    } catch { skipped++; }
  }
  if (!frames.length) throw new Error('No readable CAN frames in this file.');
  return { frames, startMs, skipped };
}
