'use strict';
// NcdSerial against the real serialport stream class on @serialport/binding-mock, for what the fake
// serial port in test/helpers cannot show: the events serialport itself produces when a write
// fails. No native binary is loaded.
const Module = require('module');
const { SerialPortStream } = require('@serialport/stream');
const { MockBinding } = require('@serialport/binding-mock');

class SerialPort extends SerialPortStream{
	constructor(options){ super(Object.assign({ binding: MockBinding }, options)); }
}
const load = Module._load;
Module._load = function(request, ...rest){
	if(request === 'serialport') return { SerialPort: SerialPort };
	return load.call(this, request, ...rest);
};

const test = require('node:test');
const assert = require('node:assert');
const NcdSerial = require('../lib/transport/NcdSerial.js');
const { settled, up, track, wait, nextUncaught, nextStatus } = require('./helpers/util');

test.beforeEach(() => {
	MockBinding.reset();
	MockBinding.createPort('/dev/ttyMOCK');
});

async function opened(reconnectMs = 2000){
	const serial = new NcdSerial('/dev/ttyMOCK', 115200, { reconnectMs: reconnectMs });
	const events = track(serial, []);
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	settled(serial);
	return { serial, events, notices };
}
// Makes the next write fail, as a device that has gone away does. `closeDelayMs` makes the
// binding's close take that long, as a native close does; the mock's own close is immediate.
function failWrites(serial, closeDelayMs){
	const binding = serial.serial.port;
	const close = binding.close.bind(binding);
	if(closeDelayMs) binding.close = () => new Promise((done) => setTimeout(done, closeDelayMs)).then(close);
	binding.write = () => Promise.reject(new Error('EIO: i/o error, write'));
}

test('the real stream class opens, writes and reads through NcdSerial', async () => {
	const { serial, events } = await opened();
	const seen = [];
	serial.on('data', (b) => seen.push(b));
	await new Promise((done) => serial.write([1, 2, 3], done));
	assert.deepStrictEqual(Array.from(serial.serial.port.lastWrite), [1, 2, 3]);
	serial.serial.port.emitData(Buffer.from([9, 8]));
	await wait(5);
	assert.deepStrictEqual(seen, [9, 8]);
	await new Promise((done) => serial.close(done));
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:closed']);
});

// With a close that takes time, the library used to reopen from the stream's first 'close', before
// the device was released: the open failed with "Port is locked cannot open" and the link waited
// a whole reconnectMs.
test('a write failure with a slow close: one drop, then straight back up with no failed open', async () => {
	const { serial, events } = await opened();
	failWrites(serial, 15);
	const back = up(serial, 500);
	const started = Date.now();
	var writeError;
	assert.strictEqual(serial.write([1, 2, 3], (err) => { writeError = err; }), true);
	await back;
	assert.ok(Date.now() - started < 500, 'well inside reconnectMs');
	assert.match(writeError.message, /EIO/);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
	assert.strictEqual(serial.status.error, null);
	assert.strictEqual(serial.tout, null);
	await new Promise((done) => serial.close(done));
});

test('a write failure with an immediate close: one drop, and the late write error is only a notice', async () => {
	const { serial, events, notices } = await opened();
	failWrites(serial, 0);
	const back = up(serial, 500);
	serial.write([1, 2, 3]);
	await back;
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
	assert.deepStrictEqual(notices, ['stale_error']);
	await new Promise((done) => serial.close(done));
});

test('a port another handle has locked reports each failed open, with ERR_NCD_OPEN_FAILED', async () => {
	const { serial } = await opened();
	const second = new NcdSerial('/dev/ttyMOCK', 115200, { reconnectMs: 2000 });
	const events = track(second, []);
	second.setupSerial();
	await wait(20);
	assert.deepStrictEqual(events, ['disconnected:starting', 'fail:ERR_NCD_OPEN_FAILED']);
	assert.strictEqual(second.status.error.message, 'Port is locked cannot open');
	second.close();
	await new Promise((done) => serial.close(done));
});

// Findings of the third fresh-context review (2026-12-01).
// Makes the binding's close take `ms`, as a native close does, or never finish when `ms` is null.
function slowClose(serial, ms){
	const binding = serial.serial.port;
	const close = binding.close.bind(binding);
	binding.close = () => ms === null ? new Promise(() => {}) : new Promise((done) => setTimeout(done, ms)).then(close);
}

// serialport reads inside a promise. An exception thrown into it from a data listener stopped
// the port from reading for good, while it still read as open.
test('a data listener that throws does not stop the port from reading', async () => {
	const { serial } = await opened();
	const seen = [];
	serial.on('data', (b) => { seen.push(b); if(b == 2) throw new Error('data listener failed'); });
	const uncaught = nextUncaught();
	serial.serial.port.emitData(Buffer.from([1, 2, 3]));
	assert.match((await uncaught).message, /data listener failed/);
	serial.serial.port.emitData(Buffer.from([10, 11]));
	await wait(10);
	serial.serial.port.emitData(Buffer.from([12]));
	await wait(10);
	assert.deepStrictEqual(seen, [1, 2, 3, 10, 11, 12]);
	assert.strictEqual(serial.available, true);
	await new Promise((done) => serial.close(done));
});

test('retarget() on an open port with a slow close waits for it: no failed open', async () => {
	const { serial, events } = await opened();
	slowClose(serial, 15);
	const back = up(serial, 500);
	serial.retarget('/dev/ttyMOCK', 9600);
	await back;
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:retarget', 'connected:opened']);
	assert.strictEqual(serial.serial.baudRate, 9600);
	await new Promise((done) => serial.close(done));
});

test('setupSerial() on an open port, and from inside a drop listener, waits for the old port too', async () => {
	const { serial, events } = await opened();
	slowClose(serial, 15);
	var back = up(serial, 500);
	serial.setupSerial();
	await back;
	var took = false;
	serial.on('comms_status', (s) => { if(s.reason == 'dropped' && !took){ took = true; serial.setupSerial(); } });
	failWrites(serial, 15);
	back = up(serial, 500);
	serial.write([1]);
	await back;
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:replaced', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
	await new Promise((done) => serial.close(done));
});

test('close() while a replacement is waiting for the old port: it is never opened, and close(cb) calls back', async () => {
	const { serial, events } = await opened();
	slowClose(serial, 15);
	serial.retarget('/dev/ttyMOCK', 9600);
	const waiting = serial.serial;
	await new Promise((done) => serial.close(done));
	await wait(40);
	assert.strictEqual(waiting.isOpen, false);
	assert.strictEqual(waiting.opening, false);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:retarget', 'stopped:closed']);
});

test('a close of the transport\'s own that never returns is given up on after reconnectMs', async () => {
	const { serial, events } = await opened(60);
	slowClose(serial, null);
	const failed = nextStatus(serial, 'disconnected', 'dropped', 500);
	// An error on a port serialport is not closing itself: the transport closes it.
	serial.serial.emit('error', new Error('some stream error'));
	await failed;
	await wait(30);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR'], 'still waiting for the close');
	// Given up on after reconnectMs (60 ms), then the pause before the reopen (50 ms).
	await wait(160);
	assert.strictEqual(events[3], 'fail:ERR_NCD_OPEN_FAILED', 'a reopen was attempted once the close was given up on');
	assert.notStrictEqual(serial.tout, null, 'and the usual retries follow');
	var called = false;
	serial.close(() => { called = true; });
	await wait(10);
	assert.strictEqual(called, true, 'close(cb) is not held either');
});

// Every open succeeds and the first read fails, as a device that enumerates and then errors does.
// Reopening at once each time made 20000 opens in under a second, with reconnectMs at 5000.
test('a port that opens and drops every time is opened once per reconnectMs', async () => {
	const open = MockBinding.open;
	var opens = 0;
	MockBinding.open = async function(options){
		const port = await open.call(MockBinding, options);
		opens++;
		port.read = () => Promise.reject(new Error('EIO: i/o error, read'));
		return port;
	};
	const serial = new NcdSerial('/dev/ttyMOCK', 115200, { reconnectMs: 100 });
	const events = track(serial, []);
	try{
		serial.setupSerial();
		await wait(450);
	}finally{
		MockBinding.open = open;
	}
	await new Promise((done) => serial.close(done));
	assert.ok(opens >= 3 && opens <= 5, 'one open per 100 ms over 450 ms, got ' + opens);
	assert.strictEqual(events.filter((e) => e == 'connected:opened').length, opens);
	assert.strictEqual(events.filter((e) => e.startsWith('disconnected:dropped')).length, opens);
});
