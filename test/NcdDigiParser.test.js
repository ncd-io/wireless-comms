'use strict';
const test = require('node:test');
const assert = require('node:assert');
const NcdDigiParser = require('../lib/protocol/NcdDigiParser.js');
const { fakeTransport, apiFrame } = require('./helpers/fake-transport');
const { quiet } = require('./helpers/util');

const MAC = [0x00, 0x13, 0xa2, 0x00, 0x41, 0x8c, 0x5f, 0x10];

function setup(){
	const transport = fakeTransport();
	const digi = new NcdDigiParser(transport);
	digi.localTimeoutMs = 50;
	digi.remoteTimeoutMs = 50;
	const frames = [];
	digi.on('digi_frame', (f) => frames.push(f));
	return { transport, digi, frames };
}
// The request promises reject on timeout when no response is fed in; most tests only look at
// what was written.
function sent(promise){ promise.catch(() => {}); }
// Calls fn for each protocol_comms_notice of one kind.
function onNotice(digi, kind, fn){
	digi.on('protocol_comms_notice', (n) => { if(n.notice == kind) fn(n); });
}

test('at_command builds an 0x08 frame and resolves with the matching response', async () => {
	const { transport, digi } = setup();
	const reply = digi.send.at_command('SL');
	assert.deepStrictEqual(transport.written[0], apiFrame(0x08, [1, 0x53, 0x4c]));
	transport.receive(apiFrame(0x88, [1, 0x53, 0x4c, 0, 0x41, 0x8c, 0x5f, 0x10]));
	const res = await reply;
	assert.strictEqual(res.type, 'at_command_response');
	assert.strictEqual(res.command, 'SL');
	assert.strictEqual(res.status, 'OK');
	assert.strictEqual(res.hasError, false);
	assert.deepStrictEqual(res.data, [0x41, 0x8c, 0x5f, 0x10]);
});

test('at_command with a parameter, and the queued form', () => {
	const { transport, digi } = setup();
	sent(digi.send.at_command('ID', [0x7f, 0xff]));
	sent(digi.send.at_command('ID', 5, true));
	assert.deepStrictEqual(transport.written[0], apiFrame(0x08, [1, 0x49, 0x44, 0x7f, 0xff]));
	assert.deepStrictEqual(transport.written[1], apiFrame(0x09, [2, 0x49, 0x44, 5]));
});

test('remote_at_command builds an 0x17 frame', () => {
	const { transport, digi } = setup();
	sent(digi.send.remote_at_command(MAC, 'NI', undefined, true));
	assert.deepStrictEqual(transport.written[0], apiFrame(0x17, [1, ...MAC, 0xff, 0xfe, 2, 0x4e, 0x49]));
});

test('a request with no response rejects after the timeout', async () => {
	const { digi } = setup();
	await assert.rejects(digi.send.at_command('SL'), (err) => {
		assert.strictEqual(err.error, 'Request timed out without response');
		return true;
	});
});

test('receive_packet carries the lower-cased MAC and the payload', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f, 0x01, 0x02]));
	assert.strictEqual(frames.length, 1);
	assert.strictEqual(frames[0].type, 'receive_packet');
	assert.strictEqual(frames[0].mac, '00:13:a2:00:41:8c:5f:10');
	assert.deepStrictEqual(frames[0].data, [0x7f, 0x01, 0x02]);
});

test('a frame with a bad checksum is reported and not parsed', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	var errors = 0;
	onNotice(digi, 'checksum_mismatch', () => errors++);
	const bytes = apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]);
	bytes[bytes.length - 1] ^= 0xff;
	transport.receive(bytes);
	assert.strictEqual(errors, 1);
	assert.strictEqual(frames.length, 0);
});

test('bytes before a start delimiter are skipped', () => {
	const { transport, frames } = setup();
	transport.receive([0x00, 0x11, ...apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f])]);
	assert.strictEqual(frames.length, 1);
});

// The three behavioural differences of the sensor library's fork (lib/DigiParser.js).
test('transmit_request builds an 0x10 frame from an array payload', () => {
	const { transport, digi } = setup();
	sent(digi.send.transmit_request(MAC, [0xf7, 0x01, 0x02]));
	assert.deepStrictEqual(transport.written[0],
		apiFrame(0x10, [1, ...MAC, 0xff, 0xfe, 0x00, 0xc0, 0xf7, 0x01, 0x02]));
});

test('transmit_request accepts a Buffer, a typed array or a single byte (ES-012)', () => {
	const { transport, digi } = setup();
	sent(digi.send.transmit_request(MAC, Buffer.from([0xf7, 0x01])));
	sent(digi.send.transmit_request(MAC, Uint8Array.from([0xf7, 0x01])));
	sent(digi.send.transmit_request(MAC, 0xf7));
	assert.deepStrictEqual(transport.written[0], apiFrame(0x10, [1, ...MAC, 0xff, 0xfe, 0x00, 0xc0, 0xf7, 0x01]));
	assert.deepStrictEqual(transport.written[1], apiFrame(0x10, [2, ...MAC, 0xff, 0xfe, 0x00, 0xc0, 0xf7, 0x01]));
	assert.deepStrictEqual(transport.written[2], apiFrame(0x10, [3, ...MAC, 0xff, 0xfe, 0x00, 0xc0, 0xf7]));
});

test('explicit_addressing_command builds a flat 0x11 frame (RC-009)', () => {
	const { transport, digi } = setup();
	sent(digi.send.explicit_addressing_command(MAC, 0xe8, 0xe8, [0x00, 0x14], [0xc1, 0x05], [0xaa]));
	assert.deepStrictEqual(transport.written[0],
		apiFrame(0x11, [1, ...MAC, 0xff, 0xfe, 0xe8, 0xe8, 0x00, 0x14, 0xc1, 0x05, 0x00, 0xc0, 0xaa]));
});

test('modem_status parses to an object with the status text and code (RC-006, ES-004)', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x8a, [0x00]));
	transport.receive(apiFrame(0x8a, [0x0b]));
	assert.deepStrictEqual(frames[0], { status: 'Hardware reset', status_code: 0, type: 'modem_status' });
	assert.deepStrictEqual(frames[1], { status: 'Network woke up', status_code: 11, type: 'modem_status' });
});

test('modem_status with a status byte the parser has no text for does not throw', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x8a, [0x02]));
	assert.deepStrictEqual(frames[0], { status: 'Unknown', status_code: 2, type: 'modem_status' });
});

// RC-005: parse() returned undefined for a type it has no decoder for and dataIn() then threw.
test('a frame type with no decoder is emitted as type "unknown", undecoded', () => {
	const { transport, digi, frames } = setup();
	const unknown = [];
	digi.on('unknown', (f) => unknown.push(f));
	transport.receive(apiFrame(0xa1, [1, 2, 3]));
	assert.deepStrictEqual(frames[0], { frame_type: 0xa1, data: [1, 2, 3], type: 'unknown' });
	assert.strictEqual(unknown.length, 1);
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]));
	assert.strictEqual(frames[1].type, 'receive_packet', 'and the parser carries on');
});

// RC-013: hasError followed the discovery byte, so a delivered frame that needed route discovery
// read as failed and a failed delivery on a known route read as fine.
test('transmit_status.hasError reports delivery failure, not route discovery', async () => {
	const { transport, digi } = setup();
	const delivered = digi.send.transmit_request(MAC, [1]);
	transport.receive(apiFrame(0x8b, [1, 0xff, 0xfe, 0, 0x00, 0x02]));
	const ok = await delivered;
	assert.strictEqual(ok.delivery_status, 'Success');
	assert.strictEqual(ok.discovery_status, 'Route discovery');
	assert.strictEqual(ok.hasError, false);

	const failed = digi.send.transmit_request(MAC, [1]);
	transport.receive(apiFrame(0x8b, [2, 0xff, 0xfe, 3, 0x01, 0x00]));
	const bad = await failed;
	assert.strictEqual(bad.delivery_status, 'MAC ACK failure');
	assert.strictEqual(bad.discovery_status, 'No discovery overhead');
	assert.strictEqual(bad.hasError, true);
});

// RC-007: `byte & 2 == 2` is `byte & 1`, so every test read bit 0.
test('receive options decode the ack bit, the broadcast bit and the delivery method', () => {
	const { transport, frames } = setup();
	const options = (byte) => {
		transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, byte, 0x7f]));
		return frames[frames.length - 1].receive_options;
	};
	assert.deepStrictEqual(options(0xc1), { ack: true, broadcast: false, type: 'DigiMesh' });
	assert.deepStrictEqual(options(0xc2), { ack: false, broadcast: true, type: 'DigiMesh' });
	assert.deepStrictEqual(options(0x81), { ack: true, broadcast: false, type: 'Repeater Mode' });
	assert.deepStrictEqual(options(0x42), { ack: false, broadcast: true, type: 'Point-Multipoint' });
	assert.deepStrictEqual(options(0x01), { ack: true, broadcast: false, type: '' });
});

// RC-008: chunk() sliced `this` and used an undeclared loop variable, so any 0x92 frame threw.
test('an I/O sample frame parses, with its analog samples as 16-bit values', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x92, [...MAC, 0xff, 0xfe, 0xc1, 1, 0x00, 0x03, 0x03, 0x00, 0x03, 0x02, 0x10, 0x01, 0x00]));
	assert.strictEqual(frames[0].type, 'io_data_sample_indicator');
	assert.strictEqual(frames[0].digital_samples, 3);
	assert.deepStrictEqual(frames[0].analog_samples, [0x0210, 0x0100]);
});

// RC-010: close() removed the data listener from the parser's own emitter, where it never was.
test('close() detaches the parser from the transport', () => {
	const { transport, digi, frames } = setup();
	assert.strictEqual(transport._emitter.listenerCount('data'), 1);
	digi.close();
	assert.strictEqual(transport._emitter.listenerCount('data'), 0);
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]));
	assert.strictEqual(frames.length, 0);
});

test('close() also detaches from a transport that has no removeListener()', () => {
	const transport = fakeTransport();
	delete transport.removeListener;
	const digi = new NcdDigiParser(transport);
	digi.close();
	assert.strictEqual(transport._emitter.listenerCount('data'), 0);
});

// RC-014: the guards were one short, giving a truncated digi_dd or an undefined rssi.
test('node identification: the optional fields appear only when the frame holds them whole', () => {
	const { transport, frames } = setup();
	const node = (length) => {
		const data = Array.from({ length }, (_, i) => i);
		transport.receive(apiFrame(0x95, data));
		return frames[frames.length - 1];
	};
	const short = node(34);
	assert.strictEqual('digi_dd' in short, false);
	assert.strictEqual('rssi' in short, false);
	const withDd = node(35);
	assert.deepStrictEqual(withDd.digi_dd, [31, 32, 33, 34]);
	assert.strictEqual('rssi' in withDd, false);
	const full = node(36);
	assert.deepStrictEqual(full.digi_dd, [31, 32, 33, 34]);
	assert.strictEqual(full.rssi, 35);
});

test('a request rejects at once when the transport refuses the write', async (t) => {
	quiet(t);
	const { transport, digi } = setup();
	digi.localTimeoutMs = 5000;
	digi.remoteTimeoutMs = 5000;
	transport.available = false;
	const started = Date.now();
	await assert.rejects(digi.send.at_command('SL'), (err) => {
		assert.strictEqual(err.error, 'Transport refused the write');
		assert.strictEqual(err.cause.code, 'ERR_NCD_NOT_CONNECTED');
		assert.deepStrictEqual(err.original, [8, 1, 0x53, 0x4c]);
		return true;
	});
	assert.ok(Date.now() - started < 1000, 'well before the 5 s response timeout');
	assert.strictEqual(digi._internal.listenerCount('digi-response:1'), 0, 'no listener left for the frame id');
});

// RC-038: close() left the parser's error listener on the transport.
test('close() leaves no listener of any kind on the transport', () => {
	const transport = fakeTransport();
	const before = transport._emitter.eventNames().length;
	for(var i = 0; i < 12; i++) new NcdDigiParser(transport).close();
	assert.strictEqual(transport._emitter.eventNames().length, before);
	assert.strictEqual(transport._emitter.listenerCount('error'), 0);
});

// RC-012: with report_rssi on, a failed DB read rejected a promise consumers do not catch, and the
// sensor library dropped the packet with it.
test('report_rssi: rssi resolves with the DB response', async () => {
	const { transport, digi, frames } = setup();
	digi.report_rssi = true;
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]));
	const packet = frames.find((f) => f.type == 'receive_packet');
	const id = transport.written[0][4];
	assert.deepStrictEqual(transport.written[0].slice(3, 7), [0x08, id, 0x44, 0x42], 'a DB read was sent');
	transport.receive(apiFrame(0x88, [id, 0x44, 0x42, 0x00, 0x3c]));
	const v = await packet.rssi;
	assert.strictEqual(v.data[0], 0x3c);
});

test('report_rssi: a DB read that times out resolves with rssi 0, it does not reject', async (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	digi.report_rssi = true;
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]));
	const packet = frames.find((f) => f.type == 'receive_packet');
	const v = await packet.rssi;
	assert.deepStrictEqual(v.data, [0]);
});

test('report_rssi: a DB read the transport refuses resolves with rssi 0', async (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	digi.report_rssi = true;
	transport.available = false;
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]));
	const v = await frames.find((f) => f.type == 'receive_packet').rssi;
	assert.deepStrictEqual(v.data, [0]);
});

test('report_rssi off: no rssi key and no DB read', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x90, [...MAC, 0xff, 0xfe, 0xc1, 0x7f]));
	assert.strictEqual('rssi' in frames[0], false);
	assert.strictEqual(transport.written.length, 0);
});

// Request timeouts: one default for requests the modem answers itself, one for requests that go
// over the air, and withTimeout() for a single call.
function timed(t){
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const transport = fakeTransport();
	const digi = new NcdDigiParser(transport);
	// Records how each request ended, so a test can look without awaiting.
	const watch = (promise) => {
		const state = { settled: false };
		promise.then(() => { state.settled = 'resolved'; }, (err) => { state.settled = err.error; });
		return state;
	};
	const flush = () => new Promise((resolve) => setImmediate(resolve));
	return { digi, watch, flush };
}
const TIMED_OUT = 'Request timed out without response';

test('both request timeouts default to 5 seconds', () => {
	const digi = new NcdDigiParser(fakeTransport());
	assert.strictEqual(digi.localTimeoutMs, 5000);
	assert.strictEqual(digi.remoteTimeoutMs, 5000);
});

test('localTimeoutMs governs AT commands and nothing else', async (t) => {
	quiet(t);
	const { digi, watch, flush } = timed(t);
	digi.localTimeoutMs = 100;
	const at = watch(digi.send.at_command('ID'));
	const queued = watch(digi.send.at_command('ID', undefined, true));
	const remoteAt = watch(digi.send.remote_at_command(MAC, 'NI'));
	const tx = watch(digi.send.transmit_request(MAC, [1]));
	const explicit = watch(digi.send.explicit_addressing_command(MAC, 1, 2, [0, 3], [0, 4], [1]));
	t.mock.timers.tick(100);
	await flush();
	assert.strictEqual(at.settled, TIMED_OUT);
	assert.strictEqual(queued.settled, TIMED_OUT);
	assert.strictEqual(remoteAt.settled, false);
	assert.strictEqual(tx.settled, false);
	assert.strictEqual(explicit.settled, false);
	t.mock.timers.tick(4900);
	await flush();
	assert.strictEqual(remoteAt.settled, TIMED_OUT);
	assert.strictEqual(tx.settled, TIMED_OUT);
	assert.strictEqual(explicit.settled, TIMED_OUT);
});

test('remoteTimeoutMs governs over-the-air requests and nothing else', async (t) => {
	quiet(t);
	const { digi, watch, flush } = timed(t);
	digi.remoteTimeoutMs = 100;
	const at = watch(digi.send.at_command('ID'));
	const remoteAt = watch(digi.send.remote_at_command(MAC, 'NI'));
	const tx = watch(digi.send.transmit_request(MAC, [1]));
	t.mock.timers.tick(100);
	await flush();
	assert.strictEqual(at.settled, false);
	assert.strictEqual(remoteAt.settled, TIMED_OUT);
	assert.strictEqual(tx.settled, TIMED_OUT);
});

test('send.withTimeout() sets the timeout of one call, shorter or longer than the default', async (t) => {
	quiet(t);
	const { digi, watch, flush } = timed(t);
	const quick = watch(digi.send.withTimeout(200).at_command('DB'));
	const normal = watch(digi.send.at_command('ID'));
	const slow = watch(digi.send.withTimeout(30000).at_command('ED', [5]));
	const quickTx = watch(digi.send.withTimeout(200).transmit_request(MAC, [1]));
	const quickRemote = watch(digi.send.withTimeout(200).remote_at_command(MAC, 'NI'));
	const quickExplicit = watch(digi.send.withTimeout(200).explicit_addressing_command(MAC, 1, 2, [0, 3], [0, 4], [1]));
	t.mock.timers.tick(200);
	await flush();
	assert.strictEqual(quick.settled, TIMED_OUT);
	assert.strictEqual(quickTx.settled, TIMED_OUT);
	assert.strictEqual(quickRemote.settled, TIMED_OUT);
	assert.strictEqual(quickExplicit.settled, TIMED_OUT);
	assert.strictEqual(normal.settled, false);
	t.mock.timers.tick(4800);
	await flush();
	assert.strictEqual(normal.settled, TIMED_OUT);
	assert.strictEqual(slow.settled, false);
	t.mock.timers.tick(25000);
	await flush();
	assert.strictEqual(slow.settled, TIMED_OUT);
});

test('send.withTimeout() leaves send and the defaults as they were', async (t) => {
	quiet(t);
	const { digi, watch, flush } = timed(t);
	const send = digi.send;
	const bound = digi.send.withTimeout(200);
	assert.notStrictEqual(bound, send);
	assert.strictEqual(digi.send, send);
	assert.strictEqual(digi.localTimeoutMs, 5000);
	bound.at_command('DB').catch(() => {});
	const after = watch(digi.send.at_command('ID'));
	t.mock.timers.tick(4999);
	await flush();
	assert.strictEqual(after.settled, false, 'a later plain call still gets the default');
});

test('a request sent with withTimeout() still resolves with its response', async () => {
	const { transport, digi } = setup();
	const pending = digi.send.withTimeout(1000).at_command('ID');
	const id = transport.written[0][4];
	transport.receive(apiFrame(0x88, [id, 0x49, 0x44, 0x00, 0x7f, 0xff]));
	const res = await pending;
	assert.deepStrictEqual(res.data, [0x7f, 0xff]);
});

test('send.withTimeout() refuses a value that is not a usable delay', () => {
	const digi = new NcdDigiParser(fakeTransport());
	for(const bad of [0, -1, NaN, Infinity, '500', null, undefined, 2147483648]){
		assert.throws(() => digi.send.withTimeout(bad), TypeError, String(bad));
	}
});

// RC-039: a stray 0x7E in front of a frame was read as a frame of 0x7E00 bytes, and everything
// after it was buffered as that frame's body.
test('a stray start delimiter loses nothing: the frame behind it is read again', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	var overflows = 0;
	onNotice(digi, 'frame_too_long', () => overflows++);
	transport.receive([0x7e]);
	for(var i = 0; i < 3; i++) transport.receive(apiFrame(0x90, MAC.concat([0xff, 0xfe, 0x01, i])));
	assert.strictEqual(overflows, 1, 'the impossible length is reported once');
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [0, 1, 2]);
	assert.deepStrictEqual(digi.temp, []);
});

test('maxFrameLength defaults to 1024; a frame of exactly that length is parsed, one over is refused', () => {
	const { transport, digi, frames } = setup();
	assert.strictEqual(digi.maxFrameLength, 1024);
	digi.maxFrameLength = 20;
	const body = (n) => MAC.concat([0xff, 0xfe, 0x01], new Array(n).fill(0x55));
	transport.receive(apiFrame(0x90, body(8)));  // length 20
	assert.strictEqual(frames.length, 1);
	transport.receive(apiFrame(0x90, body(9)));  // length 21
	assert.strictEqual(frames.length, 1);
	assert.deepStrictEqual(digi.temp, []);
});

test('maxFrameLength 0 turns the limit off', () => {
	const { transport, digi } = setup();
	digi.maxFrameLength = 0;
	transport.receive([0x7e, 0x7e, 0x00, 0x01]);
	assert.strictEqual(digi.temp.length, 4, 'still waiting for 0x7E00 bytes');
});

const rx = (...payload) => apiFrame(0x90, MAC.concat([0xff, 0xfe, 0x01], payload));
// Deterministic noise, so a failure can be reproduced.
function noise(n, seed){
	var out = [], x = seed;
	for(var i = 0; i < n; i++){ x = (Math.imul(x, 1664525) + 1013904223) >>> 0; out.push(x >>> 24); }
	return out;
}

test('a truncated frame does not take the next frame with it', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	var errors = 0;
	onNotice(digi, 'checksum_mismatch', () => errors++);
	transport.receive(rx(1, 1, 1, 1, 1, 1).slice(0, 10)); // the rest never arrives
	transport.receive(rx(2));
	transport.receive(rx(3));
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [2, 3]);
	assert.strictEqual(errors, 1);
});

test('a corrupted frame is reported once and the frames around it are untouched', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	var errors = 0;
	onNotice(digi, 'checksum_mismatch', () => errors++);
	const bad = rx(9, 9);
	bad[8] ^= 0x01;
	transport.receive([...rx(1), ...bad, ...rx(2)]);
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [1, 2]);
	assert.strictEqual(errors, 1);
});

test('a start delimiter inside a valid payload is data, not a new frame', () => {
	const { transport, digi, frames } = setup();
	var errors = 0;
	onNotice(digi, 'checksum_mismatch', () => errors++);
	onNotice(digi, 'frame_too_long', () => errors++);
	transport.receive(rx(0x7e, 0x00, 0x05, 0x90, 0x7e));
	transport.receive(rx(4));
	assert.strictEqual(frames.length, 2);
	assert.deepStrictEqual(frames[0].data, [0x7e, 0x00, 0x05, 0x90, 0x7e]);
	assert.strictEqual(errors, 0);
});

test('a valid frame hidden inside a corrupted one is recovered, in order', (t) => {
	quiet(t);
	const { transport, frames } = setup();
	const outer = rx(...rx(5), 0xaa); // a whole frame as the payload of another
	outer[outer.length - 1] ^= 0xff;  // and the outer one is corrupt
	transport.receive([...outer, ...rx(6)]);
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [5, 6]);
});

test('sustained garbage is announced once by a framing_lost notice, delivers nothing, and ends', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	const lost = [];
	var restored = 0;
	onNotice(digi, 'framing_lost', (info) => lost.push(info));
	onNotice(digi, 'framing_restored', () => restored++);
	transport.receive(noise(200000, 7));
	assert.strictEqual(lost.length, 1, 'once, not once per bad candidate');
	assert.ok(lost[0].discarded >= 1024);
	assert.strictEqual(frames.length, 0);
	assert.ok(digi.temp.length <= 1024 + 4, 'never holds more than one candidate');
	// The stream comes good: whatever candidate was open is worked through and frames flow.
	for(var i = 0; i < 80; i++) transport.receive(rx(i));
	assert.strictEqual(restored, 1);
	assert.ok(frames.length >= 76, 'at most a few lost to the open candidate: ' + frames.length);
	assert.strictEqual(frames[frames.length - 1].data[0], 79);
	// A second episode is announced again.
	transport.receive(noise(20000, 11));
	assert.strictEqual(lost.length, 2);
});

test('one corrupt frame is not a loss of sync', (t) => {
	quiet(t);
	const { transport, digi } = setup();
	var lost = 0;
	onNotice(digi, 'framing_lost', () => lost++);
	const bad = rx(...new Array(240).fill(0x33));
	bad[20] ^= 0x01;
	transport.receive([...bad, ...rx(1)]);
	assert.strictEqual(lost, 0);
});

test('framingLostAfterBytes 0 turns the framing_lost notice off', (t) => {
	quiet(t);
	const { transport, digi } = setup();
	digi.framingLostAfterBytes = 0;
	var lost = 0;
	onNotice(digi, 'framing_lost', () => lost++);
	transport.receive(noise(20000, 3));
	assert.strictEqual(lost, 0);
});

test('worst-case input is worked through quickly', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	const started = Date.now();
	transport.receive(new Array(50000).fill(0x7e));
	// Every byte opens a candidate that is long, plausible and wrong.
	for(var i = 0; i < 200; i++) transport.receive([0x7e, 0x03, 0xff, ...new Array(300).fill(0x7e)]);
	transport.receive(new Array(2000).fill([0x7e, 0x00, 0x02]).flat());
	assert.ok(Date.now() - started < 5000, 'took ' + (Date.now() - started) + ' ms');
	assert.strictEqual(frames.length, 0);
	assert.ok(digi.temp.length <= 1024 + 4);
});

test('an unfinished frame is given up after partialFrameTimeoutMs and what follows it is read', (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { transport, digi, frames } = setup();
	assert.strictEqual(digi.partialFrameTimeoutMs, 1000);
	const stale = [];
	onNotice(digi, 'frame_timeout', (n) => stale.push(n.data));
	// A false header promising 800 bytes, then a real frame, then silence.
	transport.receive([0x7e, 0x03, 0x20, 0x00]);
	transport.receive(rx(8));
	assert.strictEqual(frames.length, 0, 'held inside the false frame');
	t.mock.timers.tick(1000);
	assert.strictEqual(frames.length, 0, 'bytes arrived during the first period');
	t.mock.timers.tick(1000);
	assert.strictEqual(stale.length, 1);
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [8]);
	assert.deepStrictEqual(digi.temp, []);
});

test('a frame that keeps arriving, however slowly, is not given up', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { transport, digi, frames } = setup();
	var stale = 0;
	onNotice(digi, 'frame_timeout', () => stale++);
	for(const b of rx(1, 2, 3)){
		transport.receive([b]);
		t.mock.timers.tick(900);
	}
	assert.strictEqual(stale, 0);
	assert.strictEqual(frames.length, 1);
});

test('partialFrameTimeoutMs 0 turns the timeout off, and close() cancels a pending one', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const a = setup();
	a.digi.partialFrameTimeoutMs = 0;
	a.transport.receive([0x7e, 0x00, 0x20]);
	t.mock.timers.tick(60000);
	assert.strictEqual(a.digi.temp.length, 3);
	const b = setup();
	var stale = 0;
	onNotice(b.digi, 'frame_timeout', () => stale++);
	b.transport.receive([0x7e, 0x00, 0x20]);
	b.digi.close();
	t.mock.timers.tick(60000);
	assert.strictEqual(stale, 0);
	assert.strictEqual(b.digi._partialTimer, null);
});

// A frame too short for its type cannot be decoded; six decoders threw on one. It is refused
// with the other validity checks, as soon as the frame type has arrived.
const MIN_LENGTH = { 0x88: 5, 0x8a: 2, 0x8b: 7, 0x8d: 42, 0x8e: 18, 0x90: 12, 0x91: 18, 0x92: 16, 0x95: 32, 0x97: 15 };

test('every decoded frame type is accepted at its minimum length and refused one byte under', (t) => {
	quiet(t);
	for(const [type, min] of Object.entries(MIN_LENGTH)){
		const { transport, digi } = setup();
		var frames = 0, refused = 0;
		digi.on('digi_frame', () => frames++);
		onNotice(digi, 'frame_too_short', () => refused++);
		// The length field counts the type byte, so the body is one shorter.
		assert.doesNotThrow(() => transport.receive(apiFrame(Number(type), new Array(min - 1).fill(1))), 'type ' + type + ' at minimum');
		assert.strictEqual(frames, 1, 'type ' + type + ' at its minimum is delivered');
		if(min > 2){ // a body cannot be shorter than one byte and still be a frame
			assert.doesNotThrow(() => transport.receive(apiFrame(Number(type), new Array(min - 2).fill(1))), 'type ' + type + ' one under');
			assert.strictEqual(frames, 1, 'type ' + type + ' one under is not delivered');
			assert.strictEqual(refused, 1, 'type ' + type + ' one under is reported');
		}
		digi.close();
	}
});

test('a frame too short for its type is refused at its fourth byte, and what follows is read', (t) => {
	quiet(t);
	const { transport, digi, frames } = setup();
	const refused = [];
	onNotice(digi, 'frame_too_short', (n) => refused.push(n.data));
	transport.receive([0x7e, 0x00, 0x02, 0x90]);
	assert.deepStrictEqual(refused, [[0x7e, 0x00, 0x02, 0x90]]);
	assert.deepStrictEqual(digi.temp, []);
	transport.receive([0x01, 0x6e]); // the rest of that short frame
	transport.receive(apiFrame(0x90, MAC.concat([0xff, 0xfe, 0x01, 0x05])));
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [5]);
});

test('a frame type with no decoder has no minimum length', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0xa1, [0x01]));
	assert.strictEqual(frames.length, 1);
	assert.strictEqual(frames[0].type, 'unknown');
});

test('an I/O sample frame with no samples parses, with digital_samples 0', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x92, MAC.concat([0xff, 0xfe, 0x01, 0x01, 0x00, 0x00, 0x00])));
	assert.strictEqual(frames.length, 1);
	assert.strictEqual(frames[0].digital_samples, 0);
	assert.deepStrictEqual(frames[0].analog_samples, []);
});

test('every notice is a protocol_comms_notice object with its kind, and the old event names are gone', (t) => {
	quiet(t);
	const { transport, digi } = setup();
	const seen = [];
	digi.on('protocol_comms_notice', (n) => seen.push(n));
	for(const old of ['checksum_error', 'overflow_error', 'length_error', 'partial_frame_timeout', 'sync_lost', 'sync_restored']){
		digi.on(old, () => assert.fail(old + ' was emitted'));
	}
	const bad = rx(1);
	bad[bad.length - 1] ^= 0xff;
	transport.receive(bad);                        // checksum_mismatch
	transport.receive([0x7e, 0x7e, 0x00]);         // frame_too_long, leaving 7E 00 open
	transport.receive([0x02, 0x90]);               // frame_too_short
	transport.receive(noise(5000, 5));             // framing_lost, among others
	for(var i = 0; i < 40; i++) transport.receive(rx(i)); // framing_restored
	const kinds = new Set(seen.map((n) => n.notice));
	for(const kind of ['checksum_mismatch', 'frame_too_long', 'frame_too_short', 'framing_lost', 'framing_restored']){
		assert.ok(kinds.has(kind), kind);
	}
	assert.deepStrictEqual(seen[0], { notice: 'checksum_mismatch', data: bad });
	const lost = seen.find((n) => n.notice == 'framing_lost');
	assert.deepStrictEqual(Object.keys(lost), ['notice', 'discarded']);
	assert.deepStrictEqual(seen.find((n) => n.notice == 'framing_restored'), { notice: 'framing_restored' });
});

// RC-011: at_command() took an `expected` count that resolved on the first response anyway. It is
// removed. A command answered several times under one frame id resolves with the first response.
test('a command answered several times resolves with the first response; the rest are on digi_frame', async () => {
	const { transport, digi, frames } = setup();
	const reply = digi.send.at_command('ND');
	const answer = (n) => apiFrame(0x88, [1, 0x4e, 0x44, 0, n]);
	transport.receive(answer(1));
	const res = await reply;
	assert.strictEqual(res.type, 'at_command_response');
	assert.deepStrictEqual(res.data, [1]);
	transport.receive(answer(2));
	transport.receive(answer(3));
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [1, 2, 3]);
	assert.strictEqual(digi._internal.listenerCount('digi-response:1'), 0, 'no listener left for that id');
});

test('a fourth argument to at_command() is ignored', async () => {
	const { transport, digi } = setup();
	const reply = digi.send.at_command('ND', undefined, false, 3);
	transport.receive(apiFrame(0x88, [1, 0x4e, 0x44, 0, 7]));
	const res = await reply;
	assert.strictEqual(Array.isArray(res), false, 'one frame, not an array of frames');
	assert.strictEqual(digi._internal.listenerCount('digi-response:1'), 0);
});

// Every send method takes its payload and address as an array, a Buffer or a typed array.
test('at_command and remote_at_command accept a Buffer or typed array parameter', () => {
	const { transport, digi } = setup();
	sent(digi.send.at_command('ID', Buffer.from([0x7f, 0xff])));
	sent(digi.send.at_command('ID', Uint8Array.from([0x7f, 0xff])));
	sent(digi.send.at_command('ID', 0x7f));
	sent(digi.send.remote_at_command(Buffer.from(MAC), 'ID', Buffer.from([0x7f, 0xff])));
	assert.deepStrictEqual(transport.written[0], apiFrame(0x08, [1, 0x49, 0x44, 0x7f, 0xff]));
	assert.deepStrictEqual(transport.written[1], apiFrame(0x08, [2, 0x49, 0x44, 0x7f, 0xff]));
	assert.deepStrictEqual(transport.written[2], apiFrame(0x08, [3, 0x49, 0x44, 0x7f]));
	assert.deepStrictEqual(transport.written[3], apiFrame(0x17, [4, ...MAC, 0xff, 0xfe, 0x00, 0x49, 0x44, 0x7f, 0xff]));
});

test('explicit_addressing_command accepts a Buffer payload and address', () => {
	const { transport, digi } = setup();
	sent(digi.send.explicit_addressing_command(MAC, 0xe8, 0xe8, [0x00, 0x14], [0xc1, 0x05], [0xaa, 0xbb]));
	sent(digi.send.explicit_addressing_command(Buffer.from(MAC), 0xe8, 0xe8, [0x00, 0x14], [0xc1, 0x05], Buffer.from([0xaa, 0xbb])));
	const rest = [...MAC, 0xff, 0xfe, 0xe8, 0xe8, 0x00, 0x14, 0xc1, 0x05, 0x00, 0xc0, 0xaa, 0xbb];
	assert.deepStrictEqual(transport.written[0], apiFrame(0x11, [1, ...rest]));
	assert.deepStrictEqual(transport.written[1], apiFrame(0x11, [2, ...rest]));
});

// The remote AT command response has the shape of the local one.
test('a remote AT command response has hasError, and data false when there is none', () => {
	const { transport, frames } = setup();
	transport.receive(apiFrame(0x97, [1, ...MAC, 0xff, 0xfe, 0x49, 0x44, 0x00, 0x7f, 0xff]));
	transport.receive(apiFrame(0x97, [2, ...MAC, 0xff, 0xfe, 0x49, 0x44, 0x00]));
	transport.receive(apiFrame(0x97, [3, ...MAC, 0xff, 0xfe, 0x49, 0x44, 0x04]));
	assert.deepStrictEqual(frames[0].data, [0x7f, 0xff]);
	assert.strictEqual(frames[0].hasError, false);
	assert.strictEqual(frames[1].data, false);
	assert.strictEqual(frames[1].hasError, false);
	assert.strictEqual(frames[2].status, 'Tx Failure');
	assert.strictEqual(frames[2].hasError, true);
	assert.strictEqual(frames[2].data, false);
});

test('route information spells ack_timeouts correctly', () => {
	const { transport, frames } = setup();
	const body = new Array(41).fill(0);
	body[6] = 3;
	transport.receive(apiFrame(0x8d, body));
	assert.strictEqual(frames[0].ack_timeouts, 3);
	assert.ok(!('ack_timouts' in frames[0]));
});

test('removeListener() detaches a parser listener', () => {
	const { transport, digi } = setup();
	var seen = 0;
	const fn = () => seen++;
	digi.on('digi_frame', fn);
	transport.receive(apiFrame(0x8a, [0x00]));
	digi.removeListener('digi_frame', fn);
	transport.receive(apiFrame(0x8a, [0x00]));
	assert.strictEqual(seen, 1);
});

test('a setting refuses a value that cannot work, and keeps the one it had', () => {
	const { digi } = setup();
	for(const bad of [0, -1, '5000', NaN, Infinity, null, undefined, 2147483648]){
		assert.throws(() => { digi.localTimeoutMs = bad; }, TypeError, 'localTimeoutMs ' + String(bad));
		assert.throws(() => { digi.remoteTimeoutMs = bad; }, TypeError, 'remoteTimeoutMs ' + String(bad));
	}
	for(const bad of [-1, 1.5, '1024', NaN, 65536]){
		assert.throws(() => { digi.maxFrameLength = bad; }, TypeError, 'maxFrameLength ' + String(bad));
	}
	for(const bad of [-1, 1.5, '1024', NaN]){
		assert.throws(() => { digi.framingLostAfterBytes = bad; }, TypeError, 'framingLostAfterBytes ' + String(bad));
	}
	for(const bad of [-1, '1000', NaN, 2147483648]){
		assert.throws(() => { digi.partialFrameTimeoutMs = bad; }, TypeError, 'partialFrameTimeoutMs ' + String(bad));
	}
	assert.strictEqual(digi.localTimeoutMs, 50);
	assert.strictEqual(digi.maxFrameLength, 1024);
	// 0 turns these three off.
	digi.maxFrameLength = 0;
	digi.framingLostAfterBytes = 0;
	digi.partialFrameTimeoutMs = 0;
	assert.strictEqual(digi.partialFrameTimeoutMs, 0);
});

test('transport is the transport the parser was given, and serial is the same object', () => {
	const { transport, digi } = setup();
	assert.strictEqual(digi.transport, transport);
	assert.strictEqual(digi.serial, transport);
	const other = fakeTransport();
	digi.serial = other;
	assert.strictEqual(digi.transport, other);
	sent(digi.send.at_command('SL'));
	assert.strictEqual(other.written.length, 1);
	assert.strictEqual(transport.written.length, 0);
});

test("the parser's internal events are not on its public emitter", async () => {
	const { transport, digi } = setup();
	const seen = [];
	digi.on('digi-response:1', () => seen.push('response'));
	digi.on('close', () => seen.push('close'));
	const reply = digi.send.at_command('SL');
	transport.receive(apiFrame(0x88, [1, 0x53, 0x4c, 0x00, 0x42]));
	assert.strictEqual((await reply).status, 'OK');
	digi.close();
	assert.deepStrictEqual(seen, []);
	assert.strictEqual(transport._emitter.listenerCount('data'), 0, 'close() still detaches');
});

// The library logs nothing itself: what it has to say goes out as events, for the consumer to log.
test('the parser writes nothing to console.log', async (t) => {
	const lines = [];
	const log = console.log;
	console.log = (...args) => lines.push(args);
	t.after(() => { console.log = log; });
	const { transport, digi } = setup();
	const notices = [];
	digi.on('protocol_comms_notice', (n) => notices.push(n.notice));
	const bad = apiFrame(0x8a, [0x00]);
	bad[bad.length - 1] ^= 0xff;
	transport.receive(bad);
	transport.receive(noise(3000, 7));
	transport.available = false;
	await assert.rejects(digi.send.at_command('SL'));
	digi.close();
	assert.ok(notices.includes('checksum_mismatch'));
	assert.ok(notices.includes('framing_lost'));
	assert.deepStrictEqual(lines, []);
});

// Collects the uncaught exceptions that running `fn` leads to, taking them away from the test
// runner. The parser rethrows a listener's exception on the next tick.
async function uncaughtFrom(fn){
	const original = process.listeners('uncaughtException');
	const seen = [];
	process.removeAllListeners('uncaughtException');
	process.on('uncaughtException', (err) => seen.push(err.message));
	try{
		fn();
		await new Promise((done) => setImmediate(done));
	}finally{
		process.removeAllListeners('uncaughtException');
		original.forEach((l) => process.on('uncaughtException', l));
	}
	return seen;
}

// The parser's emits were plain emit(): the first listener that threw cost the listeners after it
// and the 'digi_frame' for that frame.
test('a frame listener that throws costs neither the listeners after it nor digi_frame', async () => {
	const { transport, digi, frames } = setup();
	var first = 0, second = 0;
	digi.on('receive_packet', () => { first++; throw new Error('decoder bug'); });
	digi.on('receive_packet', () => second++);
	var thrownInto = 0;
	const uncaught = await uncaughtFrom(() => {
		try{ transport.receive(rx(1).concat(rx(2))); }catch(err){ thrownInto++; }
	});
	assert.strictEqual(first, 2);
	assert.strictEqual(second, 2, 'the listener after the one that throws');
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [1, 2], 'digi_frame for both frames');
	assert.strictEqual(thrownInto, 0, 'nothing is thrown into the code that delivered the bytes');
	assert.deepStrictEqual(uncaught, ['decoder bug', 'decoder bug'], 'each exception arrives on the next tick');
});

test('a digi_frame or protocol_comms_notice listener that throws does not stop the next one', async () => {
	const { transport, digi, frames } = setup();
	const late = [];
	digi.on('digi_frame', () => { throw new Error('log bug'); });
	digi.on('digi_frame', (f) => late.push(f.data[0]));
	const notices = [];
	digi.on('protocol_comms_notice', () => { throw new Error('notice bug'); });
	digi.on('protocol_comms_notice', (n) => notices.push(n.notice));
	const bad = rx(9);
	bad[bad.length - 1] ^= 0xff;
	const uncaught = await uncaughtFrom(() => transport.receive(bad.concat(rx(3))));
	assert.deepStrictEqual(notices, ['checksum_mismatch']);
	assert.deepStrictEqual(late, [3]);
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [3], 'the frame behind the rejected one is still read');
	assert.deepStrictEqual(uncaught.sort(), ['log bug', 'notice bug']);
});

// The partial-frame timer sees bytes processed, not bytes arrived. Blocked past the timeout, Node
// runs the expired timer before it reads the input that is waiting.
function block(ms){
	const end = performance.now() + ms;
	while(performance.now() < end);
}

test('a partial frame is not given up by a timer that fired late: the process was blocked', async () => {
	const { transport, digi, frames } = setup();
	digi.partialFrameTimeoutMs = 50;
	var stale = 0;
	onNotice(digi, 'frame_timeout', () => stale++);
	const frame = rx(7);
	// The first byte alone, then the loop is blocked well past the timeout with the rest of the
	// frame waiting. The expired timer runs first; the rest is read after it.
	transport.receive(frame.slice(0, 1));
	await new Promise((done) => setImmediate(done));
	block(200);
	await new Promise((done) => setImmediate(done));
	assert.strictEqual(stale, 0, 'the late timer rejected nothing');
	assert.deepStrictEqual(digi.temp, [0x7e], 'the candidate is still held');
	transport.receive(frame.slice(1));
	assert.deepStrictEqual(frames.map((f) => f.data[0]), [7]);
	assert.strictEqual(stale, 0);
});

test('after a late timer, a partial frame that stays unfinished is still given up one period on', async () => {
	const { transport, digi } = setup();
	digi.partialFrameTimeoutMs = 50;
	var stale = 0;
	onNotice(digi, 'frame_timeout', () => stale++);
	transport.receive([0x7e]);
	await new Promise((done) => setImmediate(done));
	block(200);
	await new Promise((done) => setImmediate(done));
	assert.strictEqual(stale, 0);
	// No fixed wait: on a busy machine the next timer can run late too and watch once more.
	await new Promise((done, fail) => {
		const giveUp = setTimeout(() => fail(new Error('the partial frame was never given up')), 3000);
		onNotice(digi, 'frame_timeout', () => { clearTimeout(giveUp); done(); });
	});
	assert.strictEqual(stale, 1, 'held longer, not for good');
	assert.deepStrictEqual(digi.temp, []);
});

test('with no stall, a partial frame is given up after one period of silence', async () => {
	const { transport, digi } = setup();
	digi.partialFrameTimeoutMs = 50;
	var stale = 0;
	onNotice(digi, 'frame_timeout', () => stale++);
	const started = performance.now();
	transport.receive([0x7e]);
	// The parser's timer is unref'd, so this one holds the loop open while the test waits on it.
	await new Promise((done, fail) => {
		const giveUp = setTimeout(() => fail(new Error('the partial frame was never given up')), 3000);
		onNotice(digi, 'frame_timeout', () => { clearTimeout(giveUp); done(); });
	});
	const took = performance.now() - started;
	assert.strictEqual(stale, 1);
	// At least one period. No upper bound to the millisecond: a timer that runs late on a busy
	// machine watches for another period.
	assert.ok(took >= 45 && took < 2000, 'on the real clock: ' + took.toFixed(0) + ' ms');
});
