import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { functionHeader, readDbc, writeDbc, decode, key, validate } from '../dbc.js';
import { readAsc } from '../asc.js';

const fixture = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const demo = () => readDbc(fixture('demo.dbc'));
const legacy = () => readDbc(fixture('tools/legacy.dbc'))[0];
const data = (...bytes) => Uint8Array.from(bytes);

test('demo matches ASC, including scaling, labels and descriptions', () => {
  const { frames } = readAsc(fixture('demo.asc'));
  for (const [sensor, packet] of [demo(), readDbc(writeDbc(demo()))]) {
    assert.equal(decode(sensor, frames.find(f => f.id === sensor.id).data),
      'Sensor · State=Active (Operating mode) · Temperature=23.4 degC · Charge=100 %');
    assert.equal(decode(packet, frames.find(f => f.id === packet.id).data),
      'Packet · Counter=42 · Delta=-5 · Status=OK');
    assert.match(decode(sensor, data(1)), /Temperature=truncated/);
  }
});

test('legacy rules remain readable after export', () => {
  for (const packet of [legacy(), readDbc(writeDbc([legacy()]))[0]]) {
    assert.equal(decode(packet, data(1, 1, 42, 16, 7, 2, 1, 251, 3, 2, 79, 75)),
      'Packet · Counter=42 · Sensor={Delta=-5 · Status=OK}');
    assert.match(decode(packet, data(16, 3, 2, 5, 0)), /Delta: truncated/);
    assert.match(decode(packet, data(255, 1, 123)), /0xFF=7B/);
  }
});

test('Motorola signed field across byte boundary and distinct extended ID', () => {
  const db = readDbc(`BO_ 42 Standard: 2 ECU
 SG_ Delta : 3|12@0- (0.5,-1) [-1025|1023] "m" ECU
BO_ 2147483690 Extended: 2 ECU
 SG_ Counter : 3|9@1+ (1,0) [0|511] "" ECU`);
  const [a, b] = readDbc(writeDbc(db));
  assert.notEqual(key(a), key(b));
  assert.equal(decode(a, data(15, 254)), 'Standard · Delta=-2 m');
  assert.equal(decode(b, data(8, 1)), 'Extended · Counter=33');
});

test('multiplexing uses raw selector and supports case ranges', () => {
  const db = readDbc(`BO_ 123 Status: 2 ECU
 SG_ Mode M : 0|8@1+ (2,1) [0|255] "" ECU
 SG_ A m1 : 8|8@1+ (1,0) [0|255] "" ECU
 SG_ B m2 : 8|8@1+ (1,0) [0|255] "" ECU
SG_MUL_VAL_ 123 B Mode 2-4, 8-8;`);
  const [m] = readDbc(writeDbc(db));
  assert.equal(decode(m, data(1, 5)), 'Status · Mode=3 · A=5');
  assert.equal(decode(m, data(3, 8)), 'Status · Mode=7 · B=8');
  assert.equal(decode(m, data(5, 2)), 'Status · Mode=11');
});

test('IEEE float and exact 64-bit unsigned values', () => {
  const db = readDbc(`BO_ 1 LongData: 12 Sensor
 SG_ Value : 0|32@1+ (1,0) [0|0] "" ECU
 SG_ Count : 32|64@1+ (1,0) [0|0] "" ECU
SIG_VALTYPE_ 1 Value : 1;`);
  const [m] = readDbc(writeDbc(db));
  assert.equal(decode(m, data(0, 0, 192, 63, ...Array(8).fill(255))),
    'LongData · Value=1.5 · Count=18446744073709551615');
});

test('rejects overlaps, out-of-bounds fields, duplicate tags and excessive nesting', () => {
  const [a] = demo();
  const b = legacy();
  a.signals[1].start = 7;
  assert.throws(() => validate([a]), /Overlap/);
  a.signals[1].start = 63;
  assert.throws(() => validate([a]), /extends past/);
  b.tlv.tags.push(b.tlv.tags[0]);
  assert.throws(() => validate([b]), /unique tag/);
  let tags = [];
  for (let i = 0; i < 4; i++) tags = [{ type: 1, name: 'Group', kind: 'group', children: tags }];
  b.tlv.tags = tags;
  assert.throws(() => validate([b]), /nesting/);
});

test('function layouts share a CAN ID, respect length and survive DBC export', () => {
  const text = writeDbc(demo());
  assert.match(text, /FunctionCode M : 7\|16@0\+/);
  assert.match(text, /VAL_ 1367 F1_PairingStatus 0 "Unpaired" 1 "Paired" 2 "Pairing pending"/);
  assert.match(text, /SG_MUL_VAL_ 1367 F16_PowerMode FunctionCode 16-31/);
  const m = readDbc(text).find(m => m.id === 0x557);
  for (const [v, label] of ['Unpaired', 'Paired', 'Pairing pending'].entries()) {
    const result = decode(m, data(0, 1, 0, 2, v, 1, 255, 255));
    assert.ok(result.includes('PairingStatus=' + label));
    assert.match(result, /Connection=Online/);
    assert.doesNotMatch(result, /Attempts|DeviceID|255|PowerMode/);
  }
  for (const code of [16, 18, 31]) {
    const result = decode(m, data(0, code, 0, 2, 2, 88));
    assert.match(result, /PowerMode=Sleep.*BatteryPercent=88/);
    assert.doesNotMatch(result, /Pairing/);
  }
  assert.match(decode(m, data(0, 32, 0, 1, 2)), /Unknown.*Byte 5=2/);
  assert.match(decode(m, data(0, 1, 0)), /Truncated header/);
  assert.match(decode(m, data(0, 1, 0, 4, 1)), /Truncated payload/);
  assert.doesNotMatch(decode(m, data(0, 1, 0, 0, 1)), /PairingStatus/);
});

test('header widths, little endian, conflicting codes and byte values', () => {
  const m = demo().find(m => m.functions);
  m.signals = functionHeader(2, 1, true);
  assert.match(decode(readDbc(writeDbc([m]))[0], data(1, 0, 1, 2)), /PairingStatus=Pairing pending/);
  m.functions[0].end = 16;
  assert.throws(() => validate([m]), /overlap/);
  m.functions[0].end = null;
  m.functions[0].fields[0].labels.push({ value: 1, label: 'Duplicate' });
  assert.throws(() => validate([m]), /unique values/);
});
