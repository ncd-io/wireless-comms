'use strict';
const net = require('net');

// Resolves with the arguments of the next `event` on anything that has on(event, fn), or rejects
// after `ms`. The library's classes expose on() but not once(), so this does not detach.
function next(target, event, ms = 1000){
	return new Promise((resolve, reject) => {
		var done = false;
		var timer = setTimeout(() => {
			if(!done){ done = true; reject(new Error('timed out waiting for "' + event + '"')); }
		}, ms);
		target.on(event, (...args) => {
			if(done) return;
			done = true;
			clearTimeout(timer);
			resolve(args);
		});
	});
}

// True for a comms_status that reports a failed attempt and nothing else: it carries an error and
// its state is the one seen last. An emit that changes the state can carry an error too (a drop,
// or stopping for no address); that is not a failed attempt.
function isFailure(s, lastState){
	return s.error !== null && s.state == lastState;
}
// Resolves with the next comms_status that is in `state` (with `reason`, if given) and is not a
// failed attempt.
function nextStatus(target, state, reason, ms = 1000){
	return new Promise((resolve, reject) => {
		var done = false;
		var last = target.status.state;
		var timer = setTimeout(() => {
			if(!done){ done = true; reject(new Error('timed out waiting for comms_status "' + state + (reason ? ':' + reason : '') + '"')); }
		}, ms);
		target.on('comms_status', (s) => {
			var failure = isFailure(s, last);
			last = s.state;
			if(done || failure || s.state != state || (reason && s.reason != reason)) return;
			done = true;
			clearTimeout(timer);
			resolve(s);
		});
	});
}
// The link came up.
function up(target, ms){ return nextStatus(target, 'connected', null, ms); }
// The link went down without being asked to.
function dropped(target, ms){ return nextStatus(target, 'disconnected', 'dropped', ms); }
// Resolves with the next comms_status that carries an error, a failed attempt or not.
function nextError(target, ms = 1000){
	return new Promise((resolve, reject) => {
		var done = false;
		var timer = setTimeout(() => {
			if(!done){ done = true; reject(new Error('timed out waiting for a comms_status with an error')); }
		}, ms);
		target.on('comms_status', (s) => {
			if(done || !s.error) return;
			done = true;
			clearTimeout(timer);
			resolve(s);
		});
	});
}
// Records every comms_status on `list`: 'state:reason', with '!CODE' after it when it carries an
// error, or 'fail:CODE' when it is a failed attempt (see isFailure).
function track(target, list){
	var last = target.status.state;
	target.on('comms_status', (s) => {
		if(isFailure(s, last)) list.push('fail:' + s.error.code);
		else list.push(s.state + ':' + s.reason + (s.error ? '!' + s.error.code : ''));
		last = s.state;
	});
	return list;
}
// Records the error of every comms_status that has one on `list`.
function errorsOf(target, list){
	target.on('comms_status', (s) => { if(s.error) list.push(s.error); });
	return list;
}
// Resolves with the next uncaught exception, taking it away from the test runner, which would
// otherwise fail the test for it. The library rethrows a listener's exception on the next tick.
function nextUncaught(ms = 1000){
	return new Promise((resolve, reject) => {
		var original = process.listeners('uncaughtException');
		process.removeAllListeners('uncaughtException');
		var restore = () => {
			process.removeAllListeners('uncaughtException');
			original.forEach((fn) => process.on('uncaughtException', fn));
		};
		var timer = setTimeout(() => { restore(); reject(new Error('timed out waiting for an uncaught exception')); }, ms);
		process.once('uncaughtException', (err) => { clearTimeout(timer); restore(); resolve(err); });
	});
}

function wait(ms){
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// Lets setImmediate callbacks queued by the fake serial port run.
function tick(){
	return new Promise((resolve) => setImmediate(resolve));
}

// A loopback TCP server that records its connections.
function server(){
	return new Promise((resolve) => {
		var sockets = [];
		var srv = net.createServer((socket) => {
			sockets.push(socket);
			socket.on('error', () => {});
		});
		srv.listen(0, '127.0.0.1', () => {
			resolve({
				port: srv.address().port,
				sockets: sockets,
				connection: () => next(srv, 'connection'),
				stop: () => new Promise((done) => {
					sockets.forEach((s) => s.destroy());
					srv.close(() => done());
				})
			});
		});
	});
}

// Silences console.log for the length of a test. The library itself no longer logs; this is kept
// for tests written when it did.
function quiet(t){
	var log = console.log;
	console.log = () => {};
	t.after(() => { console.log = log; });
}

// Makes an open serial link read as having been up for its reconnectMs. A link that drops sooner
// than that is not reopened at once, and no test keeps one open for five seconds.
function settled(serial){
	serial._upAt -= serial.serialReconnectTime;
	return serial;
}

module.exports = { settled, next, isFailure, nextStatus, nextError, nextUncaught, up, dropped, track, errorsOf, wait, tick, server, quiet };
