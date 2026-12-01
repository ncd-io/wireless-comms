'use strict';
const FakeSerialPort = require('./helpers/fake-serialport');
const test = require('node:test');
const assert = require('node:assert');
const NcdSerial = require('../lib/transport/NcdSerial.js');
const { next, nextStatus, up, dropped, track, tick, quiet } = require('./helpers/util');

test.beforeEach(() => FakeSerialPort.reset());

test('setupSerial() opens the port and announces ready', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	assert.strictEqual(serial._available, true);
	assert.strictEqual(FakeSerialPort.last().path, '/dev/ttyFAKE');
	assert.strictEqual(FakeSerialPort.last().options.baudRate, 115200);
});

test('incoming data is emitted one byte at a time', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	const seen = [];
	serial.on('data', (b) => seen.push(b));
	FakeSerialPort.last().simulateData([0x7e, 0x00, 0x04]);
	assert.deepStrictEqual(seen, [0x7e, 0x00, 0x04]);
});

test('a failed open is retried every 5 seconds until it succeeds', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	t.mock.timers.tick(4999);
	assert.strictEqual(FakeSerialPort.instances.length, 1, 'no retry before 5 s');
	t.mock.timers.tick(1);
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'retried at 5 s');
	await tick();
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(serial._available, true);
	assert.strictEqual(FakeSerialPort.instances.length, 3);
});

// RC-004: a fired or cleared timer left in `tout` reads as "a retry is pending" when none is.
test('no retry handle is left behind once the port is open', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	await tick();
	assert.notStrictEqual(serial.tout, null, 'a retry is pending');
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(serial._available, true);
	assert.strictEqual(serial.tout, null);
});

// RC-002 and the write-on-closed-link ruling: nothing is queued for the next ready.
test('write() on a closed port fails at once and is never replayed', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const listeners = serial._emitter.listenerCount('comms_status');

	var error;
	const returned = serial.write([1, 2, 3], (err) => { error = err; });
	assert.strictEqual(returned, false);
	assert.strictEqual(error, undefined, 'the callback is not called synchronously');
	await tick();
	assert.ok(error instanceof Error);
	assert.strictEqual(error.code, 'ERR_NCD_NOT_CONNECTED');
	assert.strictEqual(serial._emitter.listenerCount('comms_status'), listeners, 'no listener left behind');

	assert.strictEqual(serial.write([4, 5, 6]), false, 'no callback is fine');

	const ready = up(serial);
	serial.setupSerial();
	await ready;
	await tick();
	assert.deepStrictEqual(FakeSerialPort.last().written, [], 'nothing was held back and sent on ready');
});

test('write() on an open port passes the bytes through', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	var error = 'not called';
	assert.strictEqual(serial.write([1, 2, 3], (err) => { error = err; }), true);
	await tick();
	assert.strictEqual(error, null);
	assert.deepStrictEqual(FakeSerialPort.last().written, [[1, 2, 3]]);
});

// The reconnect contract (RC-030 and the rulings in the rebuild plan).
async function opened(){
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	track(serial, events);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	return { serial, events, port: FakeSerialPort.last() };
}

test('an unexpected drop is announced and the port reopens at once', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	port.simulateDrop();
	assert.strictEqual(serial._available, false);
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'a new port object, with no delay');
	await tick();
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
});

test('a drop whose device is gone retries every 5 seconds until it is back', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	FakeSerialPort.failOpen = true;
	port.simulateDrop();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 3);
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
	assert.strictEqual(serial.tout, null);
});

test('reconnect() on an open port closes it and reopens after 5 seconds', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	serial.reconnect();
	assert.strictEqual(serial._available, false);
	await tick();
	assert.strictEqual(port.isOpen, false, 'the port was closed');
	t.mock.timers.tick(4999);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1, 'not reopened before 5 s');
	t.mock.timers.tick(1);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:reconnect', 'connected:opened']);
});

test('reconnect() on a port that is already retrying opens no second port', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	await tick();
	serial.reconnect();
	serial.reconnect();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'one retry, on schedule');
});

test('close() cancels a pending retry', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	await tick();
	assert.notStrictEqual(serial.tout, null);
	serial.close();
	assert.strictEqual(serial.tout, null);
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(20000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	assert.strictEqual(serial._available, false);
});

test('close() while the port is still opening leaves it closed and unannounced', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	var readies = 0;
	serial.on('comms_status', (s) => { if(s.status == 'connected') readies++; });
	serial.setupSerial();
	serial.close();
	await tick();
	await tick();
	assert.strictEqual(readies, 0);
	assert.strictEqual(serial._available, false);
	assert.strictEqual(FakeSerialPort.last().isOpen, false);
});

test('after close(), reconnect() does nothing until setupSerial() is called', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, port } = await opened();
	serial.close();
	await tick();
	assert.strictEqual(port.isOpen, false);
	serial.reconnect();
	assert.strictEqual(serial.tout, null, 'no retry scheduled');
	t.mock.timers.tick(20000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);

	serial.setupSerial();
	await tick();
	assert.strictEqual(serial._available, true);
});

test('a port object that has been replaced is ignored', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	serial.setupSerial();
	await tick();
	const seen = [];
	serial.on('data', (b) => seen.push(b));
	port.simulateData([1, 2, 3]);
	port.simulateDrop();
	await tick();
	assert.deepStrictEqual(seen, []);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:replaced', 'connected:opened']);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	assert.strictEqual(serial._available, true);
});

// RC-031: close(cb) never called its callback.
test('close(cb) calls back once the port is down', async () => {
	const { serial, port } = await opened();
	await new Promise((resolve) => serial.close(resolve));
	assert.strictEqual(port.isOpen, false);
});

test('close(cb) calls back on a transport that was never opened', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	await new Promise((resolve) => serial.close(resolve));
});

test('removeListener() detaches a listener added with on()', () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	var calls = 0;
	const listener = () => calls++;
	serial.on('data', listener);
	serial._emitter.emit('data', 1);
	serial.removeListener('data', listener);
	serial._emitter.emit('data', 2);
	assert.strictEqual(calls, 1);
});

// serialport 10 and later: a named export, constructed from one options object.
test('the port is constructed the serialport 12 way, closed until opened', async () => {
	const { port } = await opened();
	assert.strictEqual(port.objectForm, true, 'one options object, not (path, options)');
	assert.strictEqual(port.path, '/dev/ttyFAKE');
	assert.strictEqual(port.options.baudRate, 115200);
	assert.strictEqual(port.options.autoOpen, false);
});

test('NcdSerial.list() resolves with the ports serialport reports', async () => {
	FakeSerialPort.ports = [{ path: '/dev/ttyUSB0', manufacturer: 'FTDI' }];
	assert.deepStrictEqual(await NcdSerial.list(), [{ path: '/dev/ttyUSB0', manufacturer: 'FTDI' }]);
});

// The options argument (plan addendum A-1).
test('with no options the reconnect time is 5 seconds', () => {
	assert.strictEqual(new NcdSerial('/dev/ttyFAKE', 115200).serialReconnectTime, 5000);
});

test('reconnectMs sets the delay reconnect() waits', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 250 });
	assert.strictEqual(serial.serialReconnectTime, 250);
	var opens = 0;
	serial.setupSerial = () => { opens++; };
	serial.reconnect();
	t.mock.timers.tick(249);
	assert.strictEqual(opens, 0);
	t.mock.timers.tick(1);
	assert.strictEqual(opens, 1);
});

test('a bad options argument is refused', () => {
	assert.throws(() => new NcdSerial('/dev/ttyFAKE', 115200, 5000), TypeError);
	assert.throws(() => new NcdSerial('/dev/ttyFAKE', 115200, null), TypeError);
	assert.throws(() => new NcdSerial('/dev/ttyFAKE', 115200, {}, {}), TypeError);
	assert.throws(() => new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 0 }), TypeError);
	assert.throws(() => new NcdSerial('/dev/ttyFAKE', 115200, { inactivityTimeoutSec: 5 }), /inactivityTimeoutSec/);
});

// RC-035: the reopen that follows a drop undid a close() made by a listener.
test('close() from inside a status listener holds: no reopen, no retry', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') serial.close(); });
	port.simulateDrop();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1, 'no new port object');
	assert.strictEqual(serial.tout, null, 'no retry pending');
	t.mock.timers.tick(20000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	assert.strictEqual(serial._available, false);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'stopped:closed']);
});

test('setupSerial() from inside a status listener opens one port, not two', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') serial.setupSerial(); });
	port.simulateDrop();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
});

// RC-036: close(cb) called back before a port that was still opening had been closed.
test('close(cb) on a port that is still opening calls back only once it is down', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	const port = FakeSerialPort.last();
	var opened = false, closed = false;
	port.on('open', () => { opened = true; });
	port.on('close', () => { closed = true; });
	await new Promise((resolve) => serial.close(resolve));
	assert.strictEqual(opened, true, 'the open in flight finished');
	assert.strictEqual(closed, true, 'and the port was closed before the callback');
	assert.strictEqual(port.isOpen, false);
	assert.strictEqual(serial._available, false);
});

test('close(cb) on a port whose open then fails still calls back', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	await new Promise((resolve) => serial.close(resolve));
	assert.strictEqual(serial.tout, null, 'no retry was scheduled');
});

test('a second close(cb) while the first is still closing waits for the port too', async () => {
	const { serial, port } = await opened();
	var closed = false;
	port.on('close', () => { closed = true; });
	const order = [];
	const first = new Promise((resolve) => serial.close(() => { order.push('first'); resolve(); }));
	const second = new Promise((resolve) => serial.close(() => { order.push(closed ? 'second' : 'second-early'); resolve(); }));
	await Promise.all([first, second]);
	assert.deepStrictEqual(order, ['first', 'second']);
});

// RC-037: a delay too large for a timer is clamped by Node to 1 ms.
test('a reconnectMs too large for a timer is refused', () => {
	assert.throws(() => new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 2147483648 }), TypeError);
	assert.strictEqual(new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 2147483647 }).serialReconnectTime, 2147483647);
});

// RC-034, serial side.
const noAddress = (fn) => assert.throws(fn, (err) => err.code === 'ERR_NCD_NO_ADDRESS');

test('setupSerial() refuses a missing path or a baud rate that is not a number', () => {
	for(const path of [null, undefined, '', '  ', 7]){
		noAddress(() => new NcdSerial(path, 115200).setupSerial());
	}
	for(const baud of [null, undefined, 0, -9600, NaN, '115200', 'fast']){
		noAddress(() => new NcdSerial('/dev/ttyFAKE', baud).setupSerial());
	}
	assert.strictEqual(FakeSerialPort.instances.length, 0, 'no port object was created');
});

test('a refused setupSerial() leaves the port that is open alone', async () => {
	const { serial, port } = await opened();
	serial.port = '';
	noAddress(() => serial.setupSerial());
	assert.strictEqual(serial.serial, port);
	assert.strictEqual(port.isOpen, true);
	assert.strictEqual(serial._available, true);
});

test('reconnect() with no path does not throw from the retry timer, and goes idle', (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial(undefined, 115200);
	serial.reconnect();
	t.mock.timers.tick(5000);
	assert.strictEqual(FakeSerialPort.instances.length, 0);
	assert.strictEqual(serial.tout, null);
});

test('a retry that finds no path discards a port that is still opening', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.on('transport_error', () => {});
	serial.setupSerial();
	serial.reconnect();
	serial.port = undefined;
	t.mock.timers.tick(5000);
	assert.strictEqual(serial.status, 'stopped');
	await tick();
	await tick();
	assert.strictEqual(serial.status, 'stopped', 'the open that was in flight does not bring it up');
	assert.strictEqual(serial.available, false);
	assert.strictEqual(FakeSerialPort.last().isOpen, false);
});

test('a path cleared while the port is open: a drop does not throw, the transport stops', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	serial.port = undefined;
	port.simulateDrop();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1, 'no reopen was attempted');
	assert.strictEqual(serial._available, false);
	assert.strictEqual(serial.tout, null);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'stopped:no_address']);
});

// RC-040: a failed open is reported by transport_error, with the error, and never as a drop.
test('a port that will not open emits transport_error per attempt and never reads as dropped', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const errors = [];
	var drops = 0;
	serial.on('transport_error', (err) => errors.push(err));
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') drops++; });
	serial.setupSerial();
	await tick();
	assert.strictEqual(errors.length, 1);
	assert.ok(errors[0] instanceof Error);
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(errors.length, 2);
	assert.strictEqual(drops, 0);
	serial.close();
});

test('a port held by another process gives transport_error the code ERR_NCD_PORT_BUSY', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = 'Error Resource temporarily unavailable Cannot lock port';
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const errors = [];
	serial.on('transport_error', (err) => errors.push(err));
	serial.setupSerial();
	await tick();
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0].code, 'ERR_NCD_PORT_BUSY');
	assert.match(errors[0].message, /Cannot lock port/);
	serial.close();
});

test('any other failed open has no code', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const errors = [];
	serial.on('transport_error', (err) => errors.push(err));
	serial.setupSerial();
	await tick();
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0].code, undefined);
	serial.close();
});

test('a drop emits transport_error with the cause, then the change of status', async (t) => {
	quiet(t);
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	serial.on('transport_error', (err) => events.push(['transport_error', err instanceof Error]));
	serial.on('comms_status', (s) => events.push([s.status, s.reason]));
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	FakeSerialPort.last().simulateDrop();
	assert.deepStrictEqual(events, [['disconnected', 'starting'], ['connected', 'opened'], ['transport_error', true], ['disconnected', 'dropped']]);
	serial.close();
});

test('no transport_error from a port that close() caught while opening', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	var failures = 0;
	serial.on('transport_error', () => failures++);
	serial.setupSerial();
	serial.close();
	await tick();
	assert.strictEqual(failures, 0);
});

test('available says whether the link is up, and cannot be assigned', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	assert.strictEqual(serial.available, false);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	assert.strictEqual(serial.available, true);
	assert.throws(() => { serial.available = false; }, TypeError);
	await new Promise((done) => serial.close(done));
	assert.strictEqual(serial.available, false);
});

test('a listener that throws does not cost the rest of the received chunk', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	const seen = [];
	serial.on('data', (b) => { seen.push(b); if(b == 1) throw new Error('listener failed'); });
	assert.throws(() => FakeSerialPort.last().simulateData([1, 2, 3]), /listener failed/);
	assert.deepStrictEqual(seen, [1, 2, 3]);
	serial.close();
});

test('retarget() moves to another port and baud rate at once', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	track(serial, events);
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	const first = FakeSerialPort.last();
	ready = up(serial);
	serial.retarget('/dev/ttyOTHER', 9600);
	assert.strictEqual(serial.available, false, 'down until the new port is open');
	await ready;
	await tick();
	const second = FakeSerialPort.last();
	assert.notStrictEqual(second, first);
	assert.strictEqual(first.isOpen, false);
	assert.strictEqual(second.path, '/dev/ttyOTHER');
	assert.strictEqual(second.options.baudRate, 9600);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:retarget', 'connected:opened']);
	assert.strictEqual(serial.write([1]), true);
	assert.strictEqual(second.written.length, 1);
	serial.close();
});

test('retarget() refuses a bad address or option and leaves the port open', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	const port = FakeSerialPort.last();
	assert.throws(() => serial.retarget('', 115200), { code: 'ERR_NCD_NO_ADDRESS' });
	assert.throws(() => serial.retarget('/dev/ttyOTHER', 0), { code: 'ERR_NCD_NO_ADDRESS' });
	assert.throws(() => serial.retarget('/dev/ttyOTHER', 9600, { reconnectMs: 0 }), TypeError);
	assert.throws(() => serial.retarget('/dev/ttyOTHER', 9600, {}, 'extra'), TypeError);
	assert.strictEqual(serial.port, '/dev/ttyFAKE');
	assert.strictEqual(serial.baudRate, 115200);
	assert.strictEqual(serial.available, true);
	assert.strictEqual(FakeSerialPort.last(), port);
	assert.strictEqual(port.isOpen, true);
	serial.close();
});

test('retarget() opens a closed transport, cancels a pending retry and takes reconnectMs', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	serial.setupSerial();
	await tick();
	assert.notStrictEqual(serial.tout, null, 'a retry is pending');
	FakeSerialPort.failOpen = false;
	var ready = up(serial);
	serial.retarget('/dev/ttyOTHER', 115200, { reconnectMs: 75 });
	assert.strictEqual(serial.tout, null);
	await ready;
	assert.strictEqual(serial.serialReconnectTime, 75);
	await new Promise((done) => serial.close(done));
	ready = up(serial);
	serial.retarget('/dev/ttyFAKE', 115200);
	await ready;
	assert.strictEqual(serial.available, true);
	assert.strictEqual(serial.serialReconnectTime, 75);
	serial.close();
});

test('setupSerial() on a port that is open reads as down until the replacement opens', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	ready = up(serial);
	serial.setupSerial();
	assert.strictEqual(serial.available, false);
	assert.strictEqual(serial.write([1]), false, 'a write in the gap is refused');
	await ready;
	assert.strictEqual(serial.available, true);
	serial.close();
});

test('a close this transport did not ask for is a drop, even with no error', async (t) => {
	quiet(t);
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	track(serial, events);
	serial.on('transport_error', () => events.push('transport_error'));
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	const port = FakeSerialPort.last();
	ready = up(serial);
	// Something outside the transport closes the port: 'close' arrives with no error.
	port.close();
	await tick();
	assert.strictEqual(serial.available, false);
	await ready;
	assert.notStrictEqual(FakeSerialPort.last(), port);
	assert.strictEqual(serial.available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
	serial.close();
});

// The library logs nothing itself: what it has to say goes out as events, for the consumer to log.
test('a retry or a drop with no usable path reports transport_error and goes idle', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const idle = new NcdSerial(undefined, 115200);
	const codes = [];
	idle.on('transport_error', (err) => codes.push(err.code));
	idle.reconnect();
	t.mock.timers.tick(5000);
	assert.deepStrictEqual(codes, ['ERR_NCD_NO_ADDRESS']);
	t.mock.timers.tick(60000);
	assert.deepStrictEqual(codes, ['ERR_NCD_NO_ADDRESS'], 'once, not on a loop');
	assert.strictEqual(idle.status, 'stopped');
	t.mock.timers.reset();

	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	track(serial, events);
	serial.on('transport_error', (err) => events.push(err.code || err.message));
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	serial.port = undefined;
	FakeSerialPort.last().simulateDrop();
	await tick();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'Port disconnected', 'disconnected:dropped', 'stopped:no_address', 'ERR_NCD_NO_ADDRESS']);
	assert.strictEqual(serial.status, 'stopped');
});

test('the serial transport writes nothing to console.log', async (t) => {
	const lines = [];
	const log = console.log;
	console.log = (...args) => lines.push(args);
	t.after(() => { console.log = log; });
	FakeSerialPort.failOpen = 'Error Resource temporarily unavailable Cannot lock port';
	const serial = new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 10 });
	serial.on('transport_error', () => {});
	serial.setupSerial();
	await tick();
	FakeSerialPort.failOpen = false;
	const ready = up(serial);
	serial.retarget('/dev/ttyFAKE', 115200);
	await ready;
	FakeSerialPort.last().simulateDrop();
	await tick();
	FakeSerialPort.last().emit('error', new Error('port error'));
	serial.close();
	await tick();
	assert.deepStrictEqual(lines, []);
});

// comms_status: the state of the link, emitted on every change.
test('a new transport reads init, and its status follows the link from there', async (t) => {
	quiet(t);
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = track(serial, []);
	assert.strictEqual(serial.status, 'init');
	const ready = up(serial);
	serial.setupSerial();
	assert.strictEqual(serial.status, 'disconnected');
	await ready;
	assert.strictEqual(serial.status, 'connected');
	await new Promise((done) => serial.close(done));
	assert.strictEqual(serial.status, 'stopped');
	const again = up(serial);
	serial.setupSerial();
	await again;
	serial.close();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:closed',
		'disconnected:starting', 'connected:opened', 'stopped:closed']);
	assert.throws(() => { serial.status = 'init'; }, TypeError);
});

test('retries that keep failing are one change to disconnected, not one per attempt', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = track(serial, []);
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n));
	var errors = 0;
	serial.on('transport_error', () => errors++);
	serial.setupSerial();
	await tick();
	t.mock.timers.tick(5000);
	await tick();
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(errors, 3);
	assert.deepStrictEqual(events, ['disconnected:starting']);
	assert.deepStrictEqual(notices, [
		{ notice: 'retry_scheduled', delayMs: 5000 },
		{ notice: 'retry_scheduled', delayMs: 5000 },
		{ notice: 'retry_scheduled', delayMs: 5000 }
	]);
	serial.close();
	assert.deepStrictEqual(events, ['disconnected:starting', 'stopped:closed']);
});

test('reconnect() and close() on a transport that was never started', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = track(serial, []);
	serial.reconnect();
	assert.deepStrictEqual(events, ['disconnected:starting']);
	serial.close();
	assert.deepStrictEqual(events, ['disconnected:starting', 'stopped:closed']);
	const fresh = new NcdSerial('/dev/ttyFAKE', 115200);
	const seen = track(fresh, []);
	fresh.close();
	assert.deepStrictEqual(seen, ['stopped:closed']);
});

test('ready and closed_comms are gone, and an error from a discarded port is only a notice', async (t) => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const old = [];
	serial.on('ready', () => old.push('ready'));
	serial.on('closed_comms', () => old.push('closed_comms'));
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n));
	var errors = 0;
	serial.on('transport_error', () => errors++);
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	const first = FakeSerialPort.last();
	first.simulateDrop();
	await up(serial);
	first.emit('error', new Error('late error from the old port'));
	assert.strictEqual(errors, 1, 'only the drop itself');
	assert.strictEqual(notices.length, 1);
	assert.strictEqual(notices[0].notice, 'stale_error');
	assert.match(notices[0].error.message, /late error/);
	serial.close();
	assert.deepStrictEqual(old, []);
});
