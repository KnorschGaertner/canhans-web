# Define CAN messages with an AI

Describe a CAN message in a chat, or hand over a data sheet, and an AI such as Claude defines it in the
[DBC editor](https://knorschgaertner.github.io/canhans-web/editor.html). You watch every change live and can edit at the same time.

This works through a small helper on your computer, an [MCP](https://modelcontextprotocol.io) server. It edits DBC databases only:
it does not talk to the CAN adapter and never sends CAN frames.

- [Get started](#get-started)
- [What to ask](#what-to-ask)
- [Working together](#working-together)
- [Files](#files)
- [Your data](#your-data)
- [Troubleshooting](#troubleshooting)
- [Reference](#reference)
- [Development](#development)

## Get started

1. **Install the server.** [Connect an AI](https://knorschgaertner.github.io/canhans-web/connect.html) has the extension for Claude Desktop
   and the commands for Claude Code, Codex and other apps. All except the Claude Desktop extension need [Node.js](https://nodejs.org) 22.7 or newer.
   Chats that run only on a website cannot reach your computer and do not work.
2. **Start a new chat** and write *Open the DBC editor*. The editor opens in your browser and shows **● Connected to AI**.
   The browser may ask once whether the site may access apps or devices on your computer. Allow it.
3. **Describe a message:**

   > Define message 0x321 Vehicle, 3 bytes: speed in bytes 0 and 1, big endian, 0.1 km/h. Then the gear in byte 2 with 0 = Neutral and 1 = First.

4. **Check it with a real frame:** *Check it with 01 F4 01.* The answer should be `Speed=50 km/h` and `Gear=First`.
5. **Save** with **Save .dbc** in the editor, or ask the AI to save the file.

If the editor is already open, choose **Connect to AI** there. A new AI session takes over the messages you have open.
If the session already has its own, the editor asks before it replaces yours.

## What to ask

| Goal | Example |
|---|---|
| Start from a document | *Define all messages from this data sheet.* (attach it) |
| Open a file | *Open ~/can/vehicle.dbc and list the messages.* |
| Function codes | *Message 0x557 starts with a 2-byte function code and a 2-byte length. Code 0x0010 is Power: mode in 1 byte, then the voltage as uint16, big endian, 0.1 V.* |
| Nested codes | *Inside Power, code 0x02 contains another code and length of 1 byte each.* |
| Long messages | *Message 0x559 has 20 bytes and is split with ISO-TP.* |
| Check a recording | *Do these frames fit the definition? 00 10 00 03 01 00 7B …* |
| Change something | *Rename Mode to PowerMode and add 2 = Sleep.* |

For good results:
- **Give the byte order, scaling and unit** of every value above 8 bits. The AI is told to ask instead of guessing.
- **Say whether bytes count from 0 or 1.** The AI counts from 0, while the frame in the editor is numbered from 1.
- **Check with frames whose values you know.** A valid definition can still be the wrong one.

## Working together

You and the AI edit the same database. Changes appear on the other side right away, and the AI can see which message you have selected,
so *add a checksum to this message* works. While you type in an input, the editor does not jump to the message the AI is working on.

A definition that is not valid is refused as a whole, with the reason. Nothing is half changed. There is no undo, so save before larger changes.

**Use in analyzer** and **Save .dbc** work as usual.

## Files

Changes are only in memory until you save. **When the AI session ends, the server ends too.** An editor that is still open keeps
the messages, so save them there.

- The server refuses to discard unsaved changes or replace an existing file unless the AI confirms it. The AI is told to ask you first.
- File names without a folder start in your home folder in Claude Desktop, otherwise in the folder where the AI app was started.
- Saving writes a new file from what the editor supports. Vendor attributes, environment variables and other unsupported
  records are **not kept**. Save files from other tools under a new name.

## Your data

- **DBC files are not sent to the website.** The hosted page is only the program. The database goes from the browser straight to the server on your computer.
- **Your AI provider receives what the AI reads,** such as definitions, file names and the frames you give it, under your own agreement with that provider.
- **The server listens only on `127.0.0.1`** and accepts only its own page and the hosted editor. Other websites and computers cannot connect.
- **It has your file permissions.** It opens and saves the paths the AI names, and writes only files ending in `.dbc`.

## Troubleshooting

| What you see | What to do |
|---|---|
| *No AI session found* | Start your AI app and a new chat first, then choose **Connect to AI** again. If the browser asked for access to this device, it has to be allowed. |
| The AI does not know the DBC editor | Restart the AI app after installing. In Claude Code, `/mcp` shows whether `canhans-dbc` is connected. |
| No browser window opens | Ask the AI for the editor address and open it yourself. |
| The server does not start | `node --version` has to show 22.7 or newer. |
| *AI not reachable · Trying again…* | The AI session was closed. Your messages are still in the editor. Start a new session. If the editor does not reconnect by itself, choose **Disconnect from AI** and then **Connect to AI**. |
| *Another AI session uses this address* | Every session has its own server and database. Choose **Connect to AI** to find a session without an editor. |
| *New version* or *Update the MCP server to connect* | Follow **Update**, see below. |
| Access was blocked in the browser | Open the site settings next to the address and allow access to local devices or apps. |

**Update:** in Claude Desktop, install the new extension over the old one. In Claude Code or Codex, remove the server and add it
again with the command from [Connect an AI](https://knorschgaertner.github.io/canhans-web/connect.html). Then restart the app.

**Remove:** `claude mcp remove --scope user canhans-dbc`, `codex mcp remove canhans-dbc`, or uninstall the extension in Claude Desktop.

## Reference

### Tools

The AI picks these by itself. You only need them to approve calls or to write your own client.

| Tool | Does | Changes |
|---|---|---|
| `open_editor` | opens the connected editor in the browser | – |
| `list_messages` | lists messages, file, unsaved changes and your selection | – |
| `get_message` | returns one complete definition | – |
| `decode` | decodes bytes with the current definition | – |
| `define_messages` | creates or updates messages, all or none | database |
| `define_functions` | adds or updates single functions and keeps the others | database |
| `remove` | removes a message or one function | database |
| `new_dbc` | starts an empty database | database |
| `open_dbc` | loads a file and replaces the database | database |
| `save_dbc` | writes a `.dbc` file | file |

### Definition format

`get_message` returns the format `define_messages` takes. IDs and codes are strings such as `"0x321"` or decimal integers.
Properties you leave out keep their value, but `signals`, `functions` and `fields` replace the complete list.
`define_functions` is the way to change one function only.

Fixed signals:

```json
{ "messages": [{ "id": "0x321", "name": "Vehicle", "size": 3, "signals": [
  { "name": "Speed", "start_byte": 0, "bits": 16, "byte_order": "big", "factor": 0.1, "unit": "km/h" },
  { "name": "Gear", "start_byte": 2, "bits": 8, "labels": { "0": "Neutral", "1": "First" } }
] }] }
```

Function codes. `nested` instead of `fields` puts another code and length into the payload, to any depth:

```json
{ "messages": [{ "id": "0x557", "name": "Device", "size": 8, "function_layout": {
  "code_bytes": 2, "length_bytes": 2, "byte_order": "big", "functions": [
    { "code": "0x0010", "name": "Power", "fields": [
      { "name": "Mode", "labels": { "0": "Off", "1": "On" } },
      { "name": "Voltage", "type": "uint16", "byte_order": "big", "factor": 0.1, "unit": "V" }
    ] },
    { "code": "0x0020", "name": "Sensor", "nested": { "code_bytes": 1, "length_bytes": 1, "functions": [
      { "code": "0x01", "name": "Climate", "fields": [{ "name": "Temperature", "type": "int8", "unit": "degC" }] }
    ] } }
  ]
} }] }
```

`tools/list` describes every property. A message has up to 4095 bytes: above 8 bytes it uses CAN FD, above 64 it is split with ISO-TP. `"iso_tp": true` splits shorter ones too.

### Settings

Environment variables of the server:

| Variable | Meaning | Default |
|---|---|---|
| `PORT` | first port to try, then up to 19 more | `8155` |
| `NO_BROWSER` | `1` never opens a browser | off |
| `DBC_FOLDER` | folder where relative file names start | current folder, home in Claude Desktop |
| `EDITOR_URL` | editor to open | the copy next to the server, otherwise the hosted editor |

**Connect to AI** searches ports 8155 to 8174. With another `PORT`, open the address `open_editor` returns.
A file name after `server.mjs` opens that file at the start.

## Development

### Run from the repository

The server has no packages to install. Claude Code finds it through `.mcp.json` when started in the repository. To use your copy from anywhere:

```bash
claude mcp add --scope user canhans-dbc -- node /path/to/canhans-web/mcp/server.mjs
```

Other clients take:

```json
{ "mcpServers": { "canhans-dbc": { "command": "node", "args": ["/path/to/canhans-web/mcp/server.mjs"] } } }
```

Started this way, it serves the editor from the same folder at `http://127.0.0.1:8155/editor.html#mcp`.

### How it works

```
AI app  ── JSON-RPC over stdin/stdout ──  mcp/server.mjs  ── HTTP on 127.0.0.1 ──  editor.js
                                          holds the database
```

| File | |
|---|---|
| `mcp/server.mjs` | tools, protocol and the local page |
| `mcp/definition.mjs` | converts between the editor's messages and the JSON above |
| `dbc.js` | reads, checks, decodes and writes DBC, shared with the editor |
| `editor.js` | the browser side of the connection |

The server holds the database and counts a revision with every change. It sends each new state to the editor through `/mcp/events`
(server-sent events). The editor posts its changes to `/mcp/state` with the revision they are based on. If that is outdated, the
server refuses them and the editor takes over the newer state.

### Test

```bash
node tools/mcp.test.mjs
```

This needs Chromium, or `CHROME` set to another Chromium-based browser. To try the installation like a user, pack for a local address and serve the folder:

```bash
node tools/pack.mjs dist http://localhost:8010/editor.html && python3 -m http.server 8010 --bind 127.0.0.1
```

Then open `http://localhost:8010/connect.html`. Packing needs `npm` and `zip`.

### Release

1. Raise `version` in `mcp/server.mjs` and `latest` in `editor.js` to the same number.
2. If the exchange between server and editor changed, raise both `protocol` numbers. Raise `oldest` in `editor.js` only if older servers can no longer work.
3. Merge to `main`. The Pages workflow packs the server with `tools/pack.mjs` and publishes it with the site.

The hosted editor is always current, but installed servers are not. The editor offers the update and stays connected as long as both understand each other.
