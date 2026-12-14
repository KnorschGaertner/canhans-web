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
| `app.js`, `index.html`, `style.css` | the page; no build step, no dependencies |
| `tools/webusb_selftest.mjs` | runs `gs_usb.js` against a real adapter through node-usb's WebUSB implementation |
| `.github/workflows/pages.yml` | publishes the page on every push to `main` |

## Hardware self-test

```bash
cd tools && npm install --no-save usb@2 && node webusb_selftest.mjs
```

With a cable between the two CAN ports it sends classic, 29-bit, remote and CAN FD (12 and 64 bytes, with and
without bitrate switch) frames in both directions and a 1000-frame FD burst, and checks that everything arrives
intact and in order. Without a cable it falls back to the adapter's internal loopback mode. On Linux it needs
the udev rule above; it detaches the `gs_usb` driver for the test, and the kernel binds it again afterwards.
