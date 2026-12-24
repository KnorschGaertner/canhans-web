// Splits and joins the CAN frames of long messages (ISO 15765-2, normal addressing, up to 4095 bytes).
export const maxTransfer = 4095;

// The most frames a message of this size takes, with 8 or 64 bytes per frame.
export function frameCount(size, fd) {
  const [single, first, next] = fd ? [62, 62, 63] : [7, 6, 7];
  return size <= single ? 1 : 1 + Math.ceil((size - first) / next);
}

// The data of every CAN frame of a message. Classic frames are filled up to 8 bytes and
// CAN FD frames to the next valid size.
const padding = 0xcc, fdSizes = [8, 12, 16, 20, 24, 32, 48, 64];
export function splitMessage(data, fd = false) {
  if (!data.length || data.length > maxTransfer) throw new Error('ISO-TP carries 1 to ' + maxTransfer + ' bytes');
  const frame = (head, part) => {
    const used = head.length + part.length;
    const bytes = new Uint8Array(fd ? fdSizes.find(n => n >= used) : 8).fill(padding);
    bytes.set(head);
    bytes.set(part, head.length);
    return bytes;
  };
  if (data.length <= 7) return [frame([data.length], data)];
  if (frameCount(data.length, fd) === 1) return [frame([0, data.length], data)];
  const width = fd ? 64 : 8;
  const frames = [frame([0x10 | data.length >> 8, data.length & 255], data.subarray(0, width - 2))];
  for (let i = width - 2; i < data.length; i += width - 1) frames.push(frame([0x20 | frames.length % 16], data.subarray(i, i + width - 1)));
  return frames;
}

// Waits precisely. Browsers stretch short and background timers, so the last part yields instead.
async function pause(ms) {
  const end = performance.now() + ms;
  if (ms > 30) await new Promise(r => setTimeout(r, ms - 20));
  if (performance.now() >= end) return;
  const { port1, port2 } = new MessageChannel();
  while (performance.now() < end) await new Promise(r => { port1.onmessage = r; port2.postMessage(0); });
  port1.close();
}
// The separation time a receiver asks for, in milliseconds. Reserved values mean the longest.
const separation = n => n <= 0x7f ? n : n >= 0xf1 && n <= 0xf9 ? (n - 0xf0) / 10 : 0x7f;

// Collects the flow control frames of the receiver, also those that arrive early.
export function createFlow(timeout = 1000) {
  let waiting, early = [];
  return {
    push(data) {
      if (data.length < 3 || data[0] >> 4 !== 3) return;
      if (waiting) waiting(data);
      else early.push(data);
    },
    clear() { early = []; },
    next() {
      if (early.length) return Promise.resolve(early.shift());
      return new Promise(resolve => {
        const done = data => { clearTimeout(timer); waiting = null; resolve(data); };
        const timer = setTimeout(done, timeout);
        waiting = done;
      });
    },
    stop() { waiting?.(); },
  };
}

// Sends the frames one after the other. send resolves when a frame is on the bus. With flow the
// receiver sets the pace, without it the frames follow after gap milliseconds.
export async function sendFrames(frames, { send, flow, gap = 0, progress = () => {}, cancelled = () => false }) {
  const check = () => { if (cancelled()) throw new Error('Stopped'); };
  let block = 0, waits = 0;
  async function permission() {
    for (;;) {
      const data = await flow.next();
      check();
      if (!data) throw new Error('No answer from the receiver');
      const status = data[0] & 15;
      if (status === 0) {
        block = data[1] || Infinity;
        gap = separation(data[2]);
        waits = 0;
        return;
      }
      if (status === 2) throw new Error('The message is too long for the receiver');
      if (status !== 1) throw new Error('The receiver sent an invalid answer');
      if (++waits > 100) throw new Error('The receiver keeps asking to wait');
    }
  }
  for (const [i, data] of frames.entries()) {
    check();
    const last = i === frames.length - 1, answer = flow && !last && (i === 0 || block === 1);
    // The answer may arrive before the own frame is confirmed.
    if (answer) flow.clear();
    await send(data);
    progress(i + 1);
    if (answer) await permission();
    else if (i) block--;
    if (!last && gap) await pause(gap);
  }
}

// push() returns undefined for frames that carry no message data. Otherwise
// { transfer, received, done, error }. All frames of a message share its transfer
// { data, total, received, error }, which keeps filling up after push() returns.
export function createAssembler() {
  const open = new Map();
  return {
    push({ channel, dir, id, ext, data }) {
      const stream = [channel, dir, id, ext].join();
      const kind = data[0] >> 4;
      const start = (total, offset) => {
        open.delete(stream);
        const transfer = { data: new Uint8Array(Math.min(total, maxTransfer)), total, received: 0 };
        if (total > maxTransfer) transfer.error = 'Longer than ' + maxTransfer + ' bytes';
        else open.set(stream, transfer);
        return add(transfer, offset);
      };
      const add = (transfer, offset) => {
        if (!transfer.error) {
          const part = data.subarray(offset, offset + transfer.total - transfer.received);
          transfer.data.set(part, transfer.received);
          transfer.received += part.length;
        }
        const done = !transfer.error && transfer.received === transfer.total;
        if (done || transfer.error) open.delete(stream);
        return { transfer, received: transfer.received, done, error: transfer.error };
      };
      if (kind === 0) {
        const long = data[0] === 0 && data.length > 8;
        const total = long ? data[1] : data[0] & 15, offset = long ? 2 : 1;
        if (total && offset + total <= data.length) return start(total, offset);
      } else if (kind === 1 && data.length >= 8) {
        const total = (data[0] & 15) * 256 + data[1];
        if (total) return start(total, 2);
        return start(new DataView(data.buffer, data.byteOffset).getUint32(2), 6);
      } else if (kind === 2) {
        const transfer = open.get(stream);
        if (!transfer) return;
        transfer.next = ((transfer.next ?? 0) + 1) % 16;
        if ((data[0] & 15) !== transfer.next) transfer.error = 'A frame is missing';
        return add(transfer, 1);
      }
    },
  };
}
