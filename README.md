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
	// One event carries everything about the link. It also fires for every failed attempt
	// while the link is down, with `error` saying what failed.
	console.log('link is', s.state, '(' + s.reason + ')', s.error ? s.error.code + ' ' + s.error.message : '');
	// `connected` comes again after every reconnect: do one-time setup once.
	if(s.state != 'connected' || started) return;
	started = true;
	modem.send.at_command('SL')
		.then((res) => console.log(res.data))
		.catch((err) => console.log(err.error));
});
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

Without this, a missing device and a permission problem only show as a failed attempt in
`comms_status` every `reconnectMs` while the transport retries, and a module that will not load as a failure to load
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
| `inactivityTimeoutSec` | `NcdTCP` | `900` | Seconds without traffic after which the socket is closed and re-dialled after the short pause, reported as `disconnected` with the reason `inactivity`. `0` or `false` turns this off. At most 2147483 |
| `connectTimeoutMs` | `NcdTCP` | `5000` | Milliseconds a dial may take before it is given up and reported, with the code `ERR_NCD_CONNECT_TIMEOUT`. `0` leaves it to the operating system, which can take minutes |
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
with no usable address a retry does not open anything, and the transport's state becomes `stopped`
with the reason `no_address` and the same `ERR_NCD_NO_ADDRESS` error, once. Call `retarget()` with a
usable address, or set one and call `setupClient()`, `setupSerial()` or `reconnect()`, to start it again.

## Using a transport

| Event | Argument | When |
|---|---|---|
| `comms_status` | `{state, reason, stateSince, error, target}` | Something about the link changed, or an attempt to bring it up failed |
| `transport_comms_notice` | `{notice, ...}` | Something happened that is neither of those. For a log; safe to ignore |
| `data` | one byte, as a number | Once per received byte |

Both transports emit the same events for the same situations. `ready`, `closed_comms` and
`transport_error` are gone: `comms_status` carries all three. There is no `error` event and no
`once()`.

### The link: `comms_status`

`comms_status` is the only event a consumer has to listen to. Every emit describes the link in
full, and `transport.status` returns the same object at any time:

```js
{
  state:      'disconnected',   // 'disconnected' | 'connected' | 'stopped' ('init' from the getter only)
  reason:     'dropped',        // why: set by the last change
  stateSince: 1764612345678,    // Date.now() when the transport entered this state
  error: {                      // the failure this emit reports, or null
    code:    'ECONNREFUSED',
    message: 'connect ECONNREFUSED 192.168.1.50:2101'
  },
  target: { host: '192.168.1.50', port: 2101 }   // NcdSerial: { path, baudRate }
}
```

It is emitted when something about the link changes, and **once for every failed attempt to bring
it up**. While the link is down that is once every `reconnectMs`, for as long as the outage lasts.
Nothing in the message says which of the two an emit is, so a listener that does work when the link
goes down or comes up must compare `state` with the last one it saw, or it will redo that work on
every retry:

```js
var last = 'init';
transport.on('comms_status', (s) => {
	showStatus(s.state, s.reason, s.error && s.error.message);
	if(s.state == last) return;        // a failed attempt, or only the reason or target changed
	last = s.state;
	if(s.state == 'connected') onLinkUp();
	else onLinkDown();
});
```

With the last state in hand, every emit is one of three things:

| Compared with the last emit | What happened | `error` |
|---|---|---|
| `state` is different | The link went up, went down or stopped | The failure that caused it, or `null` |
| `state` is the same, `error` is set | An attempt to bring the link up failed | What failed |
| `state` is the same, `error` is `null` | The reason or the target changed (see below) | `null` |

**States.** A transport is always in one of four:

| `state` | Meaning | `reason` |
|---|---|---|
| `init` | Constructed and never started. Never emitted; it is only what `transport.status` reads before the first `setupSerial()`, `setupClient()`, `retarget()` or `reconnect()` | `null` |
| `disconnected` | The link is down and the transport is working to bring it up | `starting`, `dropped`, `reconnect`, `retarget`, `replaced`, `inactivity` |
| `connected` | The link is up | `opened` |
| `stopped` | The link is down and nothing will happen until the consumer calls something | `closed`, `no_address` |

`disconnected` means wait: the transport retries by itself, forever. `stopped` means someone has
to act. A transport never returns to `init`.

| `reason` | The change | `error` |
|---|---|---|
| `starting` | The transport was started, from `init` or `stopped` | `null` |
| `opened` | The link came up, the first time or again | `null` |
| `dropped` | A link that was up went down without being asked to | The cause, or `null` for a clean close by a TCP peer |
| `reconnect` | `reconnect()` took a live link down; it is reopened after the short pause | `null` |
| `retarget` | `retarget()` was called, whatever the state was | `null` |
| `replaced` | `setupSerial()` or `setupClient()` was called on a live link | `null` |
| `inactivity` | A TCP link was quiet for `inactivityTimeoutSec` and is being re-dialled | `null` |
| `closed` | `close()` was called | `null` |
| `no_address` | A retry found no usable address | `ERR_NCD_NO_ADDRESS` |

A status display can treat a short `disconnected` with the reason `inactivity`, `retarget` or
`replaced` as routine, since `connected` normally follows within milliseconds.

**The reason is the reason the link went down, and it stays.** `reconnect()`, `setupSerial()` and
`setupClient()` on a link that is already `disconnected` emit nothing and leave the reason as it
was, so a consumer that asks for a re-dial during an outage does not overwrite `dropped`. Two calls
are emitted without changing the state:

- `retarget()` while `disconnected`: the reason becomes `retarget` and `target` the new address.
  Each further `retarget()` is emitted too, with its new `target`.
- `close()` on a transport that is `stopped` for `no_address`: the reason becomes `closed`.

**`stateSince`** is reset only when `state` changes; a change of reason alone keeps it, and so
does a failed attempt. It is wall-clock time, for display. Do not compute a duration from it on a
host whose clock may be stepped, as a gateway's is when it first reaches a time server after boot.

**`error`** is a plain object, safe to log or put in a message, and `null` when there is none.
`code` is always a non-empty string:

| `code` | Meaning |
|---|---|
| `ECONNREFUSED`, `ECONNRESET`, `EHOSTUNREACH`, ... | Node's own code for a socket error |
| `ERR_NCD_CONNECT_TIMEOUT` | A TCP dial got no answer within `connectTimeoutMs` |
| `ERR_NCD_PORT_BUSY` | The serial port is held by another process |
| `ERR_NCD_NO_ADDRESS` | There is no usable host and port, or path and baud rate |
| `ERR_NCD_OPEN_FAILED` | An attempt to open failed and the underlying error had no code. Every other failed serial open |
| `ERR_NCD_LINK_ERROR` | A link that was up failed and the underlying error had no code. Every serial drop that carries an error |

`message` is the underlying error's text. For serial that is the operating system's wording and
varies by platform, so it is for display and logs; branch on `code`. `serialport` gives no codes at
all, so two things about a serial port are told apart like this:

- **The port is held by another process:** `ERR_NCD_PORT_BUSY`. The usual cause is a second
  container or service with the same port open. The lock it reports is advisory: a program that
  opens the port without taking the lock (`screen`, `cat`) is not detected, and both then read the
  same bytes. On Windows a held port reports "Access denied", the same as a permission problem, and
  reads `ERR_NCD_OPEN_FAILED`.
- **A missing device or a permission problem:** both read `ERR_NCD_OPEN_FAILED`. Call
  `serialSupport(path)`, which returns a `reason` (`missing`, `permission`). It opens nothing, so it
  cannot see a held port.

For a TCP host that answers nothing at all, each attempt takes `connectTimeoutMs` to fail first, so
with the defaults a failure is reported every 10 seconds. Nothing is reported for errors caused by a
`close()`.

**`target`** is the address the transport is using when the emit is made, read from its fields as
they are: `{host, port}` for `NcdTCP`, `{path, baudRate}` for `NcdSerial`.

**`transport.status`** returns the last message, and before the first start
`{state: 'init', reason: null, stateSince, error: null, target}`. Its `error` is the last failure
in the current state: each failed attempt replaces it, and any change sets it to that change's
`error`, which is `null` once the link is up. The object passed to a listener and the one the
getter returns are fresh each time; editing one changes nothing in the transport.

### Notices: `transport_comms_notice`

| `notice` | Other properties | When |
|---|---|---|
| `retry_scheduled` | `delayMs` | An attempt to open the link will be made after this delay. It follows the `comms_status` for whatever caused it |
| `inactivity_timeout` | `seconds` | A quiet TCP link is about to be replaced. It comes before the change to `disconnected` |
| `stale_error` | `error` | A port or socket this transport had already let go of reported an error. It says nothing about the current link |

More values of `notice` and more properties may be added; a listener should ignore what it does
not know. They are meant to be written to a log:

```js
transport.on('transport_comms_notice', (n) => log.debug('wireless-comms', n));
```

### Listeners that throw, and listeners that call back

A listener that throws stops neither the listeners after it nor what the transport does next.

- **`comms_status` and `transport_comms_notice`:** every listener is called, the transport carries
  on (a retry is still scheduled, a quiet link is still replaced), and each exception is thrown
  again on the next tick.
- **`data`:** every listener gets every byte of the chunk, the port or socket keeps reading, and
  the first exception of the chunk is thrown again on the next tick.
- **Parser events** (a frame type such as `receive_packet`, `digi_frame`,
  `protocol_comms_notice`): every listener is called, and each exception is thrown again on the
  next tick. A listener that throws on a frame's own event costs neither the listeners after it
  nor the `digi_frame` for that frame, and the frames behind it in the chunk are still read.

In every case the exception arrives as an uncaught exception, never in the code that called
`setupSerial()`, `setupClient()`, `close()`, `retarget()` or `reconnect()`, even when the emit
happened inside that call. A process with no `uncaughtException` handler exits on such a bug, as
it does for any listener that throws from a socket or timer callback.

A listener may call back into the transport: `close()`, `reconnect()`, `retarget()`,
`setupSerial()` or `setupClient()`. Events still reach every listener in the order they happened.
What the call emits is delivered after the event being handled has reached all its listeners, so a
listener registered later sees, for example, `dropped` and then `closed`, not the reverse. While
that earlier event is still being delivered, `transport.status` already reads the newer state.

**The library writes nothing to the console.** Everything it has to report goes out as an event
(`comms_status`, `transport_comms_notice`, `protocol_comms_notice`) or as a rejected promise. A
consumer that wants a log listens and writes its own; one that does not listen sees nothing.

**The transport owns reconnection.** After an unexpected drop, or a first attempt that fails, it
retries until the link is up. A consumer does not need to call anything to recover, and a
`comms_status` listener has no need to call `setupSerial()`, `setupClient()` or `reconnect()` on a
failure: a retry is already pending. Both transports handle a drop the same way. If the link had
been up for at least `reconnectMs`, it is reopened or re-dialled after the short pause described
below, and then every `reconnectMs` until it is up. A link that drops sooner than `reconnectMs` after it came up waits
`reconnectMs` first, so a port that opens and drops straight away, or a host that accepts and
closes every connection, is tried once per `reconnectMs`, not in a loop. A `retry_scheduled`
notice follows the drop only when it waits. When a serial drop is a write failure, `serialport` is still closing the
port as it reports it; the transport reopens as soon as that close has finished, since an open that
overtakes it finds the device locked. A retry never replaces an attempt that is still in flight.

| Call | Effect |
|---|---|
| `setupSerial()`, `setupClient()` | Opens the link, cancelling any retry that was pending. Called on a transport that already has one, replaces it: the status is `disconnected` (`replaced`), and writes are refused, until it is `connected` again |
| `write(bytes, cb)` | Sends an array of bytes or a `Buffer`. See below |
| `retarget(...)` | Points the transport at another address and opens it, after the short pause if it replaces a link. See below |
| `reconnect()` | Drops the link if it is up and reopens it after the short pause, not after `reconnectMs`; if that attempt fails, the usual retries follow. If the link is down, makes sure an attempt is pending or in flight, and emits nothing: an attempt already in flight is left to succeed or to report its failure. A live link goes to `disconnected` (`reconnect`); a transport that was never started, or is `stopped` for `no_address`, to `disconnected` (`starting`) |
| `close(cb)` | Stops: cancels any pending retry and closes the link, even one that is still opening. The status becomes `stopped` (`closed`). `cb`, if given, is called with no arguments once the link is down. The link stays closed, and `reconnect()` does nothing, until `setupSerial()` or `setupClient()` is called again. May be called from a `comms_status` listener to stop the automatic retry |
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
- Whatever the state was, `comms_status` reports `disconnected` with the reason `retarget` and the
  new `target`. `connected` follows when the new link is up; if it cannot be opened, the failures
  and the usual retries follow.
- It cancels a pending retry, and it opens a transport that `close()` had stopped.
- A request sent to the old address just before the call gets no answer and times out. Anything
  the consumer remembers about the old modem (its address, its network ID) is the consumer's to
  forget.

Use it instead of assigning `host` or `port`, or destroying `client`, from outside.

**Writing.** `cb` is optional.

- On an open link `write()` returns `true` and `cb` is called when the bytes have been handed to
  the operating system, with an error if that failed. `true` means accepted, not delivered: a write
  to a link that has died but not yet been noticed returns `true` and fails in `cb`.
- On a closed link nothing is queued. `write()` returns `false`, and `cb` is called on the next
  tick with an `Error` whose `code` is `ERR_NCD_NOT_CONNECTED`.

**Is the link up?** `transport.available` is `true` while it is, and `transport.status` gives the
full description. `available` is computed from the state, so the two cannot disagree, inside a
listener included: writes are accepted exactly while the state is `connected`. `_available`, which
older code used, reads the same value. Neither can be written: an assignment to `available` or
`_available` throws a `TypeError` in strict code (any class body or ES module) and does nothing
elsewhere. To take a link down, call `reconnect()`, `retarget()` or `close()`.

**The short pause before a link is replaced.** Whenever a transport replaces a port or socket
(`reconnect()`, `setupSerial()` or `setupClient()` on a transport that has one, `retarget()`, the
TCP inactivity timeout, and the first attempt after a drop), it first waits for the old one to be
closed and then 50 ms more, on both transports. The far end needs that moment. An ethernet modem
that takes one connection at a time refuses a dial that arrives while it still holds the old
connection, and a refused dial costs a whole `reconnectMs`: measured against one, half of the
dials made straight after a close were refused and none made 5 ms or more after it. A serial port
that has just been closed holds the device for a moment longer in the same way.

So these calls may be made straight after `close()`, or on a link that is up, and the outage is
about the pause plus the time to open or dial. While it lasts the status is `disconnected`,
writes are refused, and the attempt counts as in flight: a `reconnect()` or a retry leaves it
alone, and `close()` cancels it. The retries that follow a failed attempt wait `reconnectMs`,
not the pause. If the close of a serial port never finishes, the wait for it is given up after
`reconnectMs`.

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
| `partialFrameTimeoutMs` | 1000 | An unfinished frame with no byte arriving for this long is rejected, as `frame_timeout`. The wait is between one and two times the value, and one period longer after a stall (below) | Waits forever |
| `framingLostAfterBytes` | 1024 | Bytes discarded with no valid frame among them before the `framing_lost` notice | Never sent |

The timeout counts bytes the parser has processed, not bytes that have arrived. If the process is
blocked for longer than the timeout, the timer fires before the input that was waiting is read.
So a timer that fires more than 20 ms late rejects nothing and the frame is watched for one more
period. The cost is that a real stray start byte seen just before such a stall is held one period
longer. A stall that ends within 20 ms after the timeout is not recognised: a frame whose first
byte was processed alone just before it is still rejected.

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
`comms_status`.

Limits. A run of noise can contain a false frame with a matching checksum, about one candidate in
256; the checksum is one byte and nothing here changes that. A corrupt frame whose payload holds
something that looks like a frame header can delay the frames behind it until that false frame is
filled or times out; they are then delivered, late.

Every frame has `type`. Addresses are lower-case strings of colon-separated hex bytes, for example
`00:13:a2:00:42:11:75:de`. A `receive_packet`'s sender is in `mac`; other frame types use other
keys, such as `source_mac` on an `explicit_rx_indicator`.

Setting `modem.report_rssi = true` adds `rssi` to each `receive_packet`. It is a promise, not a
number: it resolves with the response to an `at_command('DB')`, and the signal strength is
`response.data[0]`, in dBm below zero.

**An `rssi` of 0 means the read failed.** It is not a signal strength: a real reading is never 0.
The promise never rejects. If the `DB` read fails or times out it resolves with `{data: [0]}`, so
the packet is still delivered and a consumer that stores `data[0]` stores 0. A read that times out
takes `localTimeoutMs` to resolve.

## Tests

```bash
npm test
```

The tests need no hardware and no native binary: the serial transport is tested against a stand-in
for `serialport`, and against `serialport`'s own stream class on its mock binding for what only the
real class shows (a write failure); the TCP transport against loopback sockets. They are written for Node 20 and later and have been run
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
| `test/hardware/held-port.js` | What `comms_status` carries for a held port and for a missing device | `PORT=/dev/ttymxc2 node test/hardware/held-port.js`, with the port free. A few seconds |

The hardware scripts only read from the modem. `test/hardware/README.md` has the Docker commands,
what to stop first, and the expected output for each section.

## License

MIT
