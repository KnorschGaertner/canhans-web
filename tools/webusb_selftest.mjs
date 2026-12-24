// Hardware self-test for gs_usb.js: drives a real CANhans with the same code the web page uses,
// through node-usb's WebUSB implementation.
//
//   cd tools && npm install --no-save usb@2 && node webusb_selftest.mjs
//
// Linux: needs read/write access to the USB device (udev rule for 1209:ca01, see README). The gs_usb
// kernel driver is detached for the test; the kernel binds it again when the test exits.
// With a cable between the two DE-9 ports it tests CAN1 <-> CAN2 (classic, extended, remote, FD 12/64
// bytes, a 1000-frame FD burst, ISO-TP messages up to 4095 bytes with flow control); without one it falls back to the internal loopback mode.
import usbPkg from 'usb';
const { WebUSB, findByIds } = usbPkg;
import { GsUsb, FEATURE, VID, PID } from '../gs_usb.js';
import { createAssembler, createFlow, sendFrames, splitMessage } from '../isotp.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const raw = findByIds(VID, PID);
if (!raw) { console.log('CANhans not found'); process.exit(1); }
raw.open();
const itf = raw.interface(0);
const hadDriver = itf.isKernelDriverActive();
if (hadDriver) itf.detachKernelDriver();
raw.close();
console.log('kernel driver detached:', hadDriver);

const webusb = new WebUSB({ allowAllDevices: true });
const gs = await GsUsb.request(webusb);
const frames = [];
gs.onFrame = (f) => frames.push(f);
gs.onError = (e) => console.log('read error:', e.message);
let ok = true;
const check = (cond, msg) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`); if (!cond) ok = false; };
try {
  await gs.open();
  const c = gs.channels[0];
  const feats = Object.entries(FEATURE).filter(([, v]) => c.features & v).map(([k]) => k);
  console.log(`device ${gs.product} SN ${gs.serial} sw ${gs.swVersion} hw ${gs.hwVersion}, ${gs.channels.length} channels, fclk ${c.bt.fclk}`);
  console.log('features:', feats.join(' '));
  check(gs.channels.length === 2, 'two channels');
  gs.startReading();

  const cfg = { bitrate: 500000, fd: true, dbitrate: 2000000 };
  const t0 = await gs.start(0, cfg); await gs.start(1, cfg);
  console.log('timing ch0:', JSON.stringify(t0));
  console.log('state:', JSON.stringify(await gs.getState(0)), JSON.stringify(await gs.getState(1)));

  const tests = [
    { name: 'classic 0x123 DEADBEEF', id: 0x123, data: Uint8Array.of(0xde, 0xad, 0xbe, 0xef) },
    { name: 'extended 0x18DA10F1', id: 0x18da10f1, ext: true, data: Uint8Array.of(2, 0x10, 3) },
    { name: 'remote 0x321 len 2', id: 0x321, rtr: true, data: new Uint8Array(2) },
    { name: 'FD 64 bytes BRS', id: 0x1f0, fd: true, brs: true, data: Uint8Array.from({ length: 64 }, (_, i) => i) },
    { name: 'FD 12 bytes no BRS', id: 0x1f1, fd: true, data: Uint8Array.from({ length: 12 }, (_, i) => 0xa0 + i) },
  ];
  let cable = false;
  for (const [from, to] of [[1, 0], [0, 1]]) {
    for (const t of tests) {
      frames.length = 0;
      await gs.send(from, t);
      await sleep(150);
      const rx = frames.find((f) => f.dir === 'rx' && f.channel === to);
      const tx = frames.find((f) => f.dir === 'tx' && f.channel === from);
      if (!rx && !cable) break;
      cable = true;
      const same = rx && rx.id === t.id && !!rx.ext === !!t.ext && !!rx.rtr === !!t.rtr && !!rx.fd === !!t.fd &&
        !!rx.brs === !!(t.fd && t.brs) && (t.rtr ? rx.len === t.data.length : Buffer.compare(Buffer.from(rx.data), Buffer.from(t.data)) === 0);
      check(same && tx, `CAN${from + 1} -> CAN${to + 1}: ${t.name} (rx ts ${rx?.timestampUs}, echo ${!!tx})`);
    }
    if (!cable) break;
  }
  if (!cable) {
    console.log('no frame arrived on the other channel: no cable between the ports? testing loopback instead');
    const errs = frames.filter((f) => f.dir === 'err').map((f) => `CAN${f.channel + 1} ${f.text}`);
    console.log('error frames seen:', errs.join(' | ') || 'none');
    for (const ch of [0, 1]) {
      await gs.start(ch, { ...cfg, loopback: true });
      for (const t of tests) {
        frames.length = 0;
        await gs.send(ch, t);
        await sleep(100);
        const rx = frames.find((f) => f.dir === 'rx' && f.channel === ch);
        check(rx && rx.id === t.id && (t.rtr || Buffer.compare(Buffer.from(rx.data), Buffer.from(t.data)) === 0),
          `CAN${ch + 1} loopback: ${t.name}`);
      }
    }
  } else {
    // burst like the cyclic sender, respecting the pending limit
    frames.length = 0;
    const N = 1000;
    let sent = 0;
    const start = Date.now();
    while (sent < N) {
      try { await gs.send(0, { id: 0x2a0, fd: true, brs: true, data: Uint8Array.from({ length: 64 }, (_, i) => (i + sent) & 0xff) }); sent++; }
      catch (e) { if (/queue full/.test(e.message)) await sleep(1); else throw e; }
    }
    await sleep(500);
    const rx = frames.filter((f) => f.dir === 'rx' && f.channel === 1);
    const inOrder = rx.every((f, i) => f.data[0] === (i & 0xff));
    check(rx.length === N && inOrder, `burst CAN1 -> CAN2: ${rx.length}/${N} FD64 frames in order, ${((Date.now() - start) / 1000).toFixed(2)} s`);
    // Long messages: the other channel answers with flow control like a device would.
    const usual = gs.onFrame;
    for (const { from, to, size, fd, block, st, reply } of [
      { from: 0, to: 1, size: 20, block: 0, st: 0, reply: true }, { from: 1, to: 0, size: 100, block: 4, st: 5, reply: true },
      { from: 0, to: 1, size: 4095, block: 8, st: 0, reply: true }, { from: 0, to: 1, size: 4095, fd: true, block: 0, st: 0, reply: true },
      { from: 1, to: 0, size: 300, fd: true, block: 1, st: 0xf5, reply: true }, { from: 0, to: 1, size: 1000 },
    ]) {
      const message = Uint8Array.from({ length: size }, (_, i) => (i * 13 + size) & 255), joined = createAssembler();
      const flow = reply && createFlow(), stamps = [];
      let result, confirm, since = 0;
      gs.onFrame = (f) => {
        if (f.dir === 'tx' && f.channel === from) confirm?.();
        if (f.dir !== 'rx') return;
        if (f.channel === from && f.id === 0x7e8) flow?.push(f.data);
        if (f.channel !== to || f.id !== 0x7e0) return;
        result = joined.push(f);
        const kind = f.data[0] >> 4;
        if (kind === 2) { stamps.push(f.timestampUs); since++; }
        if (reply && !result?.done && (kind === 1 || (block && since === block))) {
          since = 0;
          gs.send(to, { id: 0x7e8, data: Uint8Array.of(0x30, block, st, 0, 0, 0, 0, 0) });
        }
      };
      const start = performance.now();
      await sendFrames(splitMessage(message, fd), { flow, gap: 1, send: async (data) => {
        const sent = new Promise((resolve, reject) => { confirm = resolve; setTimeout(reject, 1000, new Error('not confirmed')); });
        await gs.send(from, { id: 0x7e0, fd, brs: fd, data });
        await sent;
      } });
      const ms = performance.now() - start;
      await sleep(50);
      const gaps = stamps.slice(1).map((t, i) => t - stamps[i]), least = Math.min(...gaps);
      const needed = !reply ? 1000 : st > 0x7f ? (st - 0xf0) * 100 : st * 1000;
      check(result?.done && Buffer.compare(Buffer.from(result.transfer.data), Buffer.from(message)) === 0,
        `ISO-TP CAN${from + 1} -> CAN${to + 1}: ${size} bytes ${fd ? 'FD' : 'classic'}, block ${block ?? '-'}, ${ms.toFixed(0)} ms`);
      // Without hardware timestamps there is nothing to measure.
      if (stamps.length > 1 && stamps[0] !== null) check(least >= needed - 50, `  shortest gap ${least} us, asked for ${needed} us`);
    }
    gs.onFrame = usual;
    console.log('state after burst:', JSON.stringify(await gs.getState(0)), JSON.stringify(await gs.getState(1)));
  }
  await gs.identify(0, true); await sleep(300); await gs.identify(0, false);
  check(true, 'identify request accepted');
} catch (e) {
  check(false, `exception: ${e.stack}`);
} finally {
  await gs.close();
  console.log(ok ? 'ALL PASSED' : 'SOME TESTS FAILED');
  process.exit(ok ? 0 : 1);
}
