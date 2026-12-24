// Joins the CAN frames of long messages (ISO 15765-2, normal addressing, up to 4095 bytes).
export const maxTransfer = 4095;

// push() returns undefined for frames that carry no message data. Otherwise
// { transfer, received, done, error }. All frames of a message share its transfer
// { data, total, received, error }, which keeps filling up after push() returns.
// The most frames a message of this size takes, with 8 or 64 bytes per frame.
export function frameCount(size, fd) {
  const [single, first, next] = fd ? [62, 62, 63] : [7, 6, 7];
  return size <= single ? 1 : 1 + Math.ceil((size - first) / next);
}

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
