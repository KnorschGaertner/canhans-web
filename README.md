# CANhans WebUSB

**Open it: https://knorschgaertner.github.io/canhans-web/**

A CAN tool that runs entirely in the browser and talks to a **CANhans** adapter (dual isolated CAN FD ↔ USB-C)
over WebUSB. No install, no driver, no server: the page sends the gs_usb protocol straight to the adapter.
It also works with other gs_usb adapters that run the [CANnectivity](https://github.com/CANnectivity/cannectivity)
firmware (USB ID `1209:ca01`).

- **Configure each channel:** bitrate 10 kbit/s – 1 Mbit/s, sample point, CAN FD with data bitrate 1–5 Mbit/s and
  data sample point, listen-only, loopback. The bus state and TX/RX error counters are polled once per second.
- **Send** single or cyclic frames: built-in presets (classic, extended, remote, OBD-II, UDS, CAN FD 12/64 bytes),
  presets you save yourself, optional counter in bytes 0–3. When nobody acknowledges the frames, sending stops
  with a message instead of piling up.
- **candump** of both channels: TX echoes, error/state frames, hardware timestamps, channel and ID filter
  (`123, 7E0-7EF`), ASCII column, pause, export as a `candump -l` log.
- **Plug and play:** after you allow the adapter once, the page connects by itself whenever it is plugged in and
  restarts the channels that were running. Settings and presets are kept in the browser.

## Decode and edit DBC files

Use **Try example** to open the bundled demo.dbc and demo.asc without an adapter. Look for ID 555
(temperature, state and charge), 556 (CAN FD), 557 (function codes) 558 (nested function codes)
and 559 (a long message split across frames). **Open .dbc** applies a database to both live
and imported frames on all channels. The decoder matches the CAN ID and extended flag. The extra
line under each frame is display-only. ASC and candump downloads retain the raw data.

Choose **DBC editor** or click a data frame to open the editor in another tab. The selected
frame supplies the message ID and sample bytes. You can also open [editor.html](editor.html)
directly to explore the example without connecting an adapter. **New** starts an empty database
with one editable message. Search by name or hexadecimal ID in the sidebar.

**Use in analyzer** applies the edited database to the originating analyzer tab. When started
independently, the editor opens an analyzer tab for you. The recording continues while you edit.
Use **Save .dbc** separately to keep a local file.

### Send from a DBC

Open a DBC or choose **Try example**. **Send from this DBC** lists every function and message. Search by name, CAN ID,
code, signal or value label. Pick one, choose labels or enter values in their unit, and check the bytes and the decoded
preview. Function codes and all lengths, including those of enclosing functions, are filled in for you.
**Send once** sends on the selected channel, which has to be started. **Use in Send** copies the frame to the Send
panel, for cyclic sending or a preset. CAN FD messages need a channel with CAN FD.

Messages that do not fit into one frame are split with ISO-TP and sent one after the other, with a progress display and **Stop**.
Enter the **Reply ID** on which the receiver answers: it then sets block size and pace (flow control), as most devices
require. Without a reply ID nothing is awaited and the frames follow with the chosen **Gap**, for example to watch the
message on the other channel. Both are remembered per CAN ID in the browser. Unused bytes of a frame are filled with `CC`.

### Fixed signals

Click the ID or name of the message at the top to enter a hexadecimal CAN ID and the payload length. The inputs close when you click elsewhere and
changes apply right away. Click a byte or choose **Define all free bytes**.
Give each signal a unique identifier and use **Description** for free text. For multi-byte fields set
the bit width before adding adjacent fields. The physical value is raw × factor + offset. Expand the
signal for signed integers, IEEE floats, byte order, value labels (e.g. `0=Idle, 1=Running`) and a
multiplexer (`M` on the selector and `m0`, `m1`, etc. on its cases). Intel starts at the least
significant bit, Motorola at the most significant bit. Byte 0 contains bits 0 through 7.

### Function-specific payloads

Choose **Function codes** on a new message or click a 557 frame in the demo. The message then opens like a folder in
the sidebar: it lists its functions, and **+** adds one. Select a function to edit its name, its
hexadecimal code and optionally a last code for a range.

The frame at the top shows every byte in order, numbered from 1: function code, payload length, then data. Click a
**+** byte to name it. A field can take 1 to 8 bytes: set its **Data type** (uint8 to int64, float32, float64), byte order, factor, offset and unit, for
example 2 bytes × 0.1 °C. If a type needs more bytes than are free, the
fields behind it move back and the message grows if necessary. **Add byte** after the last byte makes the message one
byte longer and updates the payload length. **Remove byte** in the card of a
selected byte takes out its field and moves the bytes behind it up, while **Clear field** keeps the byte and drops only its definition. The
message stays longer if another function still uses the space. Choose **+ Value** to give single raw values a meaning. Each function has
its own fields and labels.

The card below the frame shows only the part you select there. Click a code byte for the function's name, code and
code size, a length byte for the length size, or a data byte for the payload. Code and length take 0 to 4 bytes each,
2 by default, and share one byte order. All functions side by side in one container use the same sizes. With 0 code
bytes there is exactly one function, which always applies. With 0 length bytes the payload reaches to the end of the
data, or of the enclosing payload.

If something is not valid, the message at the top says why. **Show →** at its right end opens and marks the input to correct.

Paste a frame under **Try it with real bytes** to jump to its function. If a code is still unknown, **+ Define** adds it.

For example, `00 01 00 02 02 01 FF FF` selects Pairing, with PairingStatus 2 (Pairing pending)
and Connection 1 (Online). The final two bytes are padding. For codes 0010–001F the same two
bytes instead carry PowerMode and BatteryPercent. Unknown codes show their numeric payload.

DBC export uses a multiplexor, multiplexed signals, value tables and SG_MUL_VAL_ for ranges.
A CANhans message comment identifies the editor layout. Other tools may show all defined
signals even when the payload length is shorter. Length-based padding suppression is local.

### Nested function codes

A payload can hold another function code, length and payload. Use **+** next to a function in the sidebar, or
choose **More functions** as its payload. The new function appears inside it and can hold functions itself.
Every container has its own header format, codes and ranges.
There is no fixed depth limit. Each level only needs room for its header, so a 64-byte message fits up to
31 levels with 1-byte codes and lengths and at least one byte of data.

A payload has either byte fields or one nested block, which starts at its first byte. The decoder never reads past the
length of the enclosing level. Bytes left over after a nested block are shown as numbers. Clicking a frame in
the analyzer opens the innermost function that matches.

Nested layouts are saved as extended multiplexing (`m1M` with SG_MUL_VAL_ for every multiplexed signal).
Signal names contain the decimal codes of all enclosing functions, e.g. `F1_F16_F2_DoorState`. Deep nesting can exceed the
32 characters some tools allow. Versions of this editor without nesting cannot open these files.
Layouts with a 0-byte code or length leave that signal out of the DBC and record its size in the message comment.
Nested multiplexers from other tools are not supported.

Function layouts come back from other tools. The editor rebuilds them from the multiplexing, so changed code ranges and
renamed, added or removed signals are kept, even if the message comment is lost. The comment is only needed for 0-byte codes or lengths.
A new signal has to take whole bytes inside one function. Otherwise the message opens as fixed signals or, if it is nested,
the editor names the signal that does not fit.

### Long messages

A message can be up to 4095 bytes long. The **CAN FD** checkbox at the top of a message decides how it travels, nothing else
switches it:

| CAN FD | One frame carries | Longer messages |
|---|---|---|
| off | up to 8 bytes, classic CAN | split into classic frames |
| on | up to 64 bytes | split into CAN FD frames |

The line next to the message name shows the result, such as `20 bytes · split into up to 3 classic CAN frames`. Splitting uses
ISO-TP (ISO 15765-2, normal addressing). **Advanced** under the message name uses it for short messages too. Imported messages of 9 to
64 bytes are set to CAN FD unless they are marked as split.

The analyzer joins the frames and decodes the message at its last frame. Earlier frames show the progress, and a gap is reported.
Clicking any of them opens the joined data in the editor. The analyzer only listens here: it does not
answer incoming long messages with flow control frames. DBC files keep the full length. A `CANhans_ISOTP_v1` comment marks the messages that are split.

### Define messages with an AI

`mcp/server.mjs` is an [MCP](https://modelcontextprotocol.io) server. It lets an AI such as Claude read, define, check and
save messages while you watch and edit in the DBC editor.

**To use it**, follow [Connect an AI](https://knorschgaertner.github.io/canhans-web/connect.html). It offers an extension for Claude Desktop
and a command for Claude Code, Codex and others.

**From a copy of this repository** it needs Node 22.7+, but no packages. Claude Code finds it through `.mcp.json` when started in this folder. To use it from anywhere:

```bash
claude mcp add --scope user canhans-dbc -- node /path/to/canhans-web/mcp/server.mjs
```

Other clients take the same command: `{ "mcpServers": { "canhans-dbc": { "command": "node", "args": ["/path/to/canhans-web/mcp/server.mjs"] } } }`.

Then ask, for example: *Open the DBC editor and define message 0x321 with the speed in bytes 0–1, big endian, 0.1 km/h.* You can
also give it a data sheet or recorded frames. Changes appear in both directions right away, and definitions that are not valid
are refused as a whole. **Use in analyzer** and **Save .dbc** work as usual.

The AI opens the editor from this folder at `http://127.0.0.1:8155/editor.html#mcp` (the next free port if several sessions run).
**Connect to AI** in the hosted editor connects it to the same server on your computer, together with the database that is open.
The browser may ask once for access to local devices or apps. The hosted page is only the program: the database goes from the browser
straight to the server on your computer, not to the website.

The server runs as long as the AI session. It accepts only its own page and the hosted editor, and it never sends CAN frames.
What the AI reads goes to the AI provider you use. `PORT` changes the first port, `NO_BROWSER=1` keeps it from opening a browser,
and `EDITOR_URL=https://knorschgaertner.github.io/canhans-web/editor.html` makes it open the hosted editor. That is the default when
`mcp/` and `dbc.js` are installed without the editor.

**Updates:** the hosted editor is always current, the server is not. The editor shows **Update** when a newer server exists. It stays
connected as long as both understand each other and otherwise asks for the update first.

For a server release, raise `version` in `mcp/server.mjs` and `latest` in `editor.js`. A push to `main` packs
the server with `tools/pack.mjs` and publishes it together with the site. If the exchange between them
changes, also raise both `protocol` numbers, and raise `oldest` only if older servers can no longer work.

To try the installation like a user, pack for a local address and serve the folder:

```bash
node tools/pack.mjs dist http://localhost:8010/editor.html && python3 -m http.server 8010 --bind 127.0.0.1
```

Then open `http://localhost:8010/connect.html`.

### File compatibility

Legacy CANhans TLV rules remain readable and are preserved as reserved bytes in the fixed layout.

Use **Save .dbc** to download a copy. Edits live in the current tab. The editor supports one selector
per message, fixed fields of 1–64 bits, and messages up to 4095 bytes. It exports a new database from
supported fields. Keep the original for vendor attributes, environment variables, multiline comments,
network metadata and other unsupported records. Input supports UTF-8 and Windows-1252. Output is UTF-8.

Run the decoder tests with `node tools/dbc.test.mjs` and `node tools/isotp.test.mjs` and the editor tests with `node tools/editor.test.mjs`
(needs Chromium, or set `CHROME` to another Chromium-based browser).
Test the MCP server with `node tools/mcp.test.mjs`, which needs Chromium too.

## Vector ASC logs

Use **Open .asc** to inspect a file locally without a USB adapter. The live buffer keeps running separately.
**Back to live** returns to the latest 5,000 live frames. Imported files are held in memory and displayed
in pages of 1,500 frames. **Save .asc** and **Save .log** export all frames matching the current filters
across all pages. The candump format omits errors.

ASC supports one trigger block, classic CAN and CAN FD, 11/29-bit IDs, Rx/Tx, remote requests, BRS and ESI.
Input may use hex or decimal values and absolute or relative timestamps. Output uses hex and absolute
timestamps in seconds from measurement start. Dates use local time. If the date cannot be read, the file
modification time is used. Errors become generic ErrorFrame events. Status events, symbolic names, detailed
bus timing and non-CAN traffic are omitted. Opening a file never transmits frames.

Run the format tests with `node --test tools/asc.test.mjs` (Node 22.7+).

## Browsers

Chrome, Edge, Brave, Opera (Chromium-based) on Windows, macOS, ChromeOS and Android. Firefox and Safari have no
WebUSB. The page must be opened over `https://` or from `http://localhost`.

## Windows

Plug and play: the adapter firmware's MS OS 2.0 descriptors make Windows load WinUSB on its own. Click
**Connect**, pick the adapter, done. Only one program can use the adapter at a time, so close Cangaroo,
python-can and other tabs first.

## Linux

The `gs_usb` kernel driver claims the adapter, so on Linux the normal way is SocketCAN:

```bash
sudo ip link set can0 up type can bitrate 500000 dbitrate 2000000 fd on
```

To use the page on Linux anyway, give your user access to the device and unbind the kernel driver first:

```bash
echo 'SUBSYSTEM=="usb", ATTRS{idVendor}=="1209", ATTRS{idProduct}=="ca01", TAG+="uaccess"' | sudo tee /etc/udev/rules.d/70-canhans-webusb.rules && sudo udevadm control --reload
```
```bash
echo -n "$(basename "$(readlink -f /sys/class/net/can0/device)")" | sudo tee /sys/bus/usb/drivers/gs_usb/unbind
```

Replug the adapter (or rebind the driver) to get SocketCAN back.

## Run locally

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000`.

## Files

| File | |
|---|---|
| `gs_usb.js` | gs_usb host protocol over WebUSB: vendor requests to the interface (wValue = channel), 12-byte host frame header, echo IDs for TX confirmation, bit timing like Linux `can_calc_bittiming` |
| `dbc.js`, `decoder.js` | DBC codec and analyzer integration |
| `encode.js`, `catalog.js` | build message data from values, and the list to send from a DBC |
| `editor.html`, `editor.css`, `editor.js` | Standalone DBC editor |
| `isotp.js` | splits, sends and joins long messages (ISO-TP) |
| `connect.html`, `tools/pack.mjs` | installation guide for users, and the packages it offers |
| `mcp/server.mjs`, `mcp/definition.mjs` | MCP server for the editor: tools, local page and the JSON format the AI uses |
| `asc.js` | Vector ASC reader and writer |
| `app.js`, `index.html`, `style.css` | the page; no build step, no dependencies |
| `tools/webusb_selftest.mjs` | runs `gs_usb.js` against a real adapter through node-usb's WebUSB implementation |
| `.github/workflows/pages.yml` | publishes the page on every push to `main` |

## Hardware self-test

```bash
cd tools && npm install --no-save usb@2 && node webusb_selftest.mjs
```

With a cable between the two CAN ports it sends classic, 29-bit, remote and CAN FD (12 and 64 bytes, with and
without bitrate switch) frames in both directions, a 1000-frame FD burst and ISO-TP messages up to 4095 bytes with flow control, and checks that everything arrives
intact and in order. Without a cable it falls back to the adapter's internal loopback mode. On Linux it needs
the udev rule above; it detaches the `gs_usb` driver for the test, and the kernel binds it again afterwards.
