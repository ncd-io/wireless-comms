'use strict';
const FakeSerialPort = require('./helpers/fake-serialport');
const test = require('node:test');
const assert = require('node:assert');
const NcdSerial = require('../lib/transport/NcdSerial.js');
const { settled, next, nextStatus, nextError, nextUncaught, up, dropped, track, errorsOf, tick, wait, quiet } = require('./helpers/util');

test.beforeEach(() => FakeSerialPort.reset());

// A port that replaces another is opened 50 ms after the old one is down. With real timers a
// test waits a little longer than that; with mocked timers it ticks PAUSE.
const PAUSE = 50, SETTLE = 70;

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
	settled(serial);
	return { serial, events, port: FakeSerialPort.last() };
}

test('an unexpected drop is announced and the port is reopened after the pause, not after reconnectMs', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	port.simulateDrop();
	assert.strictEqual(serial._available, false);
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'a new port object, with no delay');
	await tick();
	assert.strictEqual(FakeSerialPort.last().opening || FakeSerialPort.last().isOpen, false, 'not opened before the pause');
	assert.strictEqual(serial.tout, null, 'and no retry timer');
	await wait(SETTLE);
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
});

// A port that opened and dropped straight away used to be reopened at once, every time: with a
// device that keeps doing that, thousands of times a second, reconnectMs never applied.
test('a port that drops sooner than reconnectMs after opening is reopened after reconnectMs, not at once', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = track(serial, []);
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice + ':' + n.delayMs));
	serial.setupSerial();
	await tick();
	assert.strictEqual(serial.available, true);
	FakeSerialPort.last().simulateDrop();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1, 'no new port yet');
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR']);
	assert.deepStrictEqual(notices, ['retry_scheduled:5000'], 'after the status emit for the drop');
	t.mock.timers.tick(4999);
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	t.mock.timers.tick(1);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	await tick();
	assert.strictEqual(events[3], 'connected:opened');
	// The same again: every short-lived link waits, not only the first.
	FakeSerialPort.last().simulateDrop();
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	t.mock.timers.tick(5000);
	assert.strictEqual(FakeSerialPort.instances.length, 3);
	serial.close();
});

test('a port that has been up for reconnectMs is reopened at once when it drops, by the real clock', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 30 });
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	await wait(45);
	FakeSerialPort.last().simulateDrop();
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'a new port object, with no delay');
	assert.deepStrictEqual(notices, [], 'no retry was scheduled');
	serial.close();
});

test('a drop whose device is gone retries every 5 seconds until it is back', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	FakeSerialPort.failOpen = true;
	port.simulateDrop();
	t.mock.timers.tick(PAUSE);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 3);
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'fail:ERR_NCD_OPEN_FAILED', 'fail:ERR_NCD_OPEN_FAILED', 'connected:opened']);
	assert.strictEqual(serial.tout, null);
});

// reconnect() used to wait reconnectMs before reopening. It now closes the port, waits for it to be
// down and then the short pause, and reopens.
test('reconnect() on an open port closes it and reopens it after the pause, not after reconnectMs', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	serial.reconnect();
	assert.strictEqual(serial._available, false);
	await tick();
	assert.strictEqual(port.isOpen, false, 'the port was closed');
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'the new port object exists');
	t.mock.timers.tick(PAUSE - 1);
	await tick();
	assert.strictEqual(serial._available, false, 'not opened before the pause is over');
	t.mock.timers.tick(1);
	await tick();
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:reconnect', 'connected:opened']);
	assert.deepStrictEqual(notices, [], 'no retry was scheduled');
	assert.strictEqual(serial.tout, null);
});

test('reconnect() on an open port whose reopen fails is followed by the usual retries', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events } = await opened();
	FakeSerialPort.failOpen = true;
	serial.reconnect();
	await tick();
	t.mock.timers.tick(PAUSE);
	await tick();
	assert.deepStrictEqual(events.slice(2), ['disconnected:reconnect', 'fail:ERR_NCD_OPEN_FAILED']);
	assert.notStrictEqual(serial.tout, null, 'a retry is pending');
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(serial.available, true);
	serial.close();
});

test('reconnect() on an open port with the path cleared does not throw: the transport stops', async () => {
	const { serial, events, port } = await opened();
	serial.port = undefined;
	assert.doesNotThrow(() => serial.reconnect());
	await wait(SETTLE);
	assert.strictEqual(port.isOpen, false);
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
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
	serial.on('comms_status', (s) => { if(s.state == 'connected') readies++; });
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
	t.mock.timers.tick(PAUSE);
	await tick();
	assert.strictEqual(serial._available, true);
});

test('a port object that has been replaced is ignored', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	serial.setupSerial();
	await wait(SETTLE);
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
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'stopped:closed']);
});

test('setupSerial() from inside a status listener opens one port, not two', async (t) => {
	quiet(t);
	const { serial, events, port } = await opened();
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') serial.setupSerial(); });
	port.simulateDrop();
	await wait(SETTLE);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	assert.strictEqual(serial._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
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
	serial.setupSerial();
	// reconnect() no longer schedules over an open in flight, so the timer is set directly: the
	// check in it is a second line of defence.
	serial._schedule();
	serial.port = undefined;
	t.mock.timers.tick(5000);
	assert.strictEqual(serial.status.state, 'stopped');
	await tick();
	await tick();
	assert.strictEqual(serial.status.state, 'stopped', 'the open that was in flight does not bring it up');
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
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
});

// RC-040: a failed open is reported with its error on every attempt, and never as a drop.
test('a port that will not open reports the failure per attempt and never reads as dropped', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const errors = [];
	var drops = 0;
	errorsOf(serial, errors);
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') drops++; });
	serial.setupSerial();
	await tick();
	assert.strictEqual(errors.length, 1);
	assert.deepStrictEqual(errors[0], { code: 'ERR_NCD_OPEN_FAILED', message: 'Error: No such file or directory, cannot open /dev/ttyFAKE' });
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(errors.length, 2);
	assert.strictEqual(drops, 0);
	serial.close();
});

test('a port held by another process is reported with the code ERR_NCD_PORT_BUSY', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = 'Error Resource temporarily unavailable Cannot lock port';
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const errors = [];
	errorsOf(serial, errors);
	serial.setupSerial();
	await tick();
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0].code, 'ERR_NCD_PORT_BUSY');
	assert.match(errors[0].message, /Cannot lock port/);
	serial.close();
});

test('any other failed open has the code ERR_NCD_OPEN_FAILED', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const errors = [];
	errorsOf(serial, errors);
	serial.setupSerial();
	await tick();
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0].code, 'ERR_NCD_OPEN_FAILED');
	serial.close();
});

test('a drop is one emit that carries its cause, and available agrees with the state inside it', async (t) => {
	quiet(t);
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	serial.on('comms_status', (s) => events.push([s.state, s.reason, s.error, serial.available, serial.status.state]));
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	FakeSerialPort.last().simulateDrop();
	assert.deepStrictEqual(events, [
		['disconnected', 'starting', null, false, 'disconnected'],
		['connected', 'opened', null, true, 'connected'],
		['disconnected', 'dropped', { code: 'ERR_NCD_LINK_ERROR', message: 'Port disconnected' }, false, 'disconnected']
	]);
	serial.close();
});

test('no failure is reported from a port that close() caught while opening', async (t) => {
	quiet(t);
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	var failures = 0;
	serial.on('comms_status', (s) => { if(s.error) failures++; });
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
	const uncaught = nextUncaught();
	assert.doesNotThrow(() => FakeSerialPort.last().simulateData([1, 2, 3]), 'nothing is thrown into the port');
	assert.deepStrictEqual(seen, [1, 2, 3]);
	assert.match((await uncaught).message, /listener failed/);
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
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	settled(serial);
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
test('a retry or a drop with no usable path reports ERR_NCD_NO_ADDRESS and goes idle', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const idle = new NcdSerial(undefined, 115200);
	const codes = [];
	idle.on('comms_status', (s) => { if(s.error) codes.push(s.error.code); });
	idle.reconnect();
	t.mock.timers.tick(5000);
	assert.deepStrictEqual(codes, ['ERR_NCD_NO_ADDRESS']);
	t.mock.timers.tick(60000);
	assert.deepStrictEqual(codes, ['ERR_NCD_NO_ADDRESS'], 'once, not on a loop');
	assert.strictEqual(idle.status.state, 'stopped');
	t.mock.timers.reset();

	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = [];
	track(serial, events);
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	settled(serial);
	serial.port = undefined;
	FakeSerialPort.last().simulateDrop();
	await tick();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
	assert.deepStrictEqual(serial.status.error, { code: 'ERR_NCD_NO_ADDRESS', message: 'NcdSerial: no usable port. path must be a non-empty string and baudRate a number above 0 (path: undefined, baudRate: 115200)' });
	assert.strictEqual(serial.status.state, 'stopped');
});

test('the serial transport writes nothing to console.log', async (t) => {
	const lines = [];
	const log = console.log;
	console.log = (...args) => lines.push(args);
	t.after(() => { console.log = log; });
	FakeSerialPort.failOpen = 'Error Resource temporarily unavailable Cannot lock port';
	const serial = new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 10 });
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
	assert.strictEqual(serial.status.state, 'init');
	const ready = up(serial);
	serial.setupSerial();
	assert.strictEqual(serial.status.state, 'disconnected');
	await ready;
	assert.strictEqual(serial.status.state, 'connected');
	await new Promise((done) => serial.close(done));
	assert.strictEqual(serial.status.state, 'stopped');
	const again = up(serial);
	serial.setupSerial();
	await again;
	serial.close();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:closed',
		'disconnected:starting', 'connected:opened', 'stopped:closed']);
	assert.throws(() => { serial.status = 'init'; }, TypeError);
});

test('retries that keep failing are one change to disconnected, then one failure per attempt', async (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = track(serial, []);
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n));
	var errors = 0;
	serial.on('comms_status', (s) => { if(s.error) errors++; });
	serial.setupSerial();
	await tick();
	t.mock.timers.tick(5000);
	await tick();
	t.mock.timers.tick(5000);
	await tick();
	assert.strictEqual(errors, 3);
	assert.deepStrictEqual(events, ['disconnected:starting', 'fail:ERR_NCD_OPEN_FAILED', 'fail:ERR_NCD_OPEN_FAILED', 'fail:ERR_NCD_OPEN_FAILED']);
	assert.deepStrictEqual(notices, [
		{ notice: 'retry_scheduled', delayMs: 5000 },
		{ notice: 'retry_scheduled', delayMs: 5000 },
		{ notice: 'retry_scheduled', delayMs: 5000 }
	]);
	serial.close();
	assert.deepStrictEqual(events, ['disconnected:starting', 'fail:ERR_NCD_OPEN_FAILED', 'fail:ERR_NCD_OPEN_FAILED', 'fail:ERR_NCD_OPEN_FAILED', 'stopped:closed']);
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

test('ready, closed_comms and transport_error are gone, and an error from a discarded port is only a notice', async (t) => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const old = [];
	serial.on('ready', () => old.push('ready'));
	serial.on('closed_comms', () => old.push('closed_comms'));
	serial.on('transport_error', () => old.push('transport_error'));
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n));
	var errors = 0;
	serial.on('comms_status', (s) => { if(s.error) errors++; });
	var ready = up(serial);
	serial.setupSerial();
	await ready;
	settled(serial);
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

// One status event: every emit is a full description of the link.
test('comms_status carries the state, reason, stateSince, error and target, as the status getter does', async () => {
	const before = Date.now();
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const made = serial.status;
	assert.deepStrictEqual(made, { state: 'init', reason: null, stateSince: made.stateSince, error: null, target: { path: '/dev/ttyFAKE', baudRate: 115200 } });
	assert.ok(made.stateSince >= before && made.stateSince <= Date.now(), 'init is timed from construction');
	const seen = [];
	serial.on('comms_status', (s) => seen.push(s));
	const ready = up(serial);
	serial.setupSerial();
	await ready;
	assert.deepStrictEqual(Object.keys(seen[1]), ['state', 'reason', 'stateSince', 'error', 'target']);
	assert.deepStrictEqual(seen[1], { state: 'connected', reason: 'opened', stateSince: seen[1].stateSince, error: null, target: { path: '/dev/ttyFAKE', baudRate: 115200 } });
	const now = serial.status;
	assert.deepStrictEqual(now, { state: 'connected', reason: 'opened', stateSince: seen[1].stateSince, error: null, target: { path: '/dev/ttyFAKE', baudRate: 115200 } });
	now.state = 'edited';
	now.target.path = 'edited';
	seen[1].target.baudRate = 0;
	assert.strictEqual(serial.status.state, 'connected');
	assert.deepStrictEqual(serial.status.target, { path: '/dev/ttyFAKE', baudRate: 115200 });
	serial.close();
});

test('a failed open repeats the reason and stateSince, and the getter holds the last error', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const seen = [];
	serial.on('comms_status', (s) => seen.push(s));
	serial.setupSerial();
	await tick();
	FakeSerialPort.failOpen = 'Error Resource temporarily unavailable Cannot lock port';
	t.mock.timers.tick(5000);
	await tick();
	assert.deepStrictEqual(seen.map((s) => [s.state, s.reason, s.error && s.error.code, s.stateSince === seen[0].stateSince]), [
		['disconnected', 'starting', null, true],
		['disconnected', 'starting', 'ERR_NCD_OPEN_FAILED', true],
		['disconnected', 'starting', 'ERR_NCD_PORT_BUSY', true]
	]);
	assert.deepStrictEqual(serial.status.error, { code: 'ERR_NCD_PORT_BUSY', message: 'Error Resource temporarily unavailable Cannot lock port' });
	serial.close();
	assert.strictEqual(serial.status.error, null, 'a change with no error clears it');
});

test('reconnect() and setupSerial() on a link that is already down report nothing and keep the reason', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	FakeSerialPort.failOpen = true;
	port.simulateDrop();
	await tick();
	const count = events.length;
	const since = serial.status.stateSince;
	serial.reconnect();
	serial.setupSerial();
	serial.reconnect();
	assert.strictEqual(events.length, count, 'nothing was emitted');
	assert.strictEqual(serial.status.reason, 'dropped');
	assert.strictEqual(serial.status.stateSince, since);
	serial.close();
});

test('retarget() while disconnected is reported: the reason and target change, stateSince does not', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, port } = await opened();
	FakeSerialPort.failOpen = true;
	port.simulateDrop();
	t.mock.timers.tick(PAUSE);
	await tick();
	const since = serial.status.stateSince;
	assert.strictEqual(serial.status.error.code, 'ERR_NCD_OPEN_FAILED');
	const seen = [];
	serial.on('comms_status', (s) => seen.push(s));
	serial.retarget('/dev/ttyOTHER', 9600);
	assert.deepStrictEqual(seen, [{ state: 'disconnected', reason: 'retarget', stateSince: since, error: null, target: { path: '/dev/ttyOTHER', baudRate: 9600 } }]);
	assert.strictEqual(serial.status.error, null, 'the failure against the old port is cleared');
	t.mock.timers.tick(PAUSE);
	await tick();
	assert.deepStrictEqual([seen[1].state, seen[1].reason, seen[1].error.code, seen[1].target.path], ['disconnected', 'retarget', 'ERR_NCD_OPEN_FAILED', '/dev/ttyOTHER']);
	serial.close();
});

test('retarget() gives the reason retarget from init and after close() too', async () => {
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const events = track(serial, []);
	var ready = up(serial);
	serial.retarget('/dev/ttyOTHER', 9600);
	await ready;
	await new Promise((done) => serial.close(done));
	ready = up(serial);
	serial.retarget('/dev/ttyFAKE', 115200);
	await ready;
	assert.deepStrictEqual(events, ['disconnected:retarget', 'connected:opened', 'stopped:closed', 'disconnected:retarget', 'connected:opened']);
	serial.close();
});

test('close() on a transport stopped for no path reports closed once, and keeps stateSince', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial(undefined, 115200);
	const seen = [];
	serial.on('comms_status', (s) => seen.push(s));
	serial.reconnect();
	t.mock.timers.tick(5000);
	assert.deepStrictEqual(seen.map((s) => s.state + ':' + s.reason), ['disconnected:starting', 'stopped:no_address']);
	serial.close();
	serial.close();
	assert.strictEqual(seen.length, 3, 'the second close() reports nothing');
	assert.deepStrictEqual(seen[2], { state: 'stopped', reason: 'closed', stateSince: seen[1].stateSince, error: null, target: { path: undefined, baudRate: 115200 } });
	serial.reconnect();
	assert.strictEqual(seen.length, 3, 'and reconnect() does nothing after close()');
});

// serialport fails the stream and closes the port when a write fails. The first event from the
// port is the drop, whichever it is; the rest come from a port already discarded.
test('a write failure is one drop with the write error, whatever follows from the old port', async () => {
	const { serial, events, port } = await opened();
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	const inside = [];
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') inside.push([serial.available, s.error]); });
	port.simulateWriteFailure('native');
	assert.deepStrictEqual(inside, [[false, { code: 'ERR_NCD_LINK_ERROR', message: 'EIO: i/o error, write' }]]);
	// The old port is still closing: opening now would find the device held.
	assert.strictEqual(FakeSerialPort.instances.length, 1, 'no reopen until the old port is down');
	assert.strictEqual(serial.tout, null, 'and no retry timer: it reopens as soon as it can');
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'reopened when the old port finished closing');
	await wait(SETTLE);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
	assert.deepStrictEqual(notices, [], 'the closes of the old port are ignored');
	assert.strictEqual(FakeSerialPort.instances.length, 2, 'one reopen');
	serial.close();
});

test('a write failure whose disconnect close comes first is one drop too', async () => {
	const { serial, events, port } = await opened();
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	port.simulateWriteFailure('mock');
	await wait(SETTLE);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
	assert.deepStrictEqual(notices, ['stale_error'], 'the write error arrives from a port already discarded');
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	serial.close();
});

test('available and _available agree with the state inside every listener, and neither can be written', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const checks = [];
	const check = (label) => checks.push([label, serial.available, serial._available, serial.status.state == 'connected']);
	serial.on('comms_status', (s) => check(s.state + ':' + s.reason + (s.error ? '!' + s.error.code : '')));
	serial.on('transport_comms_notice', (n) => check(n.notice));
	serial.setupSerial();
	await tick();
	settled(serial);
	FakeSerialPort.failOpen = true;
	FakeSerialPort.last().simulateDrop();
	t.mock.timers.tick(PAUSE);
	await tick();
	FakeSerialPort.failOpen = false;
	t.mock.timers.tick(5000);
	await tick();
	serial.reconnect();
	serial.close();
	const labels = checks.map((c) => c[0]);
	for(const want of ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'disconnected:dropped!ERR_NCD_OPEN_FAILED', 'retry_scheduled', 'disconnected:reconnect', 'stopped:closed']){
		assert.ok(labels.includes(want), want + ' was seen');
	}
	for(const c of checks) assert.ok(c[1] === c[3] && c[2] === c[3], c[0] + ': available agrees with the state');
	assert.throws(() => { serial._available = true; }, TypeError);
	assert.strictEqual(serial.available, false);
});

test('reconnect() reports the change, and before the retry_scheduled notice when there is one', async () => {
	const { serial } = await opened();
	const order = [];
	serial.on('comms_status', (s) => order.push(s.state + ':' + s.reason));
	serial.on('transport_comms_notice', (n) => order.push(n.notice + ' seen as ' + serial.status.state));
	serial.reconnect();
	assert.deepStrictEqual(order, ['disconnected:reconnect'], 'a live link is replaced: nothing is scheduled');
	serial.close();
	// A transport that was never started is started by a retry.
	const fresh = new NcdSerial('/dev/ttyFAKE', 115200);
	const second = [];
	fresh.on('comms_status', (s) => second.push(s.state + ':' + s.reason));
	fresh.on('transport_comms_notice', (n) => second.push(n.notice + ' seen as ' + fresh.status.state));
	fresh.reconnect();
	assert.deepStrictEqual(second, ['disconnected:starting', 'retry_scheduled seen as disconnected']);
	fresh.close();
});

// A listener that throws must stop neither the other listeners nor the recovery.
test('a status listener that throws on a drop does not stop the next listener or the reopen', async () => {
	const { serial, port } = await opened();
	const second = [];
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') throw new Error('status listener failed'); });
	serial.on('comms_status', (s) => second.push(s.state + ':' + s.reason));
	const uncaught = nextUncaught();
	const back = up(serial);
	port.simulateDrop();
	assert.match((await uncaught).message, /status listener failed/);
	await back;
	assert.deepStrictEqual(second, ['disconnected:dropped', 'connected:opened']);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	serial.close();
});

test('a listener that throws on a failed open does not stop the retries', async () => {
	FakeSerialPort.failOpen = true;
	const serial = new NcdSerial('/dev/ttyFAKE', 115200, { reconnectMs: 10 });
	serial.on('comms_status', (s) => { if(s.error) throw new Error('failure listener failed'); });
	var uncaught = nextUncaught();
	serial.setupSerial();
	assert.match((await uncaught).message, /failure listener failed/);
	assert.notStrictEqual(serial.tout, null, 'a retry is pending');
	FakeSerialPort.failOpen = false;
	await up(serial);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	serial.close();
});

test('a listener that throws inside close() or reconnect() does not reach the caller', async () => {
	const { serial } = await opened();
	serial.on('comms_status', () => { throw new Error('listener failed in a call'); });
	var uncaught = nextUncaught();
	assert.doesNotThrow(() => serial.reconnect());
	assert.match((await uncaught).message, /listener failed in a call/);
	uncaught = nextUncaught();
	await wait(SETTLE);
	assert.strictEqual(serial.available, true, 'the port was still reopened');
	await uncaught;
	uncaught = nextUncaught();
	assert.doesNotThrow(() => serial.close());
	await uncaught;
	assert.strictEqual(serial.status.state, 'stopped');
});

test('every data listener gets every byte, whatever the one before it does', async () => {
	const { serial, port } = await opened();
	const first = [], second = [];
	serial.on('data', (b) => { first.push(b); if(b != 2) throw new Error('data listener failed on ' + b); });
	serial.on('data', (b) => second.push(b));
	const uncaught = nextUncaught();
	port.simulateData([1, 2, 3]);
	assert.deepStrictEqual(first, [1, 2, 3]);
	assert.deepStrictEqual(second, [1, 2, 3]);
	assert.match((await uncaught).message, /failed on 1/, 'the first error of the chunk, once, on the next tick');
	serial.close();
});

test('a port that never finishes closing holds the reopen for reconnectMs, not for good', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	port.closing = true; // serialport began closing it, and the close never completes
	port.isOpen = false;
	port.emit('error', new Error('EIO: i/o error, write'));
	port.emit('close');
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	t.mock.timers.tick(4999);
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	t.mock.timers.tick(1);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	t.mock.timers.tick(PAUSE);
	await tick();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'connected:opened']);
	serial.close();
});

test('while a dropped port is still closing, close(cb) waits for it and nothing is reopened', async () => {
	const { serial, events, port } = await opened();
	port.simulateWriteFailure('native');
	var called = false;
	serial.close(() => { called = true; });
	assert.strictEqual(called, false, 'not before the old port is down');
	await tick();
	assert.strictEqual(called, true);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, 1);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'stopped:closed']);
});

test('setupSerial() while a dropped port is still closing takes over: one new port, not two', async () => {
	const { serial, port } = await opened();
	port.simulateWriteFailure('native');
	serial.setupSerial();
	await wait(SETTLE);
	assert.strictEqual(FakeSerialPort.instances.length, 2);
	assert.strictEqual(serial.available, true);
	serial.close();
});

// Findings of the third fresh-context review (2026-12-01).
test('a listener that calls close() inside a drop does not reverse the order for the listeners after it', async () => {
	const { serial, port } = await opened();
	const second = [];
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') serial.close(); });
	serial.on('comms_status', (s) => second.push(s.state + ':' + s.reason + ' while ' + serial.status.state));
	port.simulateDrop();
	await tick();
	assert.deepStrictEqual(second, ['disconnected:dropped while stopped', 'stopped:closed while stopped']);
});

test('stopping for no address is reported once, even with a retry pending', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { serial, events, port } = await opened();
	serial.on('comms_status', (s) => { if(s.reason == 'dropped') serial.reconnect(); });
	serial.port = '';
	port.simulateDrop();
	await tick();
	assert.strictEqual(serial.tout, null, 'the retry the listener asked for was cancelled by stopping');
	t.mock.timers.tick(20000);
	await tick();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped!ERR_NCD_LINK_ERROR', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
});

test('reconnect() while the port is opening schedules nothing, and setupSerial() cancels a pending retry', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const serial = new NcdSerial('/dev/ttyFAKE', 115200);
	const notices = [];
	serial.on('transport_comms_notice', (n) => notices.push(n.notice));
	serial.setupSerial();
	serial.reconnect();
	assert.strictEqual(serial.tout, null);
	assert.deepStrictEqual(notices, []);
	await tick();
	assert.strictEqual(serial.available, true);
	assert.strictEqual(FakeSerialPort.instances.length, 1);

	FakeSerialPort.failOpen = true;
	FakeSerialPort.last().simulateDrop();
	await tick();
	assert.notStrictEqual(serial.tout, null, 'a retry is pending after the failed reopen');
	FakeSerialPort.failOpen = false;
	serial.setupSerial();
	assert.strictEqual(serial.tout, null);
	await tick();
	const count = FakeSerialPort.instances.length;
	t.mock.timers.tick(20000);
	await tick();
	assert.strictEqual(FakeSerialPort.instances.length, count, 'the old retry did not open another port');
	assert.strictEqual(serial.available, true);
	serial.close();
});
