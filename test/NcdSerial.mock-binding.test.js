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
const { up, track, wait } = require('./helpers/util');

test.beforeEach(() => {
	MockBinding.reset();
	MockBinding.createPort('/dev/ttyMOCK');
});

async function opened(){
	const serial = new NcdSerial('/dev/ttyMOCK', 115200, { reconnectMs: 2000 });
	const events = track(serial, []);
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	const ready = up(serial);
	serial.setupSerial();
	await ready;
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
