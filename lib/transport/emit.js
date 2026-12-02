// What the two transports share in how they hand things to a consumer's listeners.
const emitEach = require('../emitEach.js');

// Hands a received chunk to the 'data' listeners one byte at a time. Every listener gets every
// byte: a listener that throws costs neither the listeners after it nor the bytes after it. The
// first error of the chunk is thrown again on the next tick, as an uncaught exception. It must
// not be thrown from here: serialport reads inside a promise, and an exception thrown into it
// stops the port from reading for good while it still reads as open.
function deliver(emitter, d){
	var failed = false, first;
	for(var z=0; z<d.length; z++){
		for(const listener of emitter.rawListeners('data')){
			try{
				listener.call(emitter, d[z]);
			}catch(err){
				if(!failed){ failed = true; first = err; }
			}
		}
	}
	if(failed) process.nextTick(() => { throw first; });
}
// An error as comms_status carries it: a plain {code, message}. The code is the error's own when
// it has one, otherwise `fallback`. An error with no message of its own but with a list of causes
// (Node's AggregateError, from a host name that resolves to several addresses) gets theirs.
function plainError(err, fallback){
	var code = err && typeof err.code == 'string' && err.code !== '' ? err.code : fallback;
	var message = err && err.message !== undefined && err.message !== null ? String(err.message) : String(err);
	if(message === '' && err && Array.isArray(err.errors)){
		message = err.errors.map((e) => e && e.message ? String(e.message) : String(e)).join('; ');
	}
	return { code: code, message: message };
}
function notConnected(message, cb){
	var err = new Error(message);
	err.code = 'ERR_NCD_NOT_CONNECTED';
	if(typeof cb == 'function') process.nextTick(cb, err);
	return false;
}

// Milliseconds a transport waits, after the socket or port it is replacing has closed, before it
// dials or opens again. The far end needs a moment to let go: an ethernet modem that takes one
// connection at a time refused half of the dials made straight after a close and none made 5 ms
// or more after it (measured 2026-12-02). A refused dial costs a whole reconnectMs.
const SETTLE_MS = 50;

module.exports = { emitEach, deliver, plainError, notConnected, SETTLE_MS };
