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

// Resolves with the next comms_status whose status (and reason, if given) match.
function nextStatus(target, status, reason, ms = 1000){
	return new Promise((resolve, reject) => {
		var done = false;
		var timer = setTimeout(() => {
			if(!done){ done = true; reject(new Error('timed out waiting for comms_status "' + status + (reason ? ':' + reason : '') + '"')); }
		}, ms);
		target.on('comms_status', (s) => {
			if(done || s.status != status || (reason && s.reason != reason)) return;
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
// Records every comms_status on `list` as 'status:reason'.
function track(target, list){
	target.on('comms_status', (s) => list.push(s.status + ':' + s.reason));
	return list;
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

module.exports = { next, nextStatus, up, dropped, track, wait, tick, server, quiet };
