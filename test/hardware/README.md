# Hardware checks

Scripts that run the library against a real modem on a serial port. They are the ones used for the
gateway runs recorded in the rebuild plan (2026-11-30 and 2026-12-01), kept here so later runs use
the same code.

They are not part of `npm test`, are not published with the package, and print results for a
person to read: only a crash or a port that will not open gives a non-zero exit code. Compare the
output with the expected values below.

| Script | What it does | Takes |
|---|---|---|
| `gateway-check.js` | The full check: sections A to Z below | About 75 s |
| `held-port.js` | What `comms_status` carries for a held port and for a missing device | A few seconds |
| `retarget.js` | `retarget()`: the same port at 9600 baud and back, a missing device and back, with a parser attached | About 5 s |

## Before running

- **The port must be free.** Stop whatever holds it (on the test gateway, the `atrium` container
  and the pm2 `node-red` process) and start it again afterwards. Data is not collected meanwhile.
- **Dependencies must be installed** in the checkout (`npm install`), on the same processor
  architecture it will run on.
- **The modem is only read.** The scripts send AT queries, write no parameter and address no
  sensor. Two things do reach the air or the modem: `ND` is a network discovery broadcast, and
  section G sends one AT frame at 9600 baud, which the modem sees as noise.

## Running

`PORT` is the serial device (default `/dev/ttymxc2`). `WC` is the package directory to test
(default: this checkout).

On the host:

```bash
PORT=/dev/ttymxc2 node test/hardware/gateway-check.js
```

```bash
PORT=/dev/ttymxc2 node test/hardware/held-port.js
```

In a Docker container, with the checkout mounted at `/wc`. The image only supplies Node; the run of
2026-11-30 used `atrium-gateway:2.9.2-fix4` (Node 20.19.6):

```bash
docker run --rm -v "$PWD":/wc:ro --device /dev/ttymxc2 --entrypoint node atrium-gateway:2.9.2-fix4 /wc/test/hardware/gateway-check.js
```

`serialSupport()` alone, for the container cases. `ONLY_SUPPORT=1` prints line A and stops, so the
port does not have to be free:

```bash
# device not passed in: expect "missing"
docker run --rm -v "$PWD":/wc:ro -e ONLY_SUPPORT=1 --entrypoint node atrium-gateway:2.9.2-fix4 /wc/test/hardware/gateway-check.js
# device passed in, root: expect ok
docker run --rm -v "$PWD":/wc:ro -e ONLY_SUPPORT=1 --device /dev/ttymxc2 --entrypoint node atrium-gateway:2.9.2-fix4 /wc/test/hardware/gateway-check.js
# device passed in, a user in no group: expect "permission"
docker run --rm -v "$PWD":/wc:ro -e ONLY_SUPPORT=1 --device /dev/ttymxc2 --user 1234:1234 --entrypoint node atrium-gateway:2.9.2-fix4 /wc/test/hardware/gateway-check.js
# device passed in, the same user in the device's group (20, dialout, on the test gateway): expect ok
docker run --rm -v "$PWD":/wc:ro -e ONLY_SUPPORT=1 --device /dev/ttymxc2 --user 1234:1234 --group-add 20 --entrypoint node atrium-gateway:2.9.2-fix4 /wc/test/hardware/gateway-check.js
```

## What `gateway-check.js` prints

Values in the "Expect" column are from the test gateway (arm64, onboard UART, modem at 115200).
Addresses, firmware and signal values are the modem's own and will differ elsewhere.

Each `comms_status` is printed as `state:reason`, with `!CODE` after it if it carries an error. A
failed attempt, which is an emit with an error whose state is the one before it, is printed as
`fail:CODE`.

| Section | Checks | Expect |
|---|---|---|
| A | `serialSupport()` with no path, with `PORT`, and with a path that does not exist | `ok`, `ok`, `missing` |
| B | The port opens. Then AT `SH`, `SL`, `ID`, `VR`, `AP`, `AO`, `BD`, `NP`, `DB`, and 20 × `SL` | `available true` within about 15 ms; every command `OK`; `AP` 01, `AO` 00, `BD` 07; 3 to 5 ms each |
| C | `withTimeout(1)`, then `ND` with a 2 s limit | The first rejects within a few ms. `ND` gives a first answer if a module is in range, otherwise times out at 2 s; either is fine |
| D | Listens for 30 s | Counts of sensor frames, senders, frame types and notices. `receive_packet: 0` means no sensor transmitted, not a fault |
| F | `reconnect()`, `close(cb)`, then `setupSerial()` at once | A write in the gap is refused at once; back after the 50 ms pause plus the time to open (it was about 5 s before `reconnect()` stopped waiting `reconnectMs`; not rerun on the gateway since); `close` calls back in a few ms; the port reopens and answers |
| J | A second transport opens the held port | `disconnected:starting`, then `fail:ERR_NCD_PORT_BUSY` on every attempt; the first link still answers |
| K | TCP to the modem, through a loopback bridge the script starts | AT commands answer |
| L | A stray `0x7E` ahead of a response; the bridge stopped, restarted, and never reachable | One `frame_too_long` notice and the response still resolves. Stopped: `disconnected:dropped` once, then `fail:ECONNREFUSED` per attempt. Restarted: `connected:opened`. Never reachable: `disconnected:starting`, then `fail:ECONNREFUSED` only, and no `disconnected:dropped` |
| H | A device that does not exist | `disconnected:starting`, then `fail:ERR_NCD_OPEN_FAILED` per attempt; no `disconnected:dropped` |
| I | No address on serial and TCP; a fourth argument to `NcdTCP` | `ERR_NCD_NO_ADDRESS`, `ERR_NCD_NO_ADDRESS`, `TypeError` |
| G | The port at 9600 baud, 30 s | Opens; the AT command times out. `framing_lost` appears only if the modem or sensors send during the window; with a silent link there are no notices |
| Z | Back at 115200 | `OK`, and `library log lines suppressed in this run: 0`: the library writes nothing to the console |

There is no section E.

## What `held-port.js` prints

```
first link ready
second: state disconnected:starting | code ERR_NCD_PORT_BUSY | message Error Resource temporarily unavailable Cannot lock port | target {"path":"/dev/ttymxc2","baudRate":115200}
missing: state disconnected:starting | code ERR_NCD_OPEN_FAILED | message Error: No such file or directory, cannot open /dev/ttyNOPE
```

## Not covered

Inbound sensor data beyond counting it, a real TCP modem (K and L use a bridge in the same
process), two containers contending for one port, OTA, and Windows.

## What `retarget.js` prints

A target other than the port at 115200 is shown in brackets.

```
open at 115200: 6ms disconnected:starting | 9ms connected:opened | available true | AT SL OK
retarget to 9600: 3ms disconnected:retarget [9600] | 6ms connected:opened [9600] | available true | AT SL REJECTED Request timed out without response
retarget to 115200: 2ms disconnected:retarget | 3ms connected:opened | available true | AT SL OK
retarget to /dev/ttyNOPE: 1ms disconnected:retarget [/dev/ttyNOPE] | 4ms fail:ERR_NCD_OPEN_FAILED [/dev/ttyNOPE] | 1008ms fail:ERR_NCD_OPEN_FAILED [/dev/ttyNOPE] | 2011ms fail:ERR_NCD_OPEN_FAILED [/dev/ttyNOPE] | available false | AT SL REJECTED Transport refused the write
retarget back: 1ms disconnected:retarget | 2ms connected:opened | available true | AT SL OK
```

No line should show `disconnected:dropped`. The last step retargets a transport that is already
disconnected; that is reported too, with the new target.
