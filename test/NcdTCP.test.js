'use strict';
const test = require('node:test');
const assert = require('node:assert');
const NcdTCP = require('../lib/transport/NcdTCP.js');
const { next, wait, server, quiet } = require('./helpers/util');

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
	const ready = next(tcp, 'ready');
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
	const listeners = tcp._emitter.listenerCount('ready');

	var error;
	const returned = tcp.write([1, 2, 3], (err) => { error = err; });
	assert.strictEqual(returned, false);
	assert.strictEqual(error, undefined, 'the callback is not called synchronously');
	await wait(5);
	assert.ok(error instanceof Error);
	assert.strictEqual(error.code, 'ERR_NCD_NOT_CONNECTED');
	assert.strictEqual(tcp._emitter.listenerCount('ready'), listeners, 'no listener left behind');
	assert.strictEqual(tcp.tout, null, 'no re-dial was scheduled');
	assert.strictEqual(tcp.client, undefined, 'no socket was created');
	assert.strictEqual(tcp.write([4, 5, 6]), false, 'no callback is fine');

	const connection = srv.connection();
	const ready = next(tcp, 'ready');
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
	const ready = next(tcp, 'ready');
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
	tcp.on('ready', () => events.push('ready'));
	tcp.on('closed_comms', () => events.push('closed_comms'));
	const connection = srv.connection();
	const ready = next(tcp, 'ready');
	tcp.setupClient();
	const [socket] = await connection;
	await ready;
	return { srv, tcp, socket, events };
}

// RC-003: a close that carries no error was ignored, leaving _available true on a dead socket.
test('a clean close by the far end is a drop: closed_comms, then a re-dial', async (t) => {
	quiet(t);
	const { srv, tcp, socket, events } = await connected(t);
	const closed = next(tcp, 'closed_comms');
	const again = srv.connection();
	socket.end();
	await closed;
	assert.strictEqual(tcp._available, false);
	await again;
	await next(tcp, 'ready');
	assert.strictEqual(tcp._available, true);
	assert.deepStrictEqual(events, ['ready', 'closed_comms', 'ready']);
	assert.strictEqual(srv.sockets.length, 2);
});

test('a close that carries an error is still a drop', async (t) => {
	quiet(t);
	const { srv, tcp, socket } = await connected(t);
	const closed = next(tcp, 'closed_comms');
	const again = srv.connection();
	socket.resetAndDestroy();
	await closed;
	await again;
	await next(tcp, 'ready');
	assert.strictEqual(tcp._available, true);
});

test('the close of a socket that setupClient() replaced is not a drop', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	const again = srv.connection();
	const ready = next(tcp, 'ready');
	tcp.setupClient();
	await again;
	await ready;
	await wait(150); // five reconnect delays: a re-dial loop would show as more connections
	assert.strictEqual(srv.sockets.length, 2, 'one connection per setupClient() call');
	assert.deepStrictEqual(events, ['ready', 'ready']);
	assert.strictEqual(tcp._available, true);
});

test('close() is deliberate: no closed_comms and no re-dial', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	tcp.close();
	await wait(150);
	assert.strictEqual(tcp._available, false);
	assert.strictEqual(srv.sockets.length, 1);
	assert.deepStrictEqual(events, ['ready']);
});

// What Atrium does to point the link at another modem (radiolink.js apply, linkwatch.js redial).
test('destroying the socket from outside and calling reconnect() ends in one new connection', async (t) => {
	quiet(t);
	const { srv, tcp } = await connected(t);
	const again = srv.connection();
	tcp.client.destroy();
	tcp._available = false;
	if(tcp.tout){ clearTimeout(tcp.tout); tcp.tout = null; }
	tcp.reconnect();
	await again;
	await next(tcp, 'ready');
	await wait(150);
	assert.strictEqual(srv.sockets.length, 2);
	assert.strictEqual(tcp._available, true);
});

// The reconnect contract (RC-030 and the rulings in the rebuild plan).
test('reconnect() on an open link closes it and re-dials after the delay, without closed_comms', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t);
	const again = srv.connection();
	tcp.reconnect();
	assert.strictEqual(tcp._available, false);
	await again;
	await next(tcp, 'ready');
	assert.deepStrictEqual(events, ['ready', 'ready']);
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
	await next(tcp, 'ready');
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
	tcp.on('ready', () => readies++);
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
	const ready = next(tcp, 'ready');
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
	tcp.on('transport_error', () => failures++);
	tcp.setupClient();
	await wait(100);
	assert.ok(failures >= 2, 'it was retrying');
	tcp.close();
	const seen = failures;
	await wait(100);
	assert.strictEqual(failures, seen, 'and stopped');
	assert.strictEqual(tcp.tout, null);
});

// RC-040: closed_comms means a link that was up went down. A dial that fails is reported by
// transport_error, with the error, and never by closed_comms.
test('a link that never connects emits transport_error per attempt and no closed_comms', async (t) => {
	quiet(t);
	const srv = await server();
	const port = srv.port;
	await srv.stop();
	const tcp = new NcdTCP('127.0.0.1', port, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	t.after(() => tcp.close());
	const errors = [];
	var drops = 0;
	tcp.on('transport_error', (err) => errors.push(err));
	tcp.on('closed_comms', () => drops++);
	tcp.setupClient();
	await wait(100);
	assert.ok(errors.length >= 2, 'one per failed dial');
	assert.strictEqual(errors[0].code, 'ECONNREFUSED');
	assert.strictEqual(drops, 0);
});

test('an outage emits closed_comms once, then transport_error for each failed re-dial', async (t) => {
	quiet(t);
	const { srv, tcp, events } = await connected(t, 20);
	const errors = [];
	tcp.on('transport_error', (err) => errors.push(err));
	await srv.stop(); // drops the link and stops listening
	await wait(120);
	assert.deepStrictEqual(events, ['ready', 'closed_comms']);
	assert.ok(errors.length >= 2, 'the re-dials were refused');
	assert.strictEqual(errors[errors.length - 1].code, 'ECONNREFUSED');
});

test('no transport_error after close()', async (t) => {
	quiet(t);
	const srv = await server();
	const port = srv.port;
	await srv.stop();
	const tcp = new NcdTCP('127.0.0.1', port, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	var failures = 0;
	tcp.on('transport_error', () => failures++);
	tcp.setupClient();
	tcp.close(); // before the dial has had time to fail
	await wait(60);
	assert.strictEqual(failures, 0);
});

test('the inactivity timeout closes and re-dials at once, without closed_comms', async (t) => {
	quiet(t);
	const srv = await server();
	t.after(() => srv.stop());
	// reconnectMs is far longer than the test: the re-dial must not wait for it.
	const tcp = new NcdTCP('127.0.0.1', srv.port, { inactivityTimeoutSec: 0.05, reconnectMs: 5000 });
	t.after(() => tcp.close());
	const events = [];
	tcp.on('ready', () => events.push('ready'));
	tcp.on('closed_comms', () => events.push('closed_comms'));
	tcp.on('transport_error', () => events.push('transport_error'));
	tcp.setupClient();
	await next(tcp, 'ready');
	const started = Date.now();
	await next(tcp, 'ready', 500); // 50 ms of silence, then connected again
	assert.ok(Date.now() - started < 400, 'no reconnectMs wait');
	assert.deepStrictEqual(events, ['ready', 'ready']);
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
	const ready = next(tcp, 'ready');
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
test('close() from inside a closed_comms listener holds and leaves no retry handle', async (t) => {
	quiet(t);
	const { srv, tcp, socket, events } = await connected(t);
	tcp.on('closed_comms', () => tcp.close());
	const closed = next(tcp, 'closed_comms');
	socket.end();
	await closed;
	assert.strictEqual(tcp.tout, null, 'no re-dial pending');
	await wait(150);
	assert.strictEqual(srv.sockets.length, 1);
	assert.strictEqual(tcp._available, false);
	assert.deepStrictEqual(events, ['ready', 'closed_comms']);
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
	const ready = next(tcp, 'ready');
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

test('an address cleared while the link is up: the next drop does not throw, the transport goes idle', async (t) => {
	quiet(t);
	const { srv, tcp, socket, events } = await connected(t);
	tcp.port = null;
	const closed = next(tcp, 'closed_comms');
	socket.end();
	await closed;
	await wait(150);
	assert.strictEqual(srv.sockets.length, 1);
	assert.strictEqual(tcp.tout, null);
	assert.deepStrictEqual(events, ['ready', 'closed_comms']);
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
	assert.throws(() => tcp.client.emit('data', Buffer.from([1, 2, 3])), /listener failed/);
	assert.deepStrictEqual(seen, [1, 2, 3]);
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
	tcp.on('transport_error', (err) => errors.push(err));
	tcp.on('closed_comms', () => drops++);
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
	off.on('transport_error', () => errors++);
	on.on('transport_error', () => errors++);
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
	tcp.on('transport_error', () => errors++);
	const ready = next(tcp, 'ready');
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

test('retarget() moves the link to another address at once, without closed_comms', async (t) => {
	const { tcp, socket, events } = await connected(t);
	const other = await server();
	t.after(() => other.stop());
	const gone = new Promise((done) => socket.on('close', done));
	const connection = other.connection();
	const ready = next(tcp, 'ready');
	tcp.retarget('127.0.0.1', other.port);
	assert.strictEqual(tcp.available, false, 'down until the new link is up');
	const [second] = await connection;
	await ready;
	await gone;
	assert.strictEqual(tcp.port, other.port);
	assert.deepStrictEqual(events, ['ready', 'ready']);
	const got = new Promise((done) => second.on('data', done));
	assert.strictEqual(tcp.write([1, 2, 3]), true);
	assert.deepStrictEqual(Array.from(await got), [1, 2, 3]);
});

test('retarget() keeps the options it is not given and takes the ones it is', async (t) => {
	const { srv, tcp } = await connected(t);
	const before = { reconnect: tcp.tcpReconnectTime, inactive: tcp.inactive_timeout, connect: tcp.connectTimeoutMs };
	var ready = next(tcp, 'ready');
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	assert.deepStrictEqual({ reconnect: tcp.tcpReconnectTime, inactive: tcp.inactive_timeout, connect: tcp.connectTimeoutMs }, before);
	ready = next(tcp, 'ready');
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
	assert.deepStrictEqual(events, ['ready']);
});

test('retarget() opens a closed transport and cancels a pending retry', async (t) => {
	quiet(t);
	const srv = await server();
	t.after(() => srv.stop());
	const tcp = new NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0, reconnectMs: 40 });
	t.after(() => tcp.close());
	var drops = 0;
	tcp.on('closed_comms', () => drops++);
	const failed = next(tcp, 'transport_error');
	tcp.setupClient();
	await failed;
	await wait(5);
	assert.notStrictEqual(tcp.tout, null, 'a retry is pending');
	var ready = next(tcp, 'ready');
	tcp.retarget('127.0.0.1', srv.port);
	assert.strictEqual(tcp.tout, null);
	await ready;
	await wait(80);
	assert.strictEqual(srv.sockets.length, 1, 'the cancelled retry did not dial again');
	await new Promise((done) => tcp.close(done));
	ready = next(tcp, 'ready');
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
	const ready = next(tcp, 'ready');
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
	var ready = next(tcp, 'ready');
	tcp.setupClient();
	assert.strictEqual(tcp.available, false);
	assert.strictEqual(tcp.write([1]), false, 'a write in the gap is refused');
	await ready;
	assert.strictEqual(tcp.available, true);
	// A replacement that cannot connect was never up, so it is not a drop.
	const errors = [];
	tcp.on('transport_error', (err) => errors.push(err.code));
	const failed = next(tcp, 'transport_error');
	tcp.port = 1;
	tcp.setupClient();
	await failed;
	await wait(20);
	assert.strictEqual(tcp.available, false);
	assert.deepStrictEqual(events, ['ready', 'ready']);
	assert.strictEqual(errors[0], 'ECONNREFUSED');
	tcp.port = srv.port;
});

// The library logs nothing itself: what it has to say goes out as events, for the consumer to log.
test('a retry or a drop with no usable address reports transport_error and goes idle', async (t) => {
	const idle = new NcdTCP(null, null, { inactivityTimeoutSec: 0, reconnectMs: 20 });
	const codes = [];
	idle.on('transport_error', (err) => codes.push(err.code));
	idle.reconnect();
	await wait(80);
	assert.deepStrictEqual(codes, ['ERR_NCD_NO_ADDRESS'], 'once, not on a loop');

	const { tcp, socket } = await connected(t);
	const events = [];
	tcp.on('closed_comms', () => events.push('closed_comms'));
	tcp.on('transport_error', (err) => events.push(err.code));
	tcp.port = null;
	socket.end();
	await wait(120);
	assert.deepStrictEqual(events, ['closed_comms', 'ERR_NCD_NO_ADDRESS']);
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
	tcp.on('transport_error', () => {});
	const failed = next(tcp, 'transport_error');
	tcp.setupClient();
	await failed;
	var ready = next(tcp, 'ready');
	tcp.retarget('127.0.0.1', srv.port);
	await ready;
	await next(tcp, 'ready', 500); // the inactivity timeout re-dialled
	srv.sockets.forEach((s) => s.destroy());
	await next(tcp, 'closed_comms');
	assert.deepStrictEqual(lines, []);
});
