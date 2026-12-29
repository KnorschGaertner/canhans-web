import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { functionHeader, isSegmented, matchFunctions, readDbc, writeDbc, decode, key, validate } from '../dbc.js';
import { readAsc } from '../asc.js';
import { createAssembler } from '../isotp.js';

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

test('the charging example decodes to a consistent story', () => {
  const { frames } = readAsc(fixture('demo.asc')), messages = new Map(demo().map(m => [m.id, m]));
  const assembler = createAssembler(), story = [];
  for (const f of frames.filter(f => f.id >= 0x600 && f.id <= 0x620)) {
    const m = messages.get(f.id), part = isSegmented(m) && assembler.push(f);
    if (!part || part.done) story.push({ bytes: part ? part.transfer.total : f.len, text: decode(m, part ? part.transfer.data : f.data) });
  }
  assert.deepEqual(story.map(s => s.text.match(/\((PlugIn|Start|Overview|ModuleVoltages|ModuleTooHot|LimitCurrent|FaultCleared|Finished)\)/)?.[1]),
    ['PlugIn', 'Start', 'Overview', 'ModuleVoltages', 'Overview', 'ModuleTooHot', 'LimitCurrent', 'Overview', 'FaultCleared', 'Overview', 'Finished']);
  assert.deepEqual([story[3].bytes, story[5].bytes], [68, 76]);
  const volts = [...story[3].text.matchAll(/Module_\d+=([\d.]+) V/g)].map(v => +v[1]);
  assert.equal(volts.length, 32);
  assert.ok(Math.abs(volts.reduce((a, b) => a + b) - story[2].text.match(/PackVoltage=([\d.]+)/)[1]) < 0.05);
  assert.equal(volts.indexOf(Math.min(...volts)), 16);
  assert.match(story[5].text, /NewFault.*Battery.*Severity=Power reduced \[2\] · Module=17 · Temperature=55.3 degC · Limit=55 degC.*Temperature_5s_ago=55.2 degC/);
  assert.match(story.at(-1).text, /Target reached \[1\] · StateOfCharge=80 % · EnergyCharged=18.9 kWh/);
  assert.ok(story.every(s => !/truncated|Unknown/i.test(s.text)));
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

// Each level is one function with a 1-byte code and length. The innermost has one field.
function nestedMessage(depth, size = 64) {
  let layout;
  for (let i = depth; i > 0; i--) {
    layout = { signals: functionHeader(1, 1), functions: [{ code: i, end: null, name: 'Level ' + i,
      fields: layout ? [] : [{ index: 0, name: 'Leaf', comment: 'End', labels: [{ value: 7, label: 'Seven' }] }],
      ...(layout && { nested: layout }) }] };
  }
  return { id: 0x100, ext: false, name: 'Deep', size, comment: 'Note', ...layout };
}
const gateway = () => demo().find(m => m.id === 0x558);

test('nested functions decode at every level and match the recorded frame', () => {
  const frame = readAsc(fixture('demo.asc')).frames.find(f => f.id === 0x558);
  for (const m of [gateway(), readDbc(writeDbc([gateway()]))[0]]) {
    assert.equal(decode(m, frame.data), 'Gateway · FunctionCode=0x0001 (Forward) · Length=5 · ' +
      'Payload={FunctionCode=0x10 (Sensor) · Length=3 · Payload={FunctionCode=0x02 (Door) · Length=1 · DoorState=Open [1]}}');
    assert.deepEqual(matchFunctions(m, frame.data).map(f => f.name), ['Forward', 'Sensor', 'Door']);
    assert.match(decode(m, data(0, 2, 0, 1, 9)), /Heartbeat\) · Length=1 · Uptime=9$/);
  }
});

test('nesting is limited only by the message length and survives export', () => {
  const m = nestedMessage(31);
  const [copy] = readDbc(writeDbc([m]));
  assert.deepEqual(copy.functions, readDbc(writeDbc([copy]))[0].functions);
  assert.equal(copy.comment, 'Note');
  const bytes = Array.from({ length: 31 }, (_, i) => [i + 1, 61 - 2 * i]).flat();
  const result = decode(copy, data(...bytes, 7));
  assert.equal(matchFunctions(copy, data(...bytes, 7)).length, 31);
  assert.ok(result.includes('Leaf=Seven [7] (End)' + '}'.repeat(30)));
  assert.doesNotThrow(() => validate([nestedMessage(31, 63)]));
  assert.throws(() => validate([nestedMessage(31, 62)]), /Payload byte outside/);
  assert.throws(() => validate([nestedMessage(33)]), /longer than the remaining payload/);
});

test('each level has its own header, ranges and names', () => {
  const m = nestedMessage(2, 16);
  const inner = m.functions[0].nested;
  inner.signals = functionHeader(2, 1, true);
  const leaf = name => [{ index: 0, name, comment: '', labels: [] }];
  inner.functions = [{ code: 0x102, end: 0x104, name: 'Range', fields: leaf('Leaf') },
    { code: 1, end: null, name: 'Empty', fields: [] }];
  m.functions.push({ code: 9, end: null, name: 'Flat', fields: leaf('Leaf') });
  const [copy] = readDbc(writeDbc([m]));
  assert.match(decode(copy, data(1, 4, 3, 1, 1, 42)), /FunctionCode=0x0103 \(Range\) · Length=1 · Leaf=42}/);
  assert.match(decode(copy, data(1, 3, 1, 0, 0)), /\(Empty\) · Length=0}$/);
  assert.match(decode(copy, data(9, 1, 5)), /\(Flat\) · Length=1 · Leaf=5$/);
  inner.functions[1].code = 0x103;
  assert.throws(() => validate([m]), /Level 1 › Function codes must not overlap/);
});

test('nested payloads respect the enclosing length', () => {
  const m = nestedMessage(2, 16);
  // The frame continues, but the outer payload ends before the inner one does.
  assert.match(decode(m, data(1, 3, 2, 4, 7, 8, 8, 8)), /Leaf=Seven \[7\] \(End\) · Truncated payload \(1\/4\)}$/);
  assert.match(decode(m, data(1, 1, 2, 1, 7)), /Payload={Truncated header}$/);
  assert.match(decode(m, data(1, 0, 2, 1, 7)), /Length=0$/);
  assert.match(decode(m, data(1, 5, 2, 1, 7, 50, 51)), /} · Byte 6=50 · Byte 7=51$/);
  assert.match(decode(m, data(1, 4, 99, 2, 5, 6)), /0x63 \(Unknown\) · Length=2 · Byte 5=5 · Byte 6=6}$/);
  assert.match(decode(m, data(1, 5, 2, 1, 7)), /\(End\)} · Truncated payload \(3\/5\)$/);
});

test('nested export is extended multiplexing and flat layouts keep their format', () => {
  const text = writeDbc([gateway()]);
  assert.match(text, /SG_ F1_FunctionCode m1M : 39\|8@0\+/);
  assert.match(text, /SG_ F1_F16_F2_DoorState m2 : 64\|8@1\+/);
  assert.match(text, /SG_MUL_VAL_ 1368 F1_F16_FunctionCode F1_FunctionCode 16-16;/);
  assert.match(text, /CANhans_Functions_v2:/);
  assert.match(writeDbc(demo().filter(m => m.id === 0x557)), /CANhans_Functions_v1:\[\[1,null\],\[16,31\]\]"/);
  // The comment is not needed to read it again.
  assert.equal(writeDbc(readDbc(text.replace(/^CM_ BO_.*$/m, ''))), text);
  const both = gateway();
  both.functions[0].fields.push({ index: 0, name: 'X', comment: '', labels: [] });
  assert.throws(() => validate([both]), /either byte fields or nested/);
});

test('code and length take 1 to 4 bytes in either order', () => {
  for (const little of [false, true]) {
    for (let c = 1; c <= 4; c++) for (let l = 1; l <= 4; l++) {
      const m = nestedMessage(1);
      m.signals = functionHeader(c, l, little);
      m.functions[0].code = 256 ** c - 2;
      m.functions[0].end = 256 ** c - 1;
      const order = bytes => little ? bytes : bytes.toReversed();
      const bytes = [...order([254, ...Array(c - 1).fill(255)]), ...order([1, ...Array(l - 1).fill(0)]), 7];
      assert.match(decode(readDbc(writeDbc([m]))[0], data(...bytes)), /Length=1 · Leaf=Seven/);
    }
  }
  const m = nestedMessage(1, 400);
  m.functions[0].fields[0].index = 254;
  assert.doesNotThrow(() => validate([m]));
  m.functions[0].fields[0].index = 255;
  assert.throws(() => validate([m]), /length field cannot count up to Leaf/);
});

test('code and length can be left out at any level', () => {
  for (const little of [false, true]) for (const sizes of [[0, 0], [0, 2], [2, 0]]) for (const inner of [[1, 1], [0, 0], [0, 1], [1, 0]]) {
    const m = nestedMessage(2, 12);
    const [outer] = m.functions, [leaf] = outer.nested.functions;
    m.signals = functionHeader(...sizes, little);
    outer.nested.signals = functionHeader(...inner, little);
    outer.name = 'Größe "A" › 1: \\ 100%';
    const header = ([c, l], code, length) => {
      const part = (n, v) => { const b = [v, 0, 0, 0].slice(0, n); return little ? b : b.reverse(); };
      return [...part(c, code), ...part(l, length)];
    };
    const inside = [...header(inner, leaf.code, 1), 7];
    const bytes = data(...header(sizes, outer.code, inside.length), ...inside);
    const text = writeDbc([m]), [copy] = readDbc(text);
    assert.match(text, /CANhans_Functions_v3:/);
    assert.equal(text.includes('SG_ FunctionCode'), sizes[0] > 0);
    assert.equal(text.includes('SG_ PayloadLength'), sizes[1] > 0);
    assert.equal(writeDbc([copy]), text);
    assert.deepEqual(matchFunctions(copy, bytes).map(f => f.name), [outer.name, leaf.name]);
    assert.match(decode(copy, bytes), /Leaf=Seven \[7\] \(End\)}?$/);
  }
  const m = nestedMessage(1, 8);
  m.signals = functionHeader(0, 0);
  assert.equal(decode(m, data(7, 5)), 'Deep · Note · Level 1 · Leaf=Seven [7] (End) · Byte 2=5');
  m.functions.push({ ...m.functions[0], code: 99 });
  assert.throws(() => validate([m]), /only one function/);
});

test('long messages keep their size and stay free of transport details', () => {
  const m = nestedMessage(2, 4095);
  for (const layout of [m, m.functions[0].nested]) layout.signals = functionHeader(1, 2);
  m.functions[0].nested.functions[0].fields[0].index = 4000;
  const [copy] = readDbc(writeDbc([m]));
  assert.equal(copy.size, 4095);
  assert.equal(copy.comment, 'Note');
  assert.ok(isSegmented(copy));
  const bytes = new Uint8Array(4095);
  bytes.set([1, 15, 252, 2, 15, 249]);
  bytes[4006] = 7;
  assert.match(decode(copy, bytes), /Leaf=Seven/);
  assert.throws(() => validate([{ ...m, size: 4096 }]), /0–4095/);
});

test('only the CAN FD choice decides between one frame and a split message', () => {
  const again = (size, rest) => {
    const text = writeDbc([{ ...nestedMessage(1, size), ...rest }]), [copy] = readDbc(text);
    assert.equal(writeDbc([copy]), text);
    return [!!copy.fd, isSegmented(copy), !!copy.segmented];
  };
  assert.deepEqual(again(8), [false, false, false]);
  assert.deepEqual(again(9), [false, true, false]);
  assert.deepEqual(again(100), [false, true, false]);
  assert.deepEqual(again(8, { fd: true }), [true, false, false]);
  assert.deepEqual(again(64, { fd: true }), [true, false, false]);
  assert.deepEqual(again(65, { fd: true }), [true, true, false]);
  assert.deepEqual(again(8, { segmented: true }), [false, true, true]);
  assert.deepEqual(again(20, { fd: true, segmented: true }), [true, true, true]);
  // Files without the attribute can only mean CAN FD for 9 to 64 bytes.
  const plain = readDbc('BO_ 5 M: 12 X\n SG_ S : 0|8@1+ (1,0) [0|0] "" X\n')[0];
  assert.deepEqual([plain.fd, isSegmented(plain)], [true, false]);
});

test('fields take several bytes with sign, order, scaling, float and labels', () => {
  const m = nestedMessage(1, 64);
  const f = (index, size, name, rest = {}) => ({ index, size, name, comment: '', labels: [], ...rest });
  const { fields } = m.functions[0];
  fields.splice(0, 1,
    f(0, 2, 'Temp', { signed: true, factor: 0.1, offset: 1, unit: 'degC' }),
    f(2, 3, 'Count', { little: true, labels: [{ value: 0x030201, label: 'Magic' }] }),
    f(5, 4, 'Ratio', { float: true }),
    f(9, 8, 'Serial'),
    f(17, 2, 'Error', { signed: true, labels: [{ value: -1, label: 'None' }] }));
  const [copy] = readDbc(writeDbc([m]));
  const bytes = [0xff, 0x9c, 1, 2, 3, 0x3f, 0xc0, 0, 0, ...Array(8).fill(255), 255, 255];
  for (const msg of [m, copy]) {
    assert.match(decode(msg, data(1, 19, ...bytes)), new RegExp('Length=19 · Temp=-9 degC · Count=Magic \\[197121\\] · Ratio=1.5 · ' +
      'Serial=18446744073709551615 · Error=None \\[-1\\]$'));
    // The payload ends inside Count. The bytes behind it must not leak in.
    assert.match(decode(msg, data(1, 3, ...bytes)), /Temp=-9 degC · Count=truncated$/);
  }
  assert.equal(writeDbc([copy]), writeDbc([m]));
  fields[1].index = 1;
  assert.throws(() => validate([m]), /assigned twice/);
  fields[1].index = 2;
  fields[2].size = 3;
  assert.throws(() => validate([m]), /4 or 8 bytes/);
  fields[2].size = 4;
  fields[4].labels[0].value = 40000;
  assert.throws(() => validate([m]), /unique values from -32768 to 32767/);
  fields[4] = f(61, 2, 'Outside');
  assert.throws(() => validate([m]), /outside message/);
});

// What other tools may do to a file: reorder signals and value labels, or drop the message comment.
const reorder = text => text.replace(/(?:^ SG_ .*\r\n)+/gm, block => block.trimEnd().split('\r\n').sort().reverse().join('\r\n') + '\r\n')
  .replace(/^(VAL_ \d+ \w+) (.*);/gm, (all, head, pairs) => head + ' ' + pairs.match(/-?\d+ "[^"]*"/g).reverse().join(' ') + ' ;');
const uncomment = text => text.replace(/^CM_ BO_.*\r\n/gm, '');
const sorted = messages => messages.map(m => JSON.stringify(m, (k, v) =>
  k === 'fields' ? v.toSorted((a, b) => a.index - b.index) : k === 'functions' ? v.toSorted((a, b) => a.code - b.code) : ['range', 'values'].includes(k) || v === '' ? undefined : v));

test('function layouts survive other tools', () => {
  const text = writeDbc([gateway()]);
  const original = sorted(readDbc(text));
  assert.deepEqual(sorted(readDbc(reorder(text))), original);
  assert.deepEqual(sorted(readDbc(uncomment(reorder(text)))), original);
  // Nested selectors written as M, as cantools does, and no extended multiplexing records at all.
  assert.deepEqual(sorted(readDbc(text.replace(/ m\d+M /g, ' M '))), original);
  assert.deepEqual(sorted(readDbc(text.replace(/^SG_MUL_VAL_.*\r\n/gm, ''))), original);
  assert.deepEqual(sorted(readDbc(text.replace(/CANhans_Functions_v2:[^"]*/, 'CANhans_Functions_v2:[[1,'))), original);
});

test('changes to function layouts in other tools are kept', () => {
  const text = writeDbc(demo().filter(m => m.id === 0x557));
  const functions = changed => readDbc(changed)[0].functions;
  const names = fn => fn.fields.map(f => f.name);
  // A wider range, first for both signals and then for one of them.
  assert.deepEqual(functions(text.replaceAll('16-31;', '16-47;')).map(f => [f.code, f.end, f.name]), [[1, null, 'Pairing'], [16, 47, 'Power']]);
  const split = functions(text.replace('F16_PowerMode FunctionCode 16-31;', 'F16_PowerMode FunctionCode 16-47;'));
  assert.deepEqual(split.map(f => [f.code, f.end, f.name]), [[1, null, 'Pairing'], [16, 31, 'Power'], [32, 47, 'Function_20']]);
  assert.deepEqual(split.slice(1).map(names), [['PowerMode', 'BatteryPercent'], ['PowerMode']]);
  // Several single values.
  assert.deepEqual(functions(text.replaceAll('16-31;', '16-16, 20-21;')).map(f => [f.code, f.end]), [[1, null], [16, null], [20, 21]]);
  // Renamed, added and removed signals.
  assert.deepEqual(names(functions(text.replaceAll('F1_Attempts', 'Tries'))[0]), ['PairingStatus', 'Connection', 'Tries', 'DeviceID']);
  const added = text.replace(' SG_ F16_BatteryPercent', ' SG_ Extra m5 : 32|16@1- (0.5,0) [0|0] "V" Vector__XXX\r\n SG_ F16_BatteryPercent');
  assert.deepEqual(functions(added).map(f => [f.code, f.name, f.fields.length]), [[1, 'Pairing', 4], [16, 'Power', 2], [5, 'Function_5', 1]]);
  assert.deepEqual(names(functions(added)[2]), ['Extra']);
  const removed = text.replace(/^.*\bF16_.*\r\n/gm, '');
  assert.deepEqual(functions(removed).map(f => [f.name, f.fields.length]), [['Pairing', 4], ['Power', 0]]);
  assert.deepEqual(functions(removed.replace(/ 16 "Power"/, '')).map(f => f.name), ['Pairing']);
  // A new code changes the function, not the name of its signals.
  const moved = text.replace(/ m1 :/g, ' m7 :').replace(' 1 "Pairing"', ' 7 "Pairing"');
  assert.deepEqual(functions(moved).map(f => [f.code, f.name]), [[16, 'Power'], [7, 'Pairing']]);
  assert.deepEqual(names(functions(moved)[1]), ['PairingStatus', 'Connection', 'Attempts', 'DeviceID']);
  for (const file of [added, moved, removed]) assert.deepEqual(sorted(readDbc(writeDbc(readDbc(file)))), sorted(readDbc(file)));
});

test('signals that do not fit a function layout are never dropped', () => {
  const bit = (text, mux) => text.replace(' SG_ FunctionCode', ` SG_ Flag${mux} : 63|1@1+ (1,0) [0|0] "" Vector__XXX\r\n SG_ FunctionCode`);
  // One level opens as fixed signals with everything in it.
  const flat = writeDbc(demo().filter(m => m.id === 0x557));
  const [m] = readDbc(bit(flat, ' m16'));
  assert.equal(m.functions, undefined);
  assert.equal(m.signals.length, 9);
  assert.match(decode(m, data(0, 16, 0, 2, 1, 90, 0, 128)), /Flag=1 .*BatteryPercent=90$/);
  // More levels name the signal that is in the way.
  assert.throws(() => readDbc(bit(writeDbc([gateway()]), '')), /Gateway \/ Flag: .*whole bytes/);
});

test('ordinary multiplexing of other tools stays as it is', () => {
  const text = 'BO_ 1 A: 8 X\n SG_ Mode M : 0|8@1+ (1,0) [0|0] "" X\n SG_ PayloadLength : 8|8@1+ (1,0) [0|0] "" X\n SG_ Speed m1 : 16|8@1+ (1,0) [0|0] "" X\n';
  const [m] = readDbc(text);
  assert.equal(m.functions, undefined);
  assert.deepEqual(m.signals.map(s => s.name), ['Mode', 'PayloadLength', 'Speed']);
  assert.throws(() => readDbc(text.replace('m1', 'm1M')), /Multiple multiplexers|Nested multiplexers/);
});

test('random function layouts survive export and reordering', () => {
  let seed = 7;
  const random = n => (seed = (seed * 48271) % 2147483647) % n;
  function layout(size, depth) {
    const code = random(5) ? 1 + random(2) : 0, length = random(5) ? 1 + random(2) : 0, little = !random(3);
    const node = { signals: functionHeader(code, length, little), functions: [] };
    const free = size - code - length;
    for (let i = 0, at = 1; i < (code ? 1 + random(4) : 1); i++) {
      const end = at + (code && !random(3) ? random(9) : 0);
      const fn = { code: at, end: end === at ? null : end, name: 'Name ' + i, fields: [] };
      if (depth < 3 && free > 8 && !random(3)) fn.nested = layout(free, depth + 1);
      else for (let index = random(2); index < Math.min(free, 12);) {
        const bytes = 1 + random(3);
        if (index + bytes > free) break;
        if (random(4)) fn.fields.push({ index, name: ['Speed', 'F1_Mode', 'PayloadLength', 'FunctionCode', 'Value'][random(5)] + '_' + index, comment: '', labels: [],
          size: bytes, little: bytes === 1 || !random(2), signed: !random(2), float: false, factor: 1, offset: 0, unit: '' });
        index += bytes;
      }
      node.functions.push(fn);
      at = end + 1 + random(3);
    }
    return node;
  }
  for (let i = 0; i < 1500; i++) {
    const m = { id: 1, ext: false, name: 'Random', size: 32, fd: true, ...layout(32, 1) };
    const text = writeDbc([m]);
    assert.equal(writeDbc(readDbc(text)), text);
    assert.deepEqual(sorted(readDbc(reorder(text))), sorted(readDbc(text)), text);
  }
});
