'use strict';
const test = require('node:test');
const assert = require('node:assert');
const NcdTCP = require('../lib/transport/NcdTCP.js');
const { next, nextStatus, nextError, nextUncaught, up, dropped, track, errorsOf, wait, server, quiet } = require('./helpers/util');

test('reconnect() waits 5 seconds before re-dialling', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 });
	var dials = 0;
	tcp.setupClient = () => { dials++; };

	assert.strictEqual(tcp.tcpReconnectTime, 5000);
	tcp.reconnect();
	t.mock.timers.tick(4999);
	assert.strictEqual(dials, 0, 'no dial before the delay has passed');
	t.mock.timers.tick(1);
	assert.strictEqual(dials, 1, 'one dial once it has');
});

// RC-004: a cleared timer left in `tout` makes every later reconnect() a silent no-op.
test('close() leaves no retry handle behind', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 });
	tcp.setupClient = () => {};
	tcp.reconnect();
	assert.notStrictEqual(tcp.tout, null, 'a re-dial is pending');
	tcp.close();
	assert.strictEqual(tcp.tout, null);
});

test('a connect that beats a pending re-dial leaves no retry handle behind', async (t) => {
	quiet(t);
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0 });
	t.after(() => tcp.close());

	tcp.reconnect();
	assert.notStrictEqual(tcp.tout, null, 'a re-dial is pending');
	const ready = up(tcp);
	tcp.setupClient();
	await ready;
	assert.strictEqual(tcp.tout, null);
});

// RC-002 and the write-on-closed-link ruling: nothing is queued and no reconnect is triggered.
test('write() on a closed socket fails at once, queues nothing and dials nothing', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0 });
	t.after(() => tcp.close());
	const listeners = tcp._emitter.listenerCount('comms_status');

	var error;
	const returned = tcp.write([1, 2, 3], (err) => { error = err; });
	assert.strictEqual(returned, false);
	assert.strictEqual(error, undefined, 'the callback is not called synchronously');
	await wait(5);
	assert.ok(error instanceof Error);
	assert.strictEqual(error.code, 'ERR_NCD_NOT_CONNECTED');
	assert.strictEqual(tcp._emitter.listenerCount('comms_status'), listeners, 'no listener left behind');
	assert.strictEqual(tcp.tout, null, 'no re-dial was scheduled');
	assert.strictEqual(tcp.client, undefined, 'no socket was created');
	assert.strictEqual(tcp.write([4, 5, 6]), false, 'no callback is fine');

	const connection = srv.connection();
	const ready = up(tcp);
	tcp.setupClient();
	const [socket] = await connection;
	await ready;
	const received = [];
	socket.on('data', (d) => received.push(...d));
	await wait(30);
	assert.deepStrictEqual(received, [], 'nothing was held back and sent on ready');
});

test('write() on a connected socket delivers the bytes', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0 });
	t.after(() => tcp.close());
	const connection = srv.connection();
	const ready = up(tcp);
	tcp.setupClient();
	const [socket] = await connection;
	await ready;
	const data = next(socket, 'data');
	assert.strictEqual(tcp.write([0x7e, 0x00, 0x04]), true);
	const [chunk] = await data;
	assert.deepStrictEqual([...chunk], [0x7e, 0x00, 0x04]);
});

// Opens a transport against a loopback server with a short reconnect delay. Returns the pieces.
async function connected(t, delay = 30){
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0 });
	tcp.tcpReconnectTime = delay;
	t.after(() => tcp.close());
	const events = [];
	track(tcp, events);
	const connection = srv.connection();
	const ready = up(tcp);
	tcp.setupClient();
	const [socket] = await connection;
	await ready;
	return { srv, tcp, socket, events };
}

// RC-003: a close that carries no error was ignored, leaving _available true on a dead socket.
test('a clean close by the far end is a drop, then a re-dial', async (t) => {
	quiet(t);
	const { srv, tcp, socket, events } = await connected(t);
	const closed = dropped(tcp);
	const again = srv.connection();
	socket.end();
	await closed;
	assert.strictEqual(tcp._available, false);
	await again;
	await up(tcp);
	assert.strictEqual(tcp._available, true);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
	assert.strictEqual(srv.sockets.length, 2);
});

test('a close that carries an error is still a drop', async (t) => {
	quiet(t);
	const { srv, tcp, socket } = await connected(t);
	const closed = dropped(tcp);
	const again = srv.connection();
	socket.resetAndDestroy();
	await closed;
	await again;
	await up(tcp);
	assert.strictEqual(tcp._available, true);
});

test('the close of a socket that setupClient() replaced is not a drop', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	const again = srv.connection();
	const ready = up(tcp);
	tcp.setupClient();
	await again;
	await ready;
	await wait(150); // five reconnect delays: a re-dial loop would show as more connections
	assert.strictEqual(srv.sockets.length, 2, 'one connection per setupClient() call');
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:replaced', 'connected:opened']);
	assert.strictEqual(tcp._available, true);
});

test('close() is deliberate: stopped, not a drop, and no re-dial', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	tcp.close();
	await wait(150);
	assert.strictEqual(tcp._available, false);
	assert.strictEqual(srv.sockets.length, 1);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:closed']);
});

// What Atrium does to point the link at another modem (radiolink.js apply, linkwatch.js redial).
test('destroying the socket from outside and calling reconnect() ends in one new connection', async (t) => {
	quiet(t);
	const { srv, tcp } = await connected(t);
	const again = srv.connection();
	// What Atrium did before retarget(): destroy the socket itself, then ask for a reconnect.
	// The socket's own 'close' arrives later and must not start a second dial.
	tcp.client.destroy();
	tcp.reconnect();
	await again;
	await up(tcp);
	await wait(150);
	assert.strictEqual(srv.sockets.length, 2);
	assert.strictEqual(tcp._available, true);
});

// The reconnect contract (RC-030 and the rulings in the rebuild plan).
test('reconnect() on an open link closes it and re-dials after the delay', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	const again = srv.connection();
	tcp.reconnect();
	assert.strictEqual(tcp._available, false);
	await again;
	await up(tcp);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:reconnect', 'connected:opened']);
	assert.strictEqual(srv.sockets.length, 2);
});

test('reconnect() while a re-dial is pending does not stack another', async (t) => {
	quiet(t);
	const { srv, tcp } = await connected(t);
	const again = srv.connection();
	tcp.reconnect();
	tcp.reconnect();
	tcp.reconnect();
	await again;
	await up(tcp);
	await wait(150);
	assert.strictEqual(srv.sockets.length, 2);
});

test('close() stops a dial that is still in flight', async (t) => {
	quiet(t);
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0 });
	tcp.tcpReconnectTime = 30;
	var readies = 0;
	tcp.on('comms_status', (s) => { if(s.state == 'connected') readies++; });
	tcp.setupClient();
	tcp.close();
	await wait(150);
	assert.strictEqual(readies, 0, 'the connection was never announced');
	assert.strictEqual(tcp._available, false);
	assert.strictEqual(tcp.tout, null);
});

test('after close(), reconnect() does nothing until setupClient() is called', async (t) => {
	quiet(t);
	const { srv, tcp } = await connected(t);
	tcp.close();
	tcp.reconnect();
	assert.strictEqual(tcp.tout, null, 'no re-dial scheduled');
	await wait(150);
	assert.strictEqual(srv.sockets.length, 1);
	assert.strictEqual(tcp._available, false);

	const again = srv.connection();
	const ready = up(tcp);
	tcp.setupClient();
	await again;
	await ready;
	assert.strictEqual(tcp._available, true);
});

test('close() cancels the retry loop of a link that cannot connect', async (t) => {
	quiet(t);
	const srv = await server();
	const port = srv.port;
	await srv.stop(); // nothing listens on this port now
	const tcp = new NcdTCP('127.0.0.1', port, { inactivityTimeoutSec: 0 });
	tcp.tcpReconnectTime = 20;
	var failures = 0;
	tcp.on('comms_status', (s) => { if(s.error) failures++; });
	tcp.setupClient();
	await wait(100);
	assert.ok(failures >= 2, 'it was retrying');
	tcp.close();
	const seen = failures;
	await wait(100);
	assert.strictEqual(failures, seen, 'and stopped');
	assert.strictEqual(tcp.tout, null);
});

// RC-040: a drop means a link that was up went down. A dial that fails is reported by
// its error on every attempt, and never as a drop.
test('a link that never connects reports the failure per attempt and never reads as dropped', async (t) => {
	quiet(t);
	const srv = await server();
	const port = srv.port;
	await srv.stop();
	const tcp = new NcdTCP('127.0.0.1', port, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	t.after(() => tcp.close());
	const errors = [];
	var drops = 0;
	errorsOf(tcp, errors);
	tcp.on('comms_status', (s) => { if(s.reason == 'dropped') drops++; });
	tcp.setupClient();
	await wait(100);
	assert.ok(errors.length >= 2, 'one per failed dial');
	assert.strictEqual(errors[0].code, 'ECONNREFUSED');
	assert.strictEqual(drops, 0);
});

test('an outage is one change to disconnected, then one failure for each failed re-dial', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t, 20);
	const errors = [];
	errorsOf(tcp, errors);
	await srv.stop(); // drops the link and stops listening
	await wait(120);
	assert.deepStrictEqual(events.slice(0, 5), ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'fail:ECONNREFUSED', 'fail:ECONNREFUSED']);
	assert.ok(events.slice(3).every((e) => e == 'fail:ECONNREFUSED'), 'nothing but refused re-dials after the drop');
	assert.ok(errors.length >= 2, 'the re-dials were refused');
	assert.strictEqual(errors[errors.length - 1].code, 'ECONNREFUSED');
});

test('no failure is reported after close()', async (t) => {
	quiet(t);
	const srv = await server();
	const port = srv.port;
	await srv.stop();
	const tcp = new NcdTCP('127.0.0.1', port, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	var failures = 0;
	tcp.on('comms_status', (s) => { if(s.error) failures++; });
	tcp.setupClient();
	tcp.close(); // before the dial has had time to fail
	await wait(60);
	assert.strictEqual(failures, 0);
});

test('the inactivity timeout closes and re-dials at once', async (t) => {
	quiet(t);
	const srv = await server();
	t.after(() => srv.stop());
	// reconnectMs is far longer than the test: the re-dial must not wait for it.
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0.05, reconnectMs: 5000 });
	t.after(() => tcp.close());
	const events = [];
	track(tcp, events);
	tcp.setupClient();
	await up(tcp);
	const started = Date.now();
	await up(tcp, 500); // 50 ms of silence, then connected again
	assert.ok(Date.now() - started < 400, 'no reconnectMs wait');
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:inactivity', 'connected:opened']);
	assert.ok(srv.sockets.length >= 2);
	assert.strictEqual(tcp.tout, null);
});

test('the inactivity timeout leaves a dial that is still in flight alone', async (t) => {
	quiet(t);
	const net = require('net');
	const dials = [];
	t.mock.method(net.Socket.prototype, 'connect', function(){ dials.push(this); return this; });
	const tcp = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0.02, connectTimeoutMs: 0, reconnectMs: 5000 });
	t.after(() => tcp.close());
	tcp.setupClient();
	await wait(90);
	assert.strictEqual(dials.length, 1);
	assert.strictEqual(dials[0].destroyed, false);
});

// With reconnectMs shorter than the dial timeout, an inactivity timeout that scheduled a re-dial
// discarded every dial before its own timeout could report: no failure was ever emitted.
test('an inactivity timeout shorter than the dial timeout does not hide the dial timeout', async (t) => {
	const net = require('net');
	const dials = [];
	t.mock.method(net.Socket.prototype, 'connect', function(){ dials.push(this); return this; });
	const tcp = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0.02, connectTimeoutMs: 150, reconnectMs: 30 });
	t.after(() => tcp.close());
	const errors = [];
	tcp.on('comms_status', (s) => { if(s.error) errors.push(s.error.code); });
	tcp.setupClient();
	await wait(120);
	assert.strictEqual(dials.length, 1, 'the dial in flight was not replaced');
	assert.strictEqual(tcp.tout, null, 'and no re-dial was scheduled over it');
	await wait(60);
	assert.deepStrictEqual(errors, ['ERR_NCD_CONNECT_TIMEOUT']);
});

test('a retry that finds no address discards a dial still in flight', async (t) => {
	const net = require('net');
	const dials = [];
	t.mock.method(net.Socket.prototype, 'connect', function(){ dials.push(this); return this; });
	const tcp = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0, connectTimeoutMs: 0, reconnectMs: 20 });
	t.after(() => tcp.close());
	tcp.setupClient();
	// reconnect() no longer schedules over a dial in flight, so the timer is set directly: the
	// check in it is a second line of defence.
	tcp._schedule();
	tcp.host = '';
	await wait(50);
	assert.strictEqual(tcp.status.state, 'stopped');
	assert.strictEqual(dials[0].destroyed, true, 'the dial cannot bring a stopped transport up');
});

// RC-031: close(cb) never called its callback.
test('close(cb) calls back once the socket is down', async (t) => {
	quiet(t);
	const { tcp } = await connected(t);
	const client = tcp.client;
	await new Promise((resolve) => tcp.close(resolve));
	assert.strictEqual(client.destroyed, true);
});

test('close(cb) calls back on a transport that was never opened', async () => {
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 });
	await new Promise((resolve) => tcp.close(resolve));
});

test('removeListener() detaches a listener added with on()', () => {
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 });
	var calls = 0;
	const listener = () => calls++;
	tcp.on('data', listener);
	tcp._emitter.emit('data', 1);
	tcp.removeListener('data', listener);
	tcp._emitter.emit('data', 2);
	assert.strictEqual(calls, 1);
});

// The options argument (plan addendum A-1).
test('with no options the defaults apply', () => {
	const tcp = new NcdTCP('127.0.0.1', 1);
	assert.strictEqual(tcp.tcpReconnectTime, 5000);
	assert.strictEqual(tcp.inactive_timeout, 900);
	assert.strictEqual(tcp.keepAlive, true);
	assert.strictEqual(tcp.keepAliveInitialDelay, 0);
});

test('options set the reconnect time, the inactivity timeout and keepalive', () => {
	const tcp = new NcdTCP('127.0.0.1', 1, {
		reconnectMs: 250,
		inactivityTimeoutSec: 30,
		keepAlive: false,
		keepAliveInitialDelayMs: 4000
	});
	assert.strictEqual(tcp.tcpReconnectTime, 250);
	assert.strictEqual(tcp.inactive_timeout, 30);
	assert.strictEqual(tcp.keepAlive, false);
	assert.strictEqual(tcp.keepAliveInitialDelay, 4000);
});

test('an option left out keeps its default', () => {
	const tcp = new NcdTCP('127.0.0.1', 1, { reconnectMs: 250 });
	assert.strictEqual(tcp.tcpReconnectTime, 250);
	assert.strictEqual(tcp.inactive_timeout, 900);
});

test('inactivityTimeoutSec: false turns the inactivity timeout off, as 0 does', () => {
	assert.strictEqual(new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: false }).inactive_timeout, 0);
	assert.strictEqual(new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 }).inactive_timeout, 0);
});

test('reconnectMs is the delay reconnect() waits', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const tcp = new NcdTCP('127.0.0.1', 1, { reconnectMs: 250, inactivityTimeoutSec: 0 });
	var dials = 0;
	tcp.setupClient = () => { dials++; };
	tcp.reconnect();
	t.mock.timers.tick(249);
	assert.strictEqual(dials, 0);
	t.mock.timers.tick(1);
	assert.strictEqual(dials, 1);
});

test('the keepalive options are applied to the socket', async (t) => {
	const net = require('net');
	const calls = [];
	t.mock.method(net.Socket.prototype, 'setKeepAlive', function(...args){ calls.push(args); return this; });
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0, keepAliveInitialDelayMs: 4000 });
	t.after(() => tcp.close());
	const ready = up(tcp);
	tcp.setupClient();
	await ready;
	assert.deepStrictEqual(calls, [[true, 4000]]);
});

// A call written for ncd-red-comm must not run with its timeout silently dropped.
test('the old four-argument call is refused', () => {
	assert.throws(() => new NcdTCP('127.0.0.1', 1, false, 0), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, false, 1200), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, {}, 1200), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, false), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, null), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, [5000]), TypeError);
});

test('an unknown option is refused', () => {
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMS: 250 }), /reconnectMS/);
});

test('an option with a bad value is refused', () => {
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMs: 0 }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMs: -1 }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMs: '5000' }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMs: false }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: -1 }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: NaN }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { keepAlive: 1 }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { keepAliveInitialDelayMs: -5 }), TypeError);
});

test('the crypto argument and setCrypto() are gone', () => {
	const tcp = new NcdTCP('127.0.0.1', 1);
	assert.strictEqual('crypto' in tcp, false);
	assert.strictEqual(tcp.setCrypto, undefined);
});

// RC-035, TCP side: close() from a listener already stopped the re-dial, but left a timer in `tout`.
test('close() from inside a status listener holds and leaves no retry handle', async (t) => {
	quiet(t);
	const { srv, tcp, socket, events } = await connected(t);
	tcp.on('comms_status', (s) => { if(s.reason == 'dropped') tcp.close(); });
	const closed = dropped(tcp);
	socket.end();
	await closed;
	assert.strictEqual(tcp.tout, null, 'no re-dial pending');
	await wait(150);
	assert.strictEqual(srv.sockets.length, 1);
	assert.strictEqual(tcp._available, false);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'stopped:closed']);
});

// RC-037: a delay too large for a timer is clamped by Node to 1 ms.
test('a reconnectMs too large for a timer is refused', () => {
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMs: 1e10 }), TypeError);
	assert.throws(() => new NcdTCP('127.0.0.1', 1, { reconnectMs: 2147483648 }), TypeError);
	assert.strictEqual(new NcdTCP('127.0.0.1', 1, { reconnectMs: 2147483647 }).tcpReconnectTime, 2147483647);
});

// RC-034: an address is checked before every dial. A direct call fails clearly; the transport's
// own retries never throw.
const noAddress = (fn) => assert.throws(fn, (err) => err.code === 'ERR_NCD_NO_ADDRESS');

test('setupClient() refuses a missing or unusable host or port', () => {
	for(const host of [null, undefined, '', '   ', 42]){
		const tcp = new NcdTCP(host, 2101, { inactivityTimeoutSec: 0 });
		noAddress(() => tcp.setupClient());
		assert.strictEqual(tcp.client, undefined, 'no socket for host ' + String(host));
		assert.strictEqual(tcp.tout, null);
	}
	for(const port of [null, undefined, 0, -1, 65536, 70000, 1.5, 'abc', '']){
		const tcp = new NcdTCP('10.0.0.1', port, { inactivityTimeoutSec: 0 });
		noAddress(() => tcp.setupClient());
		assert.strictEqual(tcp.client, undefined, 'no socket for port ' + String(port));
	}
});

test('setupClient() accepts a port given as a numeric string', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', String(srv.port), { inactivityTimeoutSec: 0 });
	t.after(() => tcp.close());
	const ready = up(tcp);
	tcp.setupClient();
	await ready;
	assert.strictEqual(tcp._available, true);
});

test('a refused setupClient() leaves the link that is up alone', async (t) => {
	quiet(t);
	const { tcp } = await connected(t);
	const client = tcp.client;
	tcp.host = null;
	noAddress(() => tcp.setupClient());
	assert.strictEqual(tcp.client, client);
	assert.strictEqual(client.destroyed, false);
	assert.strictEqual(tcp._available, true);
});

test('reconnect() with no address does not throw from the retry timer, and goes idle', (t) => {
	quiet(t);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const tcp = new NcdTCP(null, null, { inactivityTimeoutSec: 0 });
	tcp.reconnect();
	t.mock.timers.tick(5000);
	assert.strictEqual(tcp.client, undefined, 'nothing was dialled');
	assert.strictEqual(tcp.tout, null, 'and no further retry is pending');
	t.mock.timers.tick(60000);
	assert.strictEqual(tcp.client, undefined);

	// Once an address is set, reconnect() dials.
	tcp.host = '127.0.0.1';
	tcp.port = 1;
	var dials = 0;
	tcp.setupClient = () => { dials++; };
	tcp.reconnect();
	t.mock.timers.tick(5000);
	assert.strictEqual(dials, 1);
});

test('an address cleared while the link is up: the next drop does not throw, the transport stops', async (t) => {
	quiet(t);
	const { srv, tcp, socket, events } = await connected(t);
	tcp.port = null;
	const closed = dropped(tcp);
	socket.end();
	await closed;
	await wait(150);
	assert.strictEqual(srv.sockets.length, 1);
	assert.strictEqual(tcp.tout, null);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
});

test('available says whether the link is up, and cannot be assigned', async (t) => {
	const { tcp } = await connected(t);
	assert.strictEqual(tcp.available, true);
	assert.throws(() => { tcp.available = false; }, TypeError);
	await new Promise((done) => tcp.close(done));
	assert.strictEqual(tcp.available, false);
});

test('a listener that throws does not cost the rest of the received chunk', async (t) => {
	const { tcp } = await connected(t);
	const seen = [];
	tcp.on('data', (b) => { seen.push(b); if(b == 1) throw new Error('listener failed'); });
	const uncaught = nextUncaught();
	assert.doesNotThrow(() => tcp.client.emit('data', Buffer.from([1, 2, 3])), 'nothing is thrown into the socket');
	assert.deepStrictEqual(seen, [1, 2, 3]);
	assert.match((await uncaught).message, /listener failed/);
});

test('a dial that gets no answer is given up after connectTimeoutMs and retried', async (t) => {
	quiet(t);
	// A socket whose connect() does nothing stands in for a host that answers nothing.
	const net = require('net');
	const dials = [];
	t.mock.method(net.Socket.prototype, 'connect', function(){ dials.push(this); return this; });
	const tcp = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0, connectTimeoutMs: 40, reconnectMs: 40 });
	t.after(() => tcp.close());
	const errors = [];
	var drops = 0;
	errorsOf(tcp, errors);
	tcp.on('comms_status', (s) => { if(s.reason == 'dropped') drops++; });
	tcp.setupClient();
	await wait(20);
	assert.strictEqual(errors.length, 0, 'not before the timeout');
	await wait(50);
	assert.strictEqual(errors.length, 1);
	assert.strictEqual(errors[0].code, 'ERR_NCD_CONNECT_TIMEOUT');
	assert.match(errors[0].message, /10\.0\.0\.25:2101 within 40 ms/);
	assert.strictEqual(dials[0].destroyed, true);
	await wait(60);
	assert.strictEqual(dials.length, 2, 'a second dial after reconnectMs');
	assert.strictEqual(drops, 0);
	assert.strictEqual(tcp.available, false);
});

test('connectTimeoutMs 0 leaves a slow dial to the operating system, and close() cancels the timeout', async (t) => {
	quiet(t);
	const net = require('net');
	t.mock.method(net.Socket.prototype, 'connect', function(){ return this; });
	const off = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0, connectTimeoutMs: 0 });
	const on = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0, connectTimeoutMs: 30 });
	var errors = 0;
	off.on('comms_status', (s) => { if(s.error) errors++; });
	on.on('comms_status', (s) => { if(s.error) errors++; });
	off.setupClient();
	on.setupClient();
	on.close();
	await wait(80);
	assert.strictEqual(errors, 0);
	off.close();
});

test('a connect that succeeds in time is not reported', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0, connectTimeoutMs: 40 });
	t.after(() => tcp.close());
	var errors = 0;
	tcp.on('comms_status', (s) => { if(s.error) errors++; });
	const ready = up(tcp);
	tcp.setupClient();
	await ready;
	await wait(80);
	assert.strictEqual(errors, 0);
	assert.strictEqual(tcp.available, true);
});

test('inactivityTimeoutSec and connectTimeoutMs refuse a value no timer can take', () => {
	assert.throws(() => new NcdTCP('h', 1, { inactivityTimeoutSec: 2147484 }), TypeError);
	assert.throws(() => new NcdTCP('h', 1, { inactivityTimeoutSec: 1e18 }), TypeError);
	assert.throws(() => new NcdTCP('h', 1, { connectTimeoutMs: 2147483648 }), TypeError);
	assert.throws(() => new NcdTCP('h', 1, { connectTimeoutMs: -1 }), TypeError);
	new NcdTCP('h', 1, { inactivityTimeoutSec: 2147483, connectTimeoutMs: 0 });
});

test('retarget() moves the link to another address at once', async (t) => {
	const { tcp, socket, events } = await connected(t);
	const other = await server();
	t.after(() => other.stop());
	const gone = new Promise((done) => socket.on('close', done));
	const connection = other.connection();
	const ready = up(tcp);
	tcp.retarget('127.0.0.1', other.port);
	assert.strictEqual(tcp.available, false, 'down until the new link is up');
	const [second] = await connection;
	await ready;
	await gone;
	assert.strictEqual(tcp.port, other.port);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:retarget', 'connected:opened']);
	const got = new Promise((done) => second.on('data', done));
	assert.strictEqual(tcp.write([1, 2, 3]), true);
	assert.deepStrictEqual(Array.from(await got), [1, 2, 3]);
});

test('retarget() keeps the options it is not given and takes the ones it is', async (t) => {
	const { srv, tcp } = await connected(t);
	const before = { reconnect: tcp.tcpReconnectTime, inactive: tcp.inactive_timeout, connect: tcp.connectTimeoutMs };
	var ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	assert.deepStrictEqual({ reconnect: tcp.tcpReconnectTime, inactive: tcp.inactive_timeout, connect: tcp.connectTimeoutMs }, before);
	ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port, { reconnectMs: 75, connectTimeoutMs: undefined });
	await ready;
	assert.strictEqual(tcp.tcpReconnectTime, 75);
	assert.strictEqual(tcp.connectTimeoutMs, before.connect);
	assert.strictEqual(tcp.inactive_timeout, before.inactive);
});

test('retarget() refuses a bad address or option and leaves the link up', async (t) => {
	const { srv, tcp, events } = await connected(t);
	assert.throws(() => tcp.retarget('', 2101), { code: 'ERR_NCD_NO_ADDRESS' });
	assert.throws(() => tcp.retarget('127.0.0.1', 0), { code: 'ERR_NCD_NO_ADDRESS' });
	assert.throws(() => tcp.retarget('127.0.0.1', 2101, { reconnectMs: -1 }), TypeError);
	assert.throws(() => tcp.retarget('127.0.0.1', 2101, { nope: 1 }), TypeError);
	assert.throws(() => tcp.retarget('127.0.0.1', 2101, {}, 'extra'), TypeError);
	assert.strictEqual(tcp.host, '127.0.0.1');
	assert.strictEqual(tcp.port, srv.port);
	assert.strictEqual(tcp.available, true);
	await wait(30);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened']);
});

test('retarget() opens a closed transport and cancels a pending retry', async (t) => {
	quiet(t);
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0, reconnectMs: 40 });
	t.after(() => tcp.close());
	var drops = 0;
	tcp.on('comms_status', (s) => { if(s.reason == 'dropped') drops++; });
	const failed = nextError(tcp);
	tcp.setupClient();
	await failed;
	await wait(5);
	assert.notStrictEqual(tcp.tout, null, 'a retry is pending');
	var ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port);
	assert.strictEqual(tcp.tout, null);
	await ready;
	await wait(80);
	assert.strictEqual(srv.sockets.length, 1, 'the cancelled retry did not dial again');
	await new Promise((done) => tcp.close(done));
	ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	assert.strictEqual(tcp.available, true);
	assert.strictEqual(drops, 0);
});

test('a parser stays attached across retarget()', async (t) => {
	const NcdDigiParser = require('../lib/protocol/NcdDigiParser.js');
	const { apiFrame } = require('./helpers/fake-transport');
	const { tcp } = await connected(t);
	const digi = new NcdDigiParser(tcp);
	t.after(() => digi.close());
	const other = await server();
	t.after(() => other.stop());
	const connection = other.connection();
	const ready = up(tcp);
	tcp.retarget('127.0.0.1', other.port);
	const [second] = await connection;
	await ready;
	// The new peer answers the AT command the parser sends through the retargeted link.
	second.on('data', (d) => { if(d[3] == 0x08) second.write(Buffer.from(apiFrame(0x88, [d[4], 0x53, 0x4c, 0x00, 0x42]))); });
	const reply = await digi.send.at_command('SL');
	assert.strictEqual(reply.status, 'OK');
	assert.deepStrictEqual(reply.data, [0x42]);
});

test('setupClient() on a link that is up reads as down until the replacement connects', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	var ready = up(tcp);
	tcp.setupClient();
	assert.strictEqual(tcp.available, false);
	assert.strictEqual(tcp.write([1]), false, 'a write in the gap is refused');
	await ready;
	assert.strictEqual(tcp.available, true);
	// A replacement that cannot connect was never up, so it is not a drop.
	const errors = [];
	tcp.on('comms_status', (s) => { if(s.error) errors.push(s.error.code); });
	const failed = nextError(tcp);
	tcp.port = 1;
	tcp.setupClient();
	await failed;
	await wait(20);
	assert.strictEqual(tcp.available, false);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:replaced', 'connected:opened', 'disconnected:replaced', 'fail:ECONNREFUSED']);
	assert.strictEqual(errors[0], 'ECONNREFUSED');
	tcp.port = srv.port;
});

// The library logs nothing itself: what it has to say goes out as events, for the consumer to log.
test('a retry or a drop with no usable address reports ERR_NCD_NO_ADDRESS and goes idle', async (t) => {
	const idle = new NcdTCP(null, null, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	const codes = [];
	idle.on('comms_status', (s) => { if(s.error) codes.push(s.error.code); });
	idle.reconnect();
	await wait(80);
	assert.deepStrictEqual(codes, ['ERR_NCD_NO_ADDRESS'], 'once, not on a loop');

	const { tcp, socket } = await connected(t);
	const events = [];
	track(tcp, events);
	tcp.port = null;
	socket.end();
	await wait(120);
	assert.deepStrictEqual(events, ['disconnected:dropped', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
	assert.strictEqual(tcp.status.error.code, 'ERR_NCD_NO_ADDRESS');
	assert.strictEqual(tcp.status.state, 'stopped');
});

test('the TCP transport writes nothing to console.log', async (t) => {
	const lines = [];
	const log = console.log;
	console.log = (...args) => lines.push(args);
	t.after(() => { console.log = log; });
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0.03, reconnectMs: 10 });
	t.after(() => tcp.close());
	const failed = nextError(tcp);
	tcp.setupClient();
	await failed;
	var ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	await up(tcp, 500); // the inactivity timeout re-dialled
	srv.sockets.forEach((s) => s.destroy());
	await dropped(tcp);
	assert.deepStrictEqual(lines, []);
});

// comms_status: the state of the link, emitted on every change.
test('a new transport reads init, and its status follows the link from there', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0 });
	const events = track(tcp, []);
	assert.strictEqual(tcp.status.state, 'init');
	const ready = up(tcp);
	tcp.setupClient();
	assert.strictEqual(tcp.status.state, 'disconnected');
	await ready;
	assert.strictEqual(tcp.status.state, 'connected');
	await new Promise((done) => tcp.close(done));
	assert.strictEqual(tcp.status.state, 'stopped');
	const again = up(tcp);
	tcp.setupClient();
	await again;
	tcp.close();
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:closed',
		'disconnected:starting', 'connected:opened', 'stopped:closed']);
	assert.throws(() => { tcp.status = 'init'; }, TypeError);
});

test('retries that keep failing are one change to disconnected, then a failure and a notice per retry', async (t) => {
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0, reconnectMs: 25 });
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n));
	var errors = 0;
	tcp.on('comms_status', (s) => { if(s.error) errors++; });
	tcp.setupClient();
	await wait(120);
	tcp.close();
	assert.ok(errors >= 3);
	assert.strictEqual(events[0], 'disconnected:starting');
	assert.strictEqual(events[events.length - 1], 'stopped:closed');
	assert.ok(events.slice(1, -1).every((e) => e == 'fail:ECONNREFUSED'));
	assert.strictEqual(events.length, errors + 2);
	assert.ok(notices.length >= 3);
	assert.deepStrictEqual(notices[0], { notice: 'retry_scheduled', delayMs: 25 });
});

test('the inactivity timeout is announced as a notice before the link is replaced', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0.05, reconnectMs: 5000 });
	t.after(() => tcp.close());
	const order = [];
	tcp.on('transport_comms_notice', (n) => order.push(n.notice + ':' + n.seconds));
	tcp.on('comms_status', (s) => order.push(s.state + ':' + s.reason));
	tcp.setupClient();
	await up(tcp);
	await up(tcp, 500);
	assert.deepStrictEqual(order, ['disconnected:starting', 'connected:opened',
		'inactivity_timeout:0.05', 'disconnected:inactivity', 'connected:opened']);
});

test('ready, closed_comms and transport_error are gone, and close() on a new transport reads stopped', async (t) => {
	const { tcp, socket } = await connected(t);
	const old = [];
	tcp.on('ready', () => old.push('ready'));
	tcp.on('closed_comms', () => old.push('closed_comms'));
	tcp.on('transport_error', () => old.push('transport_error'));
	const back = up(tcp);
	socket.end();
	await back;
	assert.deepStrictEqual(old, []);
	const fresh = new NcdTCP('127.0.0.1', 1);
	const seen = track(fresh, []);
	fresh.reconnect();
	fresh.close();
	assert.deepStrictEqual(seen, ['disconnected:starting', 'stopped:closed']);
});

// One status event: every emit is a full description of the link.
test('comms_status carries the state, reason, stateSince, error and target, as the status getter does', async (t) => {
	const before = Date.now();
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', String(srv.port), { inactivityTimeoutSec: 0 });
	t.after(() => tcp.close());
	const made = tcp.status;
	assert.deepStrictEqual(made, { state: 'init', reason: null, stateSince: made.stateSince, error: null, target: { host: '127.0.0.1', port: String(srv.port) } });
	assert.ok(made.stateSince >= before && made.stateSince <= Date.now(), 'init is timed from construction');
	const seen = [];
	tcp.on('comms_status', (s) => seen.push(s));
	const ready = up(tcp);
	tcp.setupClient();
	await ready;
	assert.deepStrictEqual(Object.keys(seen[1]), ['state', 'reason', 'stateSince', 'error', 'target']);
	assert.deepStrictEqual(seen[1], { state: 'connected', reason: 'opened', stateSince: seen[1].stateSince, error: null, target: { host: '127.0.0.1', port: String(srv.port) } });
	assert.strictEqual(typeof seen[1].stateSince, 'number');
	// The getter returns the last message.
	const now = tcp.status;
	assert.deepStrictEqual(now, { state: 'connected', reason: 'opened', stateSince: seen[1].stateSince, error: null, target: { host: '127.0.0.1', port: String(srv.port) } });
	// Nothing handed out is shared with the transport.
	now.state = 'edited';
	now.target.host = 'edited';
	seen[1].target.port = 0;
	assert.strictEqual(tcp.status.state, 'connected');
	assert.deepStrictEqual(tcp.status.target, { host: '127.0.0.1', port: String(srv.port) });
	assert.notStrictEqual(tcp.status, tcp.status);
});

test('a failed attempt repeats the reason and stateSince, and the getter holds the last error', async (t) => {
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	t.after(() => tcp.close());
	const seen = [];
	tcp.on('comms_status', (s) => seen.push(s));
	tcp.setupClient();
	await wait(70);
	assert.ok(seen.length >= 3);
	assert.deepStrictEqual(seen[0], { state: 'disconnected', reason: 'starting', stateSince: seen[0].stateSince, error: null, target: { host: '127.0.0.1', port: 1 } });
	for(const s of seen.slice(1)){
		assert.strictEqual(s.reason, 'starting');
		assert.strictEqual(s.stateSince, seen[0].stateSince);
		assert.strictEqual(s.error.code, 'ECONNREFUSED');
		assert.match(s.error.message, /ECONNREFUSED/);
		assert.deepStrictEqual(Object.keys(s.error), ['code', 'message']);
	}
	assert.ok(seen.slice(1).every((s) => s.state == 'disconnected'), 'a failed attempt is an error in the same state');
	assert.strictEqual(tcp.status.error.code, 'ECONNREFUSED');
	assert.notStrictEqual(tcp.status.error, tcp.status.error);
});

test('reconnect() and setupClient() on a link that is already down report nothing and keep the reason', async (t) => {
	const { srv, tcp, events } = await connected(t, 40);
	const gone = dropped(tcp);
	await srv.stop();
	await gone;
	const since = tcp.status.stateSince;
	const count = events.filter((e) => !e.startsWith('fail:')).length;
	tcp.reconnect();
	tcp.setupClient();
	tcp.reconnect();
	await wait(60);
	assert.strictEqual(events.filter((e) => !e.startsWith('fail:')).length, count, 'no change was emitted');
	assert.strictEqual(tcp.status.reason, 'dropped');
	assert.strictEqual(tcp.status.stateSince, since);
});

test('retarget() while disconnected is reported: the reason and target change, stateSince does not', async (t) => {
	const { srv, tcp } = await connected(t, 40);
	const gone = dropped(tcp);
	await srv.stop();
	await gone;
	await nextError(tcp);
	const since = tcp.status.stateSince;
	assert.strictEqual(tcp.status.error.code, 'ECONNREFUSED');
	await wait(5);
	const seen = [];
	tcp.on('comms_status', (s) => seen.push(s));
	tcp.retarget('127.0.0.1', 2);
	assert.deepStrictEqual(seen, [{ state: 'disconnected', reason: 'retarget', stateSince: since, error: null, target: { host: '127.0.0.1', port: 2 } }]);
	assert.strictEqual(tcp.status.error, null, 'the failure against the old address is cleared');
	// And again, to the same reason: still reported, because the target changed.
	tcp.retarget('127.0.0.1', 3);
	assert.strictEqual(seen.length, 2);
	assert.deepStrictEqual(seen[1].target, { host: '127.0.0.1', port: 3 });
	const failed = await nextError(tcp);
	assert.deepStrictEqual([failed.state, failed.reason, failed.stateSince, failed.target.port], ['disconnected', 'retarget', since, 3]);
});

test('retarget() gives the reason retarget from init and after close() too', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 });
	t.after(() => tcp.close());
	const events = track(tcp, []);
	var ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	tcp.close();
	ready = up(tcp);
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	assert.deepStrictEqual(events, ['disconnected:retarget', 'connected:opened', 'stopped:closed', 'disconnected:retarget', 'connected:opened']);
});

test('close() on a transport stopped for no address reports closed once, and keeps stateSince', async (t) => {
	const tcp = new NcdTCP(null, null, { inactivityTimeoutSec: 0, reconnectMs: 10 });
	const seen = [];
	tcp.on('comms_status', (s) => seen.push(s));
	tcp.reconnect();
	await wait(40);
	assert.deepStrictEqual(seen.map((s) => s.state + ':' + s.reason), ['disconnected:starting', 'stopped:no_address']);
	await wait(5);
	tcp.close();
	tcp.close();
	assert.strictEqual(seen.length, 3, 'the second close() reports nothing');
	assert.deepStrictEqual(seen[2], { state: 'stopped', reason: 'closed', stateSince: seen[1].stateSince, error: null, target: { host: null, port: null } });
	tcp.reconnect();
	assert.strictEqual(seen.length, 3, 'and reconnect() does nothing after close()');
});

test('a reset by the far end is one emit: dropped, with the error, and the link reads down inside it', async (t) => {
	const { tcp, socket } = await connected(t, 5000);
	const seen = [];
	tcp.on('comms_status', (s) => seen.push([s.state, s.reason, s.error && s.error.code, tcp.available, tcp.write([1])]));
	const gone = dropped(tcp);
	socket.resetAndDestroy();
	await gone;
	await wait(30);
	assert.deepStrictEqual(seen, [['disconnected', 'dropped', 'ECONNRESET', false, false]]);
	assert.notStrictEqual(tcp.tout, null, 'a re-dial is pending');
});

test('an error with no code gets ERR_NCD_LINK_ERROR on a link that was up, and its stale close is ignored', async (t) => {
	const { tcp } = await connected(t, 5000);
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n.notice));
	const old = tcp.client;
	old.emit('error', new Error('something broke'));
	assert.deepStrictEqual(events, ['disconnected:dropped!ERR_NCD_LINK_ERROR']);
	assert.strictEqual(tcp.status.error.message, 'something broke');
	old.emit('error', new Error('and again'));
	await wait(20);
	assert.deepStrictEqual(events, ['disconnected:dropped!ERR_NCD_LINK_ERROR'], 'the close of the discarded socket is not a second drop');
	assert.deepStrictEqual(notices, ['retry_scheduled', 'stale_error']);
});

test('an error that has only a list of causes reports their messages', () => {
	const { plainError } = require('../lib/transport/emit.js');
	const err = new AggregateError([new Error('connect ECONNREFUSED ::1:9'), new Error('connect ECONNREFUSED 127.0.0.1:9')], '');
	err.code = 'ECONNREFUSED';
	assert.deepStrictEqual(plainError(err, 'ERR_NCD_OPEN_FAILED'), { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED ::1:9; connect ECONNREFUSED 127.0.0.1:9' });
	assert.deepStrictEqual(plainError(new Error('plain'), 'ERR_NCD_OPEN_FAILED'), { code: 'ERR_NCD_OPEN_FAILED', message: 'plain' });
	const numbered = new Error('numbered');
	numbered.code = 5;
	assert.strictEqual(plainError(numbered, 'ERR_NCD_LINK_ERROR').code, 'ERR_NCD_LINK_ERROR', 'a code that is not a string is not used');
});

test('available and _available agree with the state inside every listener, and neither can be written', async (t) => {
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0.03, reconnectMs: 20 });
	t.after(() => tcp.close());
	const checks = [];
	const check = (label) => checks.push([label, tcp.available, tcp._available, tcp.status.state == 'connected']);
	tcp.on('comms_status', (s) => check(s.state + ':' + s.reason));
	tcp.on('transport_comms_notice', (n) => check(n.notice));
	tcp.setupClient();
	await up(tcp);
	await up(tcp, 500); // the inactivity timeout replaced the link
	tcp.reconnect();
	await up(tcp, 500);
	tcp.close();
	const labels = checks.map((c) => c[0]);
	for(const want of ['disconnected:starting', 'connected:opened', 'inactivity_timeout', 'disconnected:inactivity', 'disconnected:reconnect', 'stopped:closed']){
		assert.ok(labels.includes(want), want + ' was seen');
	}
	for(const c of checks) assert.ok(c[1] === c[3] && c[2] === c[3], c[0] + ': available agrees with the state');
	assert.throws(() => { tcp._available = true; }, TypeError);
	assert.throws(() => { tcp.available = true; }, TypeError);
	assert.strictEqual(tcp.available, false);
});

test('reconnect() reports the change, and before the retry_scheduled notice when there is one', async (t) => {
	const { tcp } = await connected(t, 5000);
	const order = [];
	tcp.on('comms_status', (s) => order.push(s.state + ':' + s.reason));
	tcp.on('transport_comms_notice', (n) => order.push(n.notice + ' seen as ' + tcp.status.state));
	tcp.reconnect();
	assert.deepStrictEqual(order, ['disconnected:reconnect'], 'a live link is replaced: nothing is scheduled');
	// A transport that was never started is started by a retry.
	const fresh = new NcdTCP('127.0.0.1', 9, { reconnectMs: 5000 });
	const second = [];
	fresh.on('comms_status', (s) => second.push(s.state + ':' + s.reason));
	fresh.on('transport_comms_notice', (n) => second.push(n.notice + ' seen as ' + fresh.status.state));
	fresh.reconnect();
	assert.deepStrictEqual(second, ['disconnected:starting', 'retry_scheduled seen as disconnected']);
	fresh.close();
});

// A listener that throws must stop neither the other listeners nor the recovery.
test('a status listener that throws on a drop does not stop the next listener or the re-dial', async (t) => {
	const { tcp, socket } = await connected(t, 20);
	const second = [];
	tcp.on('comms_status', (s) => { if(s.reason == 'dropped') throw new Error('status listener failed'); });
	tcp.on('comms_status', (s) => second.push(s.state + ':' + s.reason));
	const uncaught = nextUncaught();
	const back = up(tcp);
	socket.end();
	assert.match((await uncaught).message, /status listener failed/);
	await back;
	assert.deepStrictEqual(second, ['disconnected:dropped', 'connected:opened']);
});

test('a listener that throws on a dial timeout or an inactivity notice does not stop the transport', async (t) => {
	const net = require('net');
	const connect = t.mock.method(net.Socket.prototype, 'connect', function(){ return this; });
	const slow = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0, connectTimeoutMs: 20, reconnectMs: 20 });
	t.after(() => slow.close());
	slow.on('comms_status', (s) => { if(s.error) throw new Error('failure listener failed'); });
	var uncaught = nextUncaught();
	slow.setupClient();
	const first = slow.client;
	assert.match((await uncaught).message, /failure listener failed/);
	await wait(10);
	assert.strictEqual(first.destroyed, true, 'the dial that timed out was still destroyed');
	uncaught = nextUncaught();
	await uncaught; // the next attempt was made, and failed in its turn
	assert.notStrictEqual(slow.client, first);
	slow.close();
	connect.mock.restore();

	const srv = await server();
	t.after(() => srv.stop());
	const quietLink = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0.03, reconnectMs: 5000 });
	t.after(() => quietLink.close());
	quietLink.on('transport_comms_notice', (n) => { if(n.notice == 'inactivity_timeout') throw new Error('notice listener failed'); });
	quietLink.setupClient();
	await up(quietLink);
	uncaught = nextUncaught();
	const replaced = nextStatus(quietLink, 'disconnected', 'inactivity', 500);
	assert.match((await uncaught).message, /notice listener failed/);
	await replaced;
	quietLink.close();
});

test('a listener that throws inside close() or reconnect() does not reach the caller', async (t) => {
	const { tcp } = await connected(t, 5000);
	tcp.on('comms_status', () => { throw new Error('listener failed in a call'); });
	var uncaught = nextUncaught();
	assert.doesNotThrow(() => tcp.reconnect());
	assert.match((await uncaught).message, /listener failed in a call/);
	uncaught = nextUncaught();
	await wait(150);
	assert.strictEqual(tcp.available, true, 'the re-dial still happened');
	await uncaught;
	uncaught = nextUncaught();
	assert.doesNotThrow(() => tcp.close());
	await uncaught;
	assert.strictEqual(tcp.status.state, 'stopped');
});

test('every data listener gets every byte, whatever the one before it does', async (t) => {
	const { tcp } = await connected(t);
	const first = [], second = [];
	tcp.on('data', (b) => { first.push(b); if(b != 2) throw new Error('data listener failed on ' + b); });
	tcp.on('data', (b) => second.push(b));
	const uncaught = nextUncaught();
	tcp.client.emit('data', Buffer.from([1, 2, 3]));
	assert.deepStrictEqual(first, [1, 2, 3]);
	assert.deepStrictEqual(second, [1, 2, 3]);
	assert.match((await uncaught).message, /failed on 1/, 'the first error of the chunk, once, on the next tick');
	await wait(10); // a second uncaught exception here would fail the test
});

// There is no flag for it: a failed attempt is an emit with an error whose state is the one seen
// last. Every other emit that carries an error changes the state.
test('a failed attempt can be told from a drop by comparing the state with the last one seen', async (t) => {
	const { srv, tcp, socket } = await connected(t, 20);
	var last = tcp.status.state;
	const kinds = [];
	tcp.on('comms_status', (s) => {
		kinds.push((s.state != last ? 'state' : s.error ? 'failed attempt' : 'reason or target') + ' ' + s.state + ':' + s.reason);
		last = s.state;
	});
	const gone = dropped(tcp);
	socket.resetAndDestroy();
	await gone;
	await srv.stop();
	await nextError(tcp);
	tcp.retarget('127.0.0.1', 2);
	tcp.retarget('127.0.0.1', 3);
	tcp.close();
	assert.deepStrictEqual(kinds, [
		'state disconnected:dropped',
		'failed attempt disconnected:dropped',
		'reason or target disconnected:retarget',
		'reason or target disconnected:retarget',
		'state stopped:closed'
	]);
});

// Findings of the third fresh-context review (2026-12-01).
test('a listener that calls close() inside a drop does not reverse the order for the listeners after it', async (t) => {
	const { tcp, socket } = await connected(t, 5000);
	const first = [], second = [];
	tcp.on('comms_status', (s) => { first.push(s.state + ':' + s.reason); if(s.reason == 'dropped') tcp.close(); });
	tcp.on('comms_status', (s) => second.push(s.state + ':' + s.reason + ' while ' + tcp.status.state));
	socket.end();
	await wait(50);
	assert.deepStrictEqual(first, ['disconnected:dropped', 'stopped:closed']);
	assert.deepStrictEqual(second, ['disconnected:dropped while stopped', 'stopped:closed while stopped'], 'in order, ending on the real state');
});

test('a notice and a status emitted from inside a listener keep their order for every listener', async (t) => {
	const { tcp } = await connected(t, 5000);
	const second = [];
	var done = false;
	tcp.on('comms_status', (s) => { if(!done && s.state == 'disconnected'){ done = true; tcp.retarget('127.0.0.1', 1); } });
	tcp.on('comms_status', (s) => second.push(s.state + ':' + s.reason + ' ' + s.target.port));
	tcp.on('transport_comms_notice', (n) => second.push(n.notice));
	const port = tcp.port;
	tcp.reconnect();
	assert.deepStrictEqual(second, ['disconnected:reconnect ' + port, 'disconnected:retarget 1']);
});

test('reconnect() while a dial is in flight leaves that dial to report', async (t) => {
	const net = require('net');
	const dials = [];
	t.mock.method(net.Socket.prototype, 'connect', function(){ dials.push(this); return this; });
	const tcp = new NcdTCP('10.0.0.25', 2101, { inactivityTimeoutSec: 0, connectTimeoutMs: 150, reconnectMs: 30 });
	t.after(() => tcp.close());
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n.notice));
	tcp.setupClient();
	for(var i = 0; i < 3; i++){
		await wait(35);
		tcp.reconnect();
	}
	assert.strictEqual(dials.length, 1, 'the dial was not replaced');
	assert.strictEqual(tcp.tout, null, 'and nothing was scheduled over it');
	assert.deepStrictEqual(notices, []);
	await wait(80);
	assert.deepStrictEqual(events, ['disconnected:starting', 'fail:ERR_NCD_CONNECT_TIMEOUT'], 'its own timeout reported');
});

test('setupClient() on a link that is down cancels the retry that was pending', async (t) => {
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0, connectTimeoutMs: 400, reconnectMs: 60 });
	t.after(() => tcp.close());
	tcp.setupClient();
	await nextError(tcp);
	await wait(5);
	assert.notStrictEqual(tcp.tout, null, 'a retry is pending after the refused dial');
	const net = require('net');
	const dials = [];
	t.mock.method(net.Socket.prototype, 'connect', function(){ dials.push(this); return this; });
	tcp.host = '10.0.0.25';
	tcp.setupClient();
	assert.strictEqual(tcp.tout, null);
	await wait(120);
	assert.strictEqual(dials.length, 1, 'the new dial was not replaced by the old retry');
	assert.strictEqual(dials[0].destroyed, false);
});

// A drop is handled as NcdSerial handles it: a link that had been up for reconnectMs is re-dialled
// at once, one that dropped sooner waits reconnectMs.
test('a link that has been up for reconnectMs is re-dialled at once when it drops', async () => {
	const srv = await server();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 400 });
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n.notice));
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	await wait(450);
	ready = up(tcp);
	const started = performance.now();
	srv.sockets[0].end();
	await ready;
	const took = performance.now() - started;
	assert.ok(took < 300, 'back well inside reconnectMs: ' + took.toFixed(0) + ' ms');
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
	assert.deepStrictEqual(notices, [], 'no retry was scheduled');
	assert.strictEqual(tcp.tout, null);
	tcp.close();
	await srv.stop();
});

test('a link that drops sooner than reconnectMs after connecting waits reconnectMs', async () => {
	const srv = await server();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 300 });
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n.notice + ':' + n.delayMs));
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	const gone = dropped(tcp);
	const started = performance.now();
	srv.sockets[0].end();
	await gone;
	assert.deepStrictEqual(notices, ['retry_scheduled:300'], 'after the status emit for the drop');
	await wait(150);
	assert.strictEqual(srv.sockets.length, 1, 'no re-dial yet');
	await up(tcp);
	assert.ok(performance.now() - started >= 290, 'after reconnectMs');
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'connected:opened']);
	tcp.close();
	await srv.stop();
});

test('a settled link whose host is gone: the drop, one failed dial at once, then one every reconnectMs', async () => {
	const srv = await server();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 200 });
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n.notice));
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	await wait(230);
	const gone = dropped(tcp);
	const started = performance.now();
	await srv.stop();
	await gone;
	const failed = await nextError(tcp);
	assert.strictEqual(failed.error.code, 'ECONNREFUSED');
	assert.ok(performance.now() - started < 150, 'the first re-dial did not wait');
	await wait(320);
	assert.deepStrictEqual(events.slice(0, 4), ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'fail:ECONNREFUSED']);
	const fails = events.filter((e) => e == 'fail:ECONNREFUSED').length;
	assert.ok(fails >= 2 && fails <= 3, 'then one per reconnectMs, got ' + fails);
	assert.strictEqual(events.filter((e) => e.startsWith('disconnected:dropped')).length, 1, 'one drop');
	assert.ok(notices.includes('retry_scheduled'));
	tcp.close();
});

test('a settled link that drops with its address cleared stops at once, without dialling', async () => {
	const srv = await server();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 50 });
	const events = track(tcp, []);
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	await wait(70);
	tcp.host = '';
	const stopped = nextStatus(tcp, 'stopped', 'no_address');
	srv.sockets[0].end();
	await stopped;
	await wait(120);
	assert.strictEqual(srv.sockets.length, 1);
	assert.strictEqual(tcp.tout, null);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:dropped', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
	await srv.stop();
});

// A host that accepts every connection and closes it at once must not be dialled in a loop.
test('a host that accepts and closes every connection is dialled once per reconnectMs', async () => {
	const net = require('net');
	var accepted = 0;
	const flapper = net.createServer((socket) => { accepted++; socket.on('error', () => {}); socket.destroy(); });
	await new Promise((done) => flapper.listen(0, '127.0.0.1', done));
	const tcp = new NcdTCP('127.0.0.1', flapper.address().port, { reconnectMs: 100 });
	tcp.setupClient();
	await wait(450);
	tcp.close();
	await new Promise((done) => flapper.close(done));
	assert.ok(accepted >= 3 && accepted <= 5, 'one dial per 100 ms over 450 ms, got ' + accepted);
});

// A socket that replaces another is dialled only once the old one has closed and the pause has
// passed. A modem that takes one connection refuses a dial that arrives while it holds the old one.
// This server notes how long after each socket closed the next connection arrived.
function gapServer(){
	const net = require('net');
	const gaps = [];
	var closedAt = null, open = 0, overlapped = 0;
	const srv = net.createServer((socket) => {
		if(open > 0) overlapped++;
		if(closedAt !== null) gaps.push(performance.now() - closedAt);
		open++;
		socket.on('error', () => {});
		socket.on('close', () => { open--; closedAt = performance.now(); });
	});
	return new Promise((done) => srv.listen(0, '127.0.0.1', () => done({
		port: srv.address().port, gaps, overlapped: () => overlapped,
		stop: () => new Promise((r) => { srv.close(r); srv.closeAllConnections && srv.closeAllConnections(); })
	})));
}

test('reconnect(), setupClient(), retarget() and the inactivity timeout dial only after the old socket closed and the pause', async () => {
	const srv = await gapServer();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 5000, inactivityTimeoutSec: 0 });
	const events = track(tcp, []);
	const notices = [];
	tcp.on('transport_comms_notice', (n) => notices.push(n.notice));
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	const took = [];
	for(const replace of [() => tcp.reconnect(), () => tcp.setupClient(), () => tcp.retarget('127.0.0.1', srv.port), () => tcp.reconnect()]){
		ready = up(tcp, 1000);
		const started = performance.now();
		replace();
		assert.strictEqual(tcp.available, false);
		await ready;
		took.push(performance.now() - started);
	}
	// The inactivity timeout replaces the link the same way.
	tcp.retarget('127.0.0.1', srv.port, { inactivityTimeoutSec: 0.1 });
	await up(tcp, 1000);
	await nextStatus(tcp, 'disconnected', 'inactivity', 1000);
	await up(tcp, 1000);
	tcp.close();
	await wait(20);
	assert.strictEqual(srv.overlapped(), 0, 'never two connections at once');
	assert.strictEqual(srv.gaps.length, 6);
	for(const gap of srv.gaps) assert.ok(gap >= 40, 'the far end had the pause to itself: ' + gap.toFixed(0) + ' ms');
	for(const ms of took) assert.ok(ms >= 45 && ms < 400, 'back after the pause, not after reconnectMs: ' + ms.toFixed(0) + ' ms');
	assert.deepStrictEqual(events.slice(0, 9), ['disconnected:starting', 'connected:opened', 'disconnected:reconnect', 'connected:opened', 'disconnected:replaced', 'connected:opened', 'disconnected:retarget', 'connected:opened', 'disconnected:reconnect']);
	assert.ok(!notices.includes('retry_scheduled'), 'no retry was scheduled');
	await srv.stop();
});

test('a settled link that drops is re-dialled after the pause', async () => {
	const srv = await server();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 200 });
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	await wait(230);
	ready = up(tcp, 1000);
	const started = performance.now();
	srv.sockets[0].destroy();
	await ready;
	const took = performance.now() - started;
	assert.ok(took >= 45 && took < 190, 'after the pause and before reconnectMs: ' + took.toFixed(0) + ' ms');
	tcp.close();
	await srv.stop();
});

test('close() during the pause: nothing is dialled, and close(cb) is called', async () => {
	const srv = await gapServer();
	const tcp = new NcdTCP('127.0.0.1', srv.port, { reconnectMs: 5000, inactivityTimeoutSec: 0 });
	const events = track(tcp, []);
	var ready = up(tcp);
	tcp.setupClient();
	await ready;
	tcp.reconnect();
	await wait(10);
	var called = false;
	tcp.close(() => { called = true; });
	await wait(150);
	assert.strictEqual(called, true);
	assert.strictEqual(srv.gaps.length, 0, 'no second connection was made');
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'disconnected:reconnect', 'stopped:closed']);
	// Calling reconnect() again during the pause leaves the one attempt alone.
	ready = up(tcp);
	tcp.setupClient();
	await ready;
	tcp.reconnect();
	tcp.reconnect();
	tcp.reconnect();
	await up(tcp, 1000);
	await wait(100);
	assert.strictEqual(srv.gaps.length, 2, 'one new connection for the three calls');
	tcp.close();
	await srv.stop();
});

test('reconnect() on a live link with the address cleared does not throw: the transport stops', async (t) => {
	const { tcp, events } = await connected(t);
	tcp.host = '';
	assert.doesNotThrow(() => tcp.reconnect());
	await wait(100);
	assert.deepStrictEqual(events, ['disconnected:starting', 'connected:opened', 'stopped:no_address!ERR_NCD_NO_ADDRESS']);
});
