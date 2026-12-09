// gs_usb host protocol over WebUSB (works in Chromium browsers and with node-usb's WebUSB).
// Protocol as implemented by CANnectivity (subsys/usb/device_next/class/gs_usb.c) and the Linux gs_usb driver:
// vendor control requests to the interface (wValue = channel), CAN frames on bulk endpoints.

export const VID = 0x1209;
export const PID = 0xca01;

const REQ = {
  HOST_FORMAT: 0, BITTIMING: 1, MODE: 2, BT_CONST: 4, DEVICE_CONFIG: 5, IDENTIFY: 7,
  DATA_BITTIMING: 10, BT_CONST_EXT: 11, GET_STATE: 14,
};

export const FEATURE = {
  LISTEN_ONLY: 1 << 0, LOOP_BACK: 1 << 1, TRIPLE_SAMPLE: 1 << 2, ONE_SHOT: 1 << 3, HW_TIMESTAMP: 1 << 4,
  IDENTIFY: 1 << 5, FD: 1 << 8, BT_CONST_EXT: 1 << 10, TERMINATION: 1 << 11, BERR_REPORTING: 1 << 12,
  GET_STATE: 1 << 13,
};

const MODE_RESET = 0, MODE_START = 1;
const FLAG = { OVERFLOW: 1 << 0, FD: 1 << 1, BRS: 1 << 2, ESI: 1 << 3 };
const ID = { ERR: 1 << 29, RTR: 1 << 30, IDE: 0x80000000 };
const ERR_ID = { CRTL: 1 << 2, BUSOFF: 1 << 6, RESTARTED: 1 << 8, CNT: 1 << 9 };
const ERR_CRTL = { RX_WARNING: 1 << 2, TX_WARNING: 1 << 3, RX_PASSIVE: 1 << 4, TX_PASSIVE: 1 << 5, ACTIVE: 1 << 6 };
const ECHO_RX = 0xffffffff;
const HDR = 12;
const MAX_PENDING_TX = 16;

export const STATES = ['error-active', 'error-warning', 'error-passive', 'bus-off', 'stopped', 'sleeping'];

const DLC_LEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];
export const dlcToLen = (dlc) => DLC_LEN[Math.min(dlc, 15)];
export function lenToDlc(len) {
  const dlc = DLC_LEN.findIndex((l) => l >= len);
  if (dlc < 0) throw new Error(`payload too long (${len} > 64 bytes)`);
  return dlc;
}

// Bit timing like Linux can_calc_bittiming: closest bitrate, then closest sample point, preferring the
// smallest prescaler (most time quanta). sp is the sample point as a fraction (0.875 = 87.5 %).
export function calcBitTiming(bitrate, sp, c) {
  let best = null;
  for (let brp = c.brpMin; brp <= c.brpMax; brp += c.brpInc) {
    const nTq = Math.round(c.fclk / (brp * bitrate));
    if (nTq < 1 + c.tseg1Min + c.tseg2Min || nTq > 1 + c.tseg1Max + c.tseg2Max) continue;
    let tseg2 = Math.min(Math.max(nTq - Math.round(sp * nTq), c.tseg2Min), c.tseg2Max);
    let tseg1 = nTq - 1 - tseg2;
    if (tseg1 > c.tseg1Max) { tseg1 = c.tseg1Max; tseg2 = nTq - 1 - tseg1; }
    if (tseg1 < c.tseg1Min) { tseg1 = c.tseg1Min; tseg2 = nTq - 1 - tseg1; }
    if (tseg2 < c.tseg2Min || tseg2 > c.tseg2Max) continue;
    const real = c.fclk / (brp * nTq);
    const rateErr = Math.abs(real - bitrate) / bitrate;
    const spReal = (1 + tseg1) / nTq;
    const spErr = Math.abs(spReal - sp);
    if (!best || rateErr < best.rateErr - 1e-12 ||
        (Math.abs(rateErr - best.rateErr) < 1e-12 && spErr < best.spErr - 1e-12)) {
      best = { brp, tseg1, tseg2, real, rateErr, spReal, spErr };
    }
  }
  if (!best) throw new Error(`bitrate ${bitrate} is not reachable with a ${c.fclk / 1e6} MHz CAN clock`);
  if (best.rateErr > 0.005) throw new Error(`bitrate ${bitrate} off by ${(best.rateErr * 100).toFixed(2)} %`);
  const sjw = Math.max(1, Math.min(Math.floor(best.tseg2 / 2), c.sjwMax));
  const prop = Math.floor(best.tseg1 / 2);
  return {
    brp: best.brp, propSeg: prop, phaseSeg1: best.tseg1 - prop, phaseSeg2: best.tseg2, sjw,
    bitrate: best.real, samplePoint: best.spReal,
  };
}

const u32 = (dv, o) => dv.getUint32(o, true);

function parseBtConst(dv) {
  const c = {
    feature: u32(dv, 0), fclk: u32(dv, 4),
    tseg1Min: u32(dv, 8), tseg1Max: u32(dv, 12), tseg2Min: u32(dv, 16), tseg2Max: u32(dv, 20),
    sjwMax: u32(dv, 24), brpMin: u32(dv, 28), brpMax: u32(dv, 32), brpInc: u32(dv, 36),
  };
  if (dv.byteLength >= 72) {
    c.data = {
      fclk: c.fclk,
      tseg1Min: u32(dv, 40), tseg1Max: u32(dv, 44), tseg2Min: u32(dv, 48), tseg2Max: u32(dv, 52),
      sjwMax: u32(dv, 56), brpMin: u32(dv, 60), brpMax: u32(dv, 64), brpInc: u32(dv, 68),
    };
  }
  return c;
}

function describeError(id, data) {
  const parts = [];
  if (id & ERR_ID.BUSOFF) parts.push('bus-off');
  if (id & ERR_ID.RESTARTED) parts.push('restarted');
  if (id & ERR_ID.CRTL) {
    const b = data[1];
    if (b & ERR_CRTL.ACTIVE) parts.push('error-active');
    if (b & (ERR_CRTL.TX_PASSIVE | ERR_CRTL.RX_PASSIVE)) parts.push('error-passive');
    else if (b & (ERR_CRTL.TX_WARNING | ERR_CRTL.RX_WARNING)) parts.push('error-warning');
  }
  if (id & ERR_ID.CNT) parts.push(`tec=${data[6]} rec=${data[7]}`);
  return parts.join(', ') || 'error';
}

export class GsUsb {
  constructor(usbDevice) {
    this.dev = usbDevice;
    this.channels = [];
    this.pending = new Map(); // echo_id -> sent frame
    this.nextEcho = 0;
    this.reading = false;
    this.onFrame = () => {};
    this.onError = () => {};
  }

  static async request(usb = navigator.usb) {
    const dev = await usb.requestDevice({ filters: [{ vendorId: VID, productId: PID }] });
    return new GsUsb(dev);
  }

  get serial() { return this.dev.serialNumber; }
  get product() { return this.dev.productName; }

  async open() {
    const d = this.dev;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);
    const intf = d.configuration.interfaces.find((i) =>
      i.alternates[0].interfaceClass === 0xff &&
      i.alternates[0].endpoints.some((e) => e.type === 'bulk' && e.direction === 'in'));
    if (!intf) throw new Error('no gs_usb interface found on this device');
    this.ifnum = intf.interfaceNumber;
    const eps = intf.alternates[0].endpoints;
    this.epIn = eps.find((e) => e.direction === 'in' && e.type === 'bulk').endpointNumber;
    const outs = eps.filter((e) => e.direction === 'out' && e.type === 'bulk').map((e) => e.endpointNumber);
    this.epOut = outs.includes(2) ? 2 : outs[0]; // the Linux driver uses OUT endpoint 2
    this.inPacket = eps.find((e) => e.direction === 'in').packetSize || 64;
    await d.claimInterface(this.ifnum);

    const hf = new DataView(new ArrayBuffer(4));
    hf.setUint32(0, 0x0000beef, true);
    await this.ctrlOut(REQ.HOST_FORMAT, 0, hf.buffer);

    const dc = await this.ctrlIn(REQ.DEVICE_CONFIG, 0, 12);
    this.swVersion = u32(dc, 4);
    this.hwVersion = u32(dc, 8);
    const n = dc.getUint8(3) + 1;
    for (let ch = 0; ch < n; ch++) {
      let bt = parseBtConst(await this.ctrlIn(REQ.BT_CONST, ch, 40));
      if (bt.feature & FEATURE.BT_CONST_EXT) bt = parseBtConst(await this.ctrlIn(REQ.BT_CONST_EXT, ch, 72));
      this.channels.push({ ch, bt, features: bt.feature, started: false, mode: 0, hwts: false });
      await this.setMode(ch, MODE_RESET, 0).catch(() => {}); // stop leftovers from a previous session
    }
  }

  async close() {
    this.stopReading();
    for (const c of this.channels) if (c.started) await this.stop(c.ch).catch(() => {});
    try { await this.dev.releaseInterface(this.ifnum); } catch { /* already gone */ }
    try { await this.dev.close(); } catch { /* already gone */ }
  }

  has(ch, f) { return (this.channels[ch].features & f) !== 0; }

  async ctrlOut(request, value, data) {
    const r = await this.dev.controlTransferOut(
      { requestType: 'vendor', recipient: 'interface', request, value, index: this.ifnum }, data);
    if (r.status !== 'ok') throw new Error(`control request ${request} failed (${r.status})`);
  }

  async ctrlIn(request, value, length) {
    const r = await this.dev.controlTransferIn(
      { requestType: 'vendor', recipient: 'interface', request, value, index: this.ifnum }, length);
    if (r.status !== 'ok' || !r.data || r.data.byteLength < length) {
      throw new Error(`control request ${request} failed (${r.status})`);
    }
    return r.data;
  }

  async setMode(ch, mode, flags) {
    const b = new DataView(new ArrayBuffer(8));
    b.setUint32(0, mode, true);
    b.setUint32(4, flags, true);
    await this.ctrlOut(REQ.MODE, ch, b.buffer);
  }

  async setTiming(request, ch, t) {
    const b = new DataView(new ArrayBuffer(20));
    [t.propSeg, t.phaseSeg1, t.phaseSeg2, t.sjw, t.brp].forEach((v, i) => b.setUint32(i * 4, v, true));
    await this.ctrlOut(request, ch, b.buffer);
  }

  // cfg: { bitrate, samplePoint, fd, dbitrate, dSamplePoint, listenOnly, loopback }
  async start(ch, cfg) {
    const c = this.channels[ch];
    if (c.started) await this.stop(ch);
    const nominal = calcBitTiming(cfg.bitrate, cfg.samplePoint ?? 0.875, c.bt);
    await this.setTiming(REQ.BITTIMING, ch, nominal);
    let data = null;
    let flags = 0;
    if (cfg.fd) {
      if (!this.has(ch, FEATURE.FD) || !c.bt.data) throw new Error('this channel does not support CAN FD');
      data = calcBitTiming(cfg.dbitrate, cfg.dSamplePoint ?? 0.75, c.bt.data);
      await this.setTiming(REQ.DATA_BITTIMING, ch, data);
      flags |= FEATURE.FD;
    }
    if (cfg.listenOnly) flags |= FEATURE.LISTEN_ONLY;
    if (cfg.loopback) flags |= FEATURE.LOOP_BACK;
    if (this.has(ch, FEATURE.HW_TIMESTAMP)) flags |= FEATURE.HW_TIMESTAMP;
    await this.setMode(ch, MODE_START, flags);
    Object.assign(c, { started: true, mode: flags, hwts: (flags & FEATURE.HW_TIMESTAMP) !== 0, nominal, data });
    return { nominal, data };
  }

  async stop(ch) {
    const c = this.channels[ch];
    await this.setMode(ch, MODE_RESET, 0);
    c.started = false;
    for (const [id, f] of this.pending) if (f.channel === ch) this.pending.delete(id);
  }

  async getState(ch) {
    const dv = await this.ctrlIn(REQ.GET_STATE, ch, 12);
    return { state: STATES[u32(dv, 0)] ?? `state ${u32(dv, 0)}`, rxerr: u32(dv, 4), txerr: u32(dv, 8) };
  }

  async identify(ch, on) {
    const b = new DataView(new ArrayBuffer(4));
    b.setUint32(0, on ? 1 : 0, true);
    await this.ctrlOut(REQ.IDENTIFY, ch, b.buffer);
  }

  pendingCount(ch) {
    let n = 0;
    for (const f of this.pending.values()) if (f.channel === ch) n++;
    return n;
  }

  // frame: { id, ext, rtr, fd, brs, data: Uint8Array }
  async send(ch, frame) {
    const c = this.channels[ch];
    if (!c.started) throw new Error(`CAN${ch + 1} is not started`);
    if (this.pendingCount(ch) >= MAX_PENDING_TX) {
      throw new Error(`TX queue full on CAN${ch + 1}: frames are not acknowledged (no other node on the bus?)`);
    }
    if (frame.fd && !(c.mode & FEATURE.FD)) throw new Error(`CAN${ch + 1} is not started in FD mode`);
    const data = frame.data ?? new Uint8Array(0);
    if (!frame.fd && data.length > 8) throw new Error('classic CAN frames carry at most 8 bytes');
    const maxId = frame.ext ? 0x1fffffff : 0x7ff;
    if (!(frame.id >= 0 && frame.id <= maxId)) throw new Error(`ID out of range (max 0x${maxId.toString(16)})`);
    const dlc = lenToDlc(data.length);
    const len = dlcToLen(dlc);
    const buf = new ArrayBuffer(HDR + (frame.fd ? 64 : 8));
    const dv = new DataView(buf);
    const echo = this.nextEcho;
    this.nextEcho = (this.nextEcho + 1) % 0x7fffffff;
    let id = frame.id;
    if (frame.ext) id |= ID.IDE;
    if (frame.rtr) id |= ID.RTR;
    dv.setUint32(0, echo, true);
    dv.setUint32(4, id >>> 0, true);
    dv.setUint8(8, dlc);
    dv.setUint8(9, ch);
    dv.setUint8(10, (frame.fd ? FLAG.FD : 0) | (frame.fd && frame.brs ? FLAG.BRS : 0));
    const payload = new Uint8Array(len);
    payload.set(data);
    if (!frame.rtr) new Uint8Array(buf, HDR).set(payload);
    const sent = { ...frame, channel: ch, dlc, len, data: payload };
    this.pending.set(echo, sent);
    const r = await this.dev.transferOut(this.epOut, buf);
    if (r.status !== 'ok') {
      this.pending.delete(echo);
      throw new Error(`USB transfer failed (${r.status})`);
    }
    return sent;
  }

  // Queued IN transfers fail once the device is closed or unplugged; nobody waits for them any more.
  stopReading() {
    this.reading = false;
    for (const p of this.inQueue ?? []) p.catch(() => {});
  }

  // Keeps several IN transfers queued so no frame waits for a USB round trip; completes in order.
  async startReading() {
    if (this.reading) return;
    this.reading = true;
    const size = HDR + 64 + 4;
    const queue = (this.inQueue = []);
    const submit = () => queue.push(this.dev.transferIn(this.epIn, Math.ceil(size / this.inPacket) * this.inPacket));
    for (let i = 0; i < 4; i++) submit();
    while (this.reading) {
      let r;
      try {
        r = await queue.shift();
      } catch (e) {
        if (this.reading) { this.stopReading(); this.onError(e); }
        break;
      }
      if (this.reading) submit();
      if (r.status === 'stall') { await this.dev.clearHalt('in', this.epIn).catch(() => {}); continue; }
      if (r.status !== 'ok' || !r.data) continue;
      try { this.parse(r.data); } catch (e) { this.onError(e); }
    }
  }

  parse(dv) {
    let off = 0;
    while (dv.byteLength - off >= HDR + 8) {
      const echo = u32(dv, off);
      const rawId = u32(dv, off + 4);
      const dlc = dv.getUint8(off + 8);
      const ch = dv.getUint8(off + 9);
      const flags = dv.getUint8(off + 10);
      const c = this.channels[ch];
      if (!c) return;
      const fd = (flags & FLAG.FD) !== 0;
      const dataSize = fd ? 64 : 8;
      const size = HDR + dataSize + (c.hwts ? 4 : 0);
      const ts = c.hwts && dv.byteLength - off >= size ? u32(dv, off + HDR + dataSize) : null;
      const base = { channel: ch, timestampUs: ts, overflow: (flags & FLAG.OVERFLOW) !== 0 };
      if (echo !== ECHO_RX) {
        const sent = this.pending.get(echo);
        this.pending.delete(echo);
        if (sent) this.onFrame({ ...sent, ...base, dir: 'tx' });
      } else if (rawId & ID.ERR) {
        const data = new Uint8Array(dv.buffer, dv.byteOffset + off + HDR, 8).slice();
        this.onFrame({ ...base, dir: 'err', id: rawId & 0x1fffffff, data, text: describeError(rawId, data) });
      } else {
        const ext = (rawId & ID.IDE) !== 0;
        const rtr = (rawId & ID.RTR) !== 0;
        const len = dlcToLen(dlc);
        const data = rtr ? new Uint8Array(0)
          : new Uint8Array(dv.buffer, dv.byteOffset + off + HDR, Math.min(len, dataSize)).slice();
        this.onFrame({
          ...base, dir: 'rx', id: rawId & (ext ? 0x1fffffff : 0x7ff), ext, rtr, fd,
          brs: (flags & FLAG.BRS) !== 0, esi: (flags & FLAG.ESI) !== 0, dlc, len, data,
        });
      }
      off += size;
    }
  }
}
