# @ncd-io/wireless-comms

Communication classes for NCD wireless devices: two byte-pipe transports and the DigiMesh frame
parser that runs on top of them.

This package is the successor to [`ncd-red-comm`](https://github.com/ncd-io/ncd-red-comm). It keeps
the parts of that library used for wireless communication and drops the rest: there is no Node-RED
node here and no I2C support. `ncd-red-comm` remains published, unchanged, for existing installs.

## Install

```bash
npm install @ncd-io/wireless-comms
```

It depends on `serialport` 12, which has a native part. Prebuilt binaries are downloaded for common
platforms; elsewhere a compiler is needed.

`serialport` is loaded only when `NcdSerial` is first read from the package. A program that uses
only `NcdTCP` and `NcdDigiParser` never loads it, so a serial module that will not load on a host
does not stop a TCP-only program from running there. It is still installed with the package.

Because of this, requiring the package does not prove the serial module works. A running program
asks with `serialSupport()`, described below. For an install or an image build, where an exit
status is what is wanted, confirm it with:

```bash
node -e "require('@ncd-io/wireless-comms').NcdSerial"
```

It prints nothing and exits with status 0 when `serialport` and its native part load. If they do
not, it prints the error and exits with a non-zero status, so the same line works as a build step,
for example a `RUN` line in a Dockerfile.

## Exports

| Export | What it is |
|---|---|
| `NcdSerial` | Transport over a serial port |
| `NcdTCP` | Transport over a TCP socket |
| `NcdDigiParser` | Builds and parses Digi XBee API frames over either transport |
| `serialSupport` | Function. Reports whether a serial port can work on this host |

```js
const comms = require('@ncd-io/wireless-comms');

const transport = new comms.NcdSerial('/dev/ttyUSB0', 115200);
const modem = new comms.NcdDigiParser(transport);

modem.on('receive_packet', (frame) => console.log(frame.mac, frame.data));

var started = false;
transport.on('comms_status', (s) => {
	console.log('link is', s.status, '(' + s.reason + ')');
	// `connected` comes again after every reconnect: do one-time setup once.
	if(s.status != 'connected' || started) return;
	started = true;
	modem.send.at_command('SL')
		.then((res) => console.log(res.data))
		.catch((err) => console.log(err.error));
});
transport.on('transport_error', (err) => console.log('link problem:', err.message));
transport.setupSerial();
```

## Checking serial support

`serialSupport()` answers one question: can a serial port work here? It gives the same kind of
answer on bare metal, in Docker and in an LXC container, where the causes differ but the failures
are the same three. It opens nothing and does not throw for anything to do with the host.

```js
comms.serialSupport();                 // does the serial module load?
comms.serialSupport('/dev/ttymxc2');   // and is that device present and usable by this process?
```

It returns `{ ok: true }`, or `{ ok: false, reason, error }`:

| `reason` | Meaning | Usual cause |
|---|---|---|
| `'module'` | `serialport` or its native part will not load | The binary does not match the host's or the container's processor or C library |
| `'missing'` | Nothing exists at the path | The device was not passed into the container, or the path is wrong |
| `'permission'` | The path exists and this process may not read and write it | The user is not in the device's group, or the container's device rules forbid it |
| `'other'` | The path could not be checked | See `error` |

`error` is the underlying `Error`, for logging.

**Intended use.** Call it once at start-up, before `setupSerial()`, and report the result in plain
words, or use it to decide whether to offer serial at all:

```js
const support = comms.serialSupport(path);
if(!support.ok){
	const why = {
		module: 'the serial module is not available on this system',
		missing: 'there is no device at ' + path,
		permission: 'this process is not allowed to open ' + path
	}[support.reason] || 'the port could not be checked';
	console.log('Serial is not usable: ' + why + ' (' + support.error.message + ')');
}
```

Without this, a missing device and a permission problem only show as a `transport_error` every
`reconnectMs` while the transport retries, and a module that will not load as a failure to load
`NcdSerial`.

**Limits.**

- A pass is not a guarantee. Some container device rules refuse only at the moment of opening, and
  a path that exists but is not a serial device also passes. `setupSerial()` is the real test.
- On Windows only the module is checked, whatever path is given: COM ports are not files.
- It is a point-in-time answer. A USB adapter unplugged later is a drop, which the transport
  handles by itself.

## Constructing a transport

```js
new comms.NcdSerial(path, baudRate, options);
new comms.NcdTCP(host, port, options);
```

The constructors do no I/O. Call `setupSerial()` on an `NcdSerial`, or `setupClient()` on an
`NcdTCP`, to open the link.

`options` is an object and may be left out. Each key is optional.

| Option | Transport | Default | Meaning |
|---|---|---|---|
| `reconnectMs` | both | `5000` | Milliseconds to wait before a retry. Above 0, at most 2147483647 |
| `inactivityTimeoutSec` | `NcdTCP` | `900` | Seconds without traffic after which the socket is closed and re-dialled at once, reported as `disconnected` with the reason `inactivity`. `0` or `false` turns this off. At most 2147483 |
| `connectTimeoutMs` | `NcdTCP` | `5000` | Milliseconds a dial may take before it is given up and reported as `transport_error`. `0` leaves it to the operating system, which can take minutes |
| `keepAlive` | `NcdTCP` | `true` | Whether TCP keepalive is on |
| `keepAliveInitialDelayMs` | `NcdTCP` | `0` | Idle milliseconds before the first keepalive probe. See below |

```js
new comms.NcdTCP('192.168.1.50', 2101, { reconnectMs: 2000, inactivityTimeoutSec: 0 });
```

An unknown option, a value of the wrong type or out of range, or an extra argument throws a
`TypeError`. This includes the `ncd-red-comm` call `new NcdTCP(host, port, false, timeout)`: the
`crypto` argument is gone, and the timeout is now `inactivityTimeoutSec`.

**Keepalive.** Node passes only the delay before the first probe to the operating system, in whole
seconds; the interval between probes and their number are the operating system's. A delay under
1000 does not mean "use the system default": measured on Linux with Node 24, `0` gave a first probe
after about 60 seconds, where the system default was 7200. A delay of 4000 gave about 4 seconds.

**Address.** `host` and `port` on an `NcdTCP`, and `port` (the path) and `baudRate` on an
`NcdSerial`, are plain properties and may be assigned after construction, before the link is opened.
They are checked before every attempt to open:

- TCP needs a non-empty `host` and a `port` that is a whole number from 1 to 65535 (a numeric string
  is accepted). A missing host is refused; it is never taken to mean localhost.
- Serial needs a non-empty path and a `baudRate` that is a number above 0.

`setupClient()` and `setupSerial()` throw an `Error` whose `code` is `ERR_NCD_NO_ADDRESS` when the
check fails, and leave a link that is already up untouched. The transport's own retries never throw:
with no usable address a retry emits `transport_error` with the same `ERR_NCD_NO_ADDRESS` error,
once, does not open anything, and the transport's status becomes `stopped`. Call `retarget()` with a
usable address, or set one and call `setupClient()`, `setupSerial()` or `reconnect()`, to start it again.

## Using a transport

| Event | Argument | When |
|---|---|---|
| `comms_status` | `{status, reason}` | The state of the link changed |
| `transport_error` | the `Error` | An attempt to open the link failed, or the port or socket reported an error. Once per failed attempt |
| `transport_comms_notice` | `{notice, ...}` | Something happened that is neither a change of state nor a failure. For a log; safe to ignore |
| `data` | one byte, as a number | Once per received byte |

Both transports emit the same events for the same situations. `ready` and `closed_comms`, which
`ncd-red-comm` had, are gone: `comms_status` carries both.

### Link state: `comms_status`

A transport is always in one of four states, readable at any time as `transport.status`:

| `status` | Meaning | `reason` |
|---|---|---|
| `init` | Constructed and never started. Never emitted; it is only what `status` reads before the first `setupSerial()`, `setupClient()`, `retarget()` or `reconnect()` | none |
| `disconnected` | The link is down and the transport is working to bring it up | `starting`, `dropped`, `reconnect`, `retarget`, `replaced`, `inactivity` |
| `connected` | The link is up | `opened` |
| `stopped` | The link is down and nothing will happen until the consumer calls something | `closed`, `no_address` |

The event fires only when `status` changes, with the reason for that change:

| `reason` | The change |
|---|---|
| `starting` | The transport was started, from `init` or `stopped` |
| `opened` | The link came up, the first time or again |
| `dropped` | A link that was up went down without being asked to |
| `reconnect` | `reconnect()` took a live link down; it reopens after `reconnectMs` |
| `retarget` | `retarget()` took a live link down to open another address |
| `replaced` | `setupSerial()` or `setupClient()` was called on a live link |
| `inactivity` | A TCP link was quiet for `inactivityTimeoutSec` and is being re-dialled |
| `closed` | `close()` was called |
| `no_address` | A retry found no usable address; `transport_error` says what was wrong |

Because it fires only on a change, a link that keeps failing to come up is one `disconnected`
followed by a `transport_error` for each attempt, not a `disconnected` each time. A transport never
returns to `init`.

```js
transport.on('comms_status', (s) => showStatus(s.status, s.reason));
transport.on('transport_error', (err) => showDetail(err.message));
```

`disconnected` means wait: the transport retries by itself, forever. `stopped` means someone has
to act. A status display can treat a short `disconnected` with the reason `inactivity`, `retarget`
or `replaced` as routine, since `connected` normally follows within milliseconds.

### Notices: `transport_comms_notice`

| `notice` | Other properties | When |
|---|---|---|
| `retry_scheduled` | `delayMs` | An attempt to open the link will be made after this delay |
| `inactivity_timeout` | `seconds` | A quiet TCP link is about to be replaced |
| `stale_error` | `error` | A port or socket this transport had already let go of reported an error. It says nothing about the current link |

More values of `notice` and more properties may be added; a listener should ignore what it does
not know. They are meant to be written to a log:

```js
transport.on('transport_comms_notice', (n) => log.debug('wireless-comms', n));
```

### Failures: `transport_error`

A drop does not always carry an error: a TCP peer that closes its end cleanly produces only the
change to `disconnected`. A gateway that is unreachable from the start produces one `disconnected`
(`starting`) and then `transport_error` on every attempt.

`transport_error` is the way to learn why the link is down. The error is passed on as Node or
`serialport` gave it, and the two differ in what they carry:

| Transport | What the error carries | Examples |
|---|---|---|
| TCP | A `code` to branch on, and a message | `ECONNREFUSED`, `EHOSTUNREACH`, and `ERR_NCD_CONNECT_TIMEOUT` when a dial got no answer within `connectTimeoutMs` |
| Serial | A message, and a `code` in one case: `ERR_NCD_PORT_BUSY`. Otherwise `err.code` is `undefined` | `Error: No such file or directory, cannot open /dev/ttyNOPE`, `Error Resource temporarily unavailable Cannot lock port` |

The serial message is the operating system's text and varies by platform, so it is for display and
logs rather than for branching. Two things can be told apart in code:

- **The port is held by another process.** `serialport` gives no code for this, so the transport
  adds one: `err.code` is `ERR_NCD_PORT_BUSY`. The usual cause is a second container or service
  with the same port open.
- **A missing device or a permission problem.** Call `serialSupport(path)`, which returns a
  `reason` (`missing`, `permission`). It opens nothing, so it cannot see a held port.

```js
transport.on('transport_error', (err) => {
	if(err.code == 'ERR_NCD_PORT_BUSY') showStatus('another program has the serial port open');
});
```

`ERR_NCD_PORT_BUSY` has two limits. The lock it reports is advisory: a program that opens the port
without taking the lock (`screen`, `cat`) is not detected, and both then read the same bytes. And
on Windows a held port reports "Access denied", the same as a permission problem, so no code is
set there.

During an outage `transport_error` repeats every `reconnectMs`. For a TCP host that answers
nothing at all, each attempt takes `connectTimeoutMs` to fail first, so with the defaults the error
comes every 10 seconds. It is not emitted for errors caused
by a `close()`, and listening for it is optional: with no listener nothing is thrown.

There is no `error` event and no `once()`.

**The library writes nothing to the console.** Everything it has to report goes out as an event
(`comms_status`, `transport_error`, `transport_comms_notice`, `protocol_comms_notice`) or as a
rejected promise. A consumer
that wants a log listens and writes its own; one that does not listen sees nothing.

A `data` listener that throws does not cost the rest of the chunk it was in: every byte is still
delivered, and the first error is thrown once the chunk is done. The same holds for a listener on
a parser event, since the parser runs inside the transport's `data` event.

**The transport owns reconnection.** After an unexpected drop, or a first attempt that fails, it
retries until the link is up. A consumer does not need to call anything to recover, and a
`transport_error` listener should not call `setupSerial()`, `setupClient()` or `reconnect()`: a
retry is already pending. After a drop serial makes one attempt at once and then one every
`reconnectMs`; TCP makes one every `reconnectMs`.

| Call | Effect |
|---|---|
| `setupSerial()`, `setupClient()` | Opens the link. Called on a transport that already has one, replaces it: the status is `disconnected` (`replaced`), and writes are refused, until it is `connected` again |
| `write(bytes, cb)` | Sends an array of bytes or a `Buffer`. See below |
| `retarget(...)` | Points the transport at another address and opens it at once. See below |
| `reconnect()` | Drops the link if it is up and reopens it after `reconnectMs`. If the link is down, or was never opened, makes sure one attempt is pending. A live link goes to `disconnected` (`reconnect`) |
| `close(cb)` | Stops: cancels any pending retry and closes the link, even one that is still opening. The status becomes `stopped` (`closed`). `cb`, if given, is called with no arguments once the link is down. The link stays closed, and `reconnect()` does nothing, until `setupSerial()` or `setupClient()` is called again. May be called from a `closed_comms` listener to stop the automatic retry |
| `on(event, fn)`, `removeListener(event, fn)` | Attach and detach listeners |
| `NcdSerial.list()` | Static. Resolves with the serial ports `serialport` reports |

**Changing the address.** `retarget()` takes what the constructor takes and moves the transport
there, keeping its listeners and any parser attached to it:

```js
tcp.retarget('192.168.1.60', 2101);                      // another modem
tcp.retarget('192.168.1.60', 2101, { reconnectMs: 2000 });
serial.retarget('/dev/ttyUSB1', 115200);                 // another port
serial.retarget('/dev/ttymxc2', 9600);                   // the same port at another baud rate
```

- An option that is left out keeps the value it has.
- Everything is checked first. A bad address throws `ERR_NCD_NO_ADDRESS` and a bad option a
  `TypeError`, and the current link is left as it was.
- A link that was up goes to `disconnected` with the reason `retarget`. `connected` follows when
  the new link is up; if it cannot be opened, `transport_error` and the usual retries follow.
- It cancels a pending retry, and it opens a transport that `close()` had stopped.
- A request sent to the old address just before the call gets no answer and times out. Anything
  the consumer remembers about the old modem (its address, its network ID) is the consumer's to
  forget.

Use it instead of assigning `host`, `port` or `_available`, or destroying `client`, from outside.

**Writing.** `cb` is optional.

- On an open link `write()` returns `true` and `cb` is called when the bytes have been handed to
  the operating system, with an error if that failed. `true` means accepted, not delivered: a write
  to a link that has died but not yet been noticed returns `true` and fails in `cb`.
- On a closed link nothing is queued. `write()` returns `false`, and `cb` is called on the next
  tick with an `Error` whose `code` is `ERR_NCD_NOT_CONNECTED`.

**Is the link up?** `transport.available` is `true` while it is, and `transport.status` gives the
full state. Both are read-only, and both always agree with the last `comms_status`: writes are
accepted exactly while the status is `connected`. (`_available` is the field behind `available`;
older code reads and writes that, and it still works, but writing it does not change `status`.)

**Reopening after `close()`.** Wait for the `close(cb)` callback before calling `setupSerial()`
again. A serial port reopened while the old one is still closing can fail with a lock error and
come up one `reconnectMs` later. On the Linux gateway this was tested on, reopening at once
succeeded every time, so treat the callback as the safe form, not a requirement.

**Listing ports.** `NcdSerial.list()` reports what `serialport` reports. On Linux that needs
`udevadm` on the system, and it lists only ports with common names (`ttyS`, `ttyUSB`, `ttyACM`,
`ttyAMA` and a few others). A port it does not list can still be opened by path.

## Digi parser

`new NcdDigiParser(transport)` attaches to a transport. `modem.close()` detaches it again.
`modem.transport` is that transport, whichever kind it is. `modem.serial` is an older name for the
same object and still works.

### Sending

`send` builds a frame, writes it, and returns a promise for the modem's response.

```js
modem.send.at_command('ID');                    // read
modem.send.at_command('ID', [0x7f, 0xff]);      // write
modem.send.remote_at_command(mac, 'NI');
modem.send.transmit_request(mac, payloadBytes, options);
modem.send.explicit_addressing_command(mac, source, destination, cluster, profile, payloadBytes, options);
```

`mac`, a payload and an AT parameter can each be an array of bytes, a `Buffer` or a typed array.
A payload or parameter can also be a single byte, as a number.

**One request, one response.** Each call resolves with the first response that carries its frame
ID. A command the network answers more than once, such as network discovery (`ND`), resolves with
the first answer; the others are not collected, and arrive on `digi_frame` as
`at_command_response` frames.

**Timeouts.** A request that gets no response rejects after a timeout. There are two defaults, both
properties of the parser and both 5000 milliseconds:

| Property | Applies to |
|---|---|
| `modem.localTimeoutMs` | `at_command`, which the modem answers itself |
| `modem.remoteTimeoutMs` | `remote_at_command`, `transmit_request` and `explicit_addressing_command`, which go over the air |

Each must be a number above 0 and at most 2147483647. Assigning anything else throws a `TypeError`
and leaves the old value in place.

`send.withTimeout(ms)` sets the timeout for one call, whichever kind it is:

```js
modem.send.withTimeout(30000).at_command('ED', [5]);   // a slow local command
modem.send.withTimeout(500).at_command('DB');
```

It returns a view of `send` that carries the value. `send` itself, the defaults and other requests
in flight are not affected. The value must be above 0 and at most 2147483647.

The promise resolves with the decoded response frame: `at_command_response`,
`remote_command_response` or `transmit_status`. All three have `hasError`:

| Frame | `hasError` is `true` when | `data` |
|---|---|---|
| `at_command_response`, `remote_command_response` | The command status is not `OK` | The bytes returned, or `false` when there are none |
| `transmit_status` | The delivery status is not 0 | None |

The promise rejects with a plain object, not an `Error`:

| `error` | When | Other keys |
|---|---|---|
| `'Request timed out without response'` | No response within the timeout | `original`, the frame bytes |
| `'Transport refused the write'` | At once, when the link is closed or the write fails | `original`; `cause`, the transport's `Error` |

Always attach a `.catch`: a request made while the link is down rejects.

### Receiving

```js
modem.on('receive_packet', (frame) => { /* frame.mac, frame.data */ });
```

| Event | Frames |
|---|---|
| `receive_packet`, `explicit_rx_indicator`, `modem_status`, `io_data_sample_indicator`, `node_identification_indicator`, `route_information_packet`, `aggregate_addressing_update` | Frames the modem sends unprompted, by type |
| `unknown` | A frame type with no decoder: `{frame_type, data}` with the raw bytes |
| `digi_frame` | Every frame, whatever its type |
| `protocol_comms_notice` | Input the parser did not accept, and the state of the incoming stream. One event for all of it; see below |

`modem.on(event, fn)` attaches a listener and `modem.removeListener(event, fn)` detaches it.

Responses to a request (`at_command_response`, `remote_command_response`, `transmit_status`) are
**not** emitted under their type name. They resolve the promise `send` returned, and they appear on
`digi_frame`, where `frame.type` tells them apart.

### Bad input and staying in step

The parser assumes the modem is in unescaped API mode (`AP` = 1); it does not unescape. In that mode
a `0x7E` can be a start delimiter or a data byte, so the parser can be put out of step by a stray
byte, a truncated frame or line noise. It gets back in step by itself:

- **A rejected frame gives up only its first byte.** When a candidate frame is rejected, the bytes
  after its start delimiter are searched for the next `0x7E` and read again. A real frame that
  began inside a false one is still delivered, in order. A stray `0x7E` ahead of a frame, or a
  frame cut short, costs nothing beyond itself.
- **A valid frame is never re-read.** Bytes are only read again after a rejection, so a `0x7E`
  inside a good payload stays data.
- **A frame has to pass every check to be delivered**, read again or not: a length no longer than
  `maxFrameLength`, a length long enough for its frame type, and a matching checksum. The length
  checks are made as soon as the length and type bytes arrive, without waiting for the rest.
- **A frame too short for its type is never decoded.** Each decoded frame type has a minimum
  length, taken from the fixed fields of Digi's frame format; a shorter one is rejected as
  `frame_too_short`. A frame type the parser has no decoder for has no minimum and is emitted as
  `unknown`.

Three properties bound how long a false frame can hold things up:

| Property | Default | Effect | `0` |
|---|---|---|---|
| `maxFrameLength` | 1024 | The longest frame accepted, counted as the length field counts it (frame type through the last data byte). A frame that states more is rejected as soon as its length bytes arrive, as `frame_too_long` | No limit |
| `partialFrameTimeoutMs` | 1000 | An unfinished frame with no byte arriving for this long is rejected, as `frame_timeout`. The wait is between one and two times the value | Waits forever |
| `framingLostAfterBytes` | 1024 | Bytes discarded with no valid frame among them before the `framing_lost` notice | Never sent |

Each is checked when it is assigned: a value that is not a number, is negative or is too large
throws a `TypeError`. `maxFrameLength` and `framingLostAfterBytes` must be whole numbers.

Raise `maxFrameLength` if a modem delivers longer frames. Raise `partialFrameTimeoutMs` if a TCP
link can pause for more than a second in the middle of a frame: a real frame that pauses longer
than the limit is lost.

**Notices.** Everything the parser has to say about input it did not accept is emitted as one
event, `protocol_comms_notice`, with an object. `notice` says what happened and is always present:

| `notice` | When | Other properties |
|---|---|---|
| `frame_too_long` | The stated length is above `maxFrameLength`, or more bytes arrived than the frame stated | `data` |
| `frame_too_short` | The stated length is too short for the frame type | `data` |
| `checksum_mismatch` | The whole frame arrived and its checksum does not match | `data` |
| `frame_timeout` | A frame stopped arriving part-way | `data` |
| `framing_lost` | `framingLostAfterBytes` bytes have been discarded with no valid frame among them. Once per episode | `discarded`, the count |
| `framing_restored` | The first valid frame after a `framing_lost`, just before that frame's own events | none |

`data` is the raw bytes of the rejected frame, as far as they had arrived. More values of `notice`
and more properties may be added; a listener should ignore what it does not know.

A notice never stops the parser, and none needs an answer. They are meant to be written to a log
and looked at when something seems off:

```js
modem.on('protocol_comms_notice', (n) => log.debug('wireless-comms', n));
```

**`framing_lost` is the one worth showing.** It means bytes are arriving and none of them make a
frame. The usual causes are a wrong baud rate, a modem that is not in API mode 1, or the wrong
device on the port. It is sent once per episode; the per-frame notices keep coming, so a listener
that logs every notice may want to skip those between `framing_lost` and `framing_restored`. One
corrupt frame does not reach the threshold. It says nothing about a link
that is silent: with a wrong baud rate and no traffic, the sign is a request that times out.

```js
modem.on('protocol_comms_notice', (n) => {
	if(n.notice == 'framing_lost') showStatus('receiving data that is not valid frames (' +
		n.discarded + ' bytes). Check the baud rate and API mode.');
	if(n.notice == 'framing_restored') showStatus('receiving frames');
});
```

Problems with the link itself are not parser notices. They come from the transport, as
`comms_status` and `transport_error`.

Limits. A run of noise can contain a false frame with a matching checksum, about one candidate in
256; the checksum is one byte and nothing here changes that. A corrupt frame whose payload holds
something that looks like a frame header can delay the frames behind it until that false frame is
filled or times out; they are then delivered, late.

Every frame has `type`. Addresses are lower-case strings of colon-separated hex bytes, for example
`00:13:a2:00:42:11:75:de`. A `receive_packet`'s sender is in `mac`; other frame types use other
keys, such as `source_mac` on an `explicit_rx_indicator`.

Setting `modem.report_rssi = true` adds `rssi` to each `receive_packet`. It is a promise, not a
number: it resolves with the response to an `at_command('DB')`, and the signal strength is
`response.data[0]`, in dBm below zero. The promise never rejects. If the read fails or times out it
resolves with `{data: [0]}`, and 0 is not a value a real reading takes. A read that times out
takes `localTimeoutMs` to resolve.

## Tests

```bash
npm test
```

The tests need no hardware: the serial transport is tested against a stand-in for `serialport`, the
TCP transport against loopback sockets. They are written for Node 20 and later and have been run
on Node 24. The library itself supports Node 16.9 and later; on Node 16 the hardware and fuzz
scripts below run, and the unit tests do not.

### Other test scripts

Five more scripts are kept in the repository. `npm test` does not run them and they are not
published with the package. Run them from the checkout, after `npm install`.

| Script | Tests | How to use |
|---|---|---|
| `test/fuzz/parser-fuzz.js` | That the parser survives bad input: 300,000 short frames of random type, then 20 MB of noise | `node test/fuzz/parser-fuzz.js`. No hardware. Exits 1 if a decoder throws or noise yields a frame |
| `test/fuzz/short-frames.js` | For each frame type, the data lengths at which decoding throws | `node test/fuzz/short-frames.js`, or add the path of another parser file to compare. No hardware. Exits 1 if any length throws |
| `test/hardware/gateway-check.js` | The library against a real modem: support check, AT commands, timeouts, reconnect, close, a held port, TCP through a bridge, failure paths, a wrong baud rate | `PORT=/dev/ttymxc2 node test/hardware/gateway-check.js`, with the port free. About 75 s. Prints results to compare with the expected values |
| `test/hardware/retarget.js` | `retarget()` on a real port: another baud rate and back, a missing device and back | `PORT=/dev/ttymxc2 node test/hardware/retarget.js`, with the port free. About 5 s |
| `test/hardware/held-port.js` | What `transport_error` carries for a held port and for a missing device | `PORT=/dev/ttymxc2 node test/hardware/held-port.js`, with the port free. A few seconds |

The hardware scripts only read from the modem. `test/hardware/README.md` has the Docker commands,
what to stop first, and the expected output for each section.

## License

MIT
