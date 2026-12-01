// What the two transports share in how they hand things to a consumer's listeners.

// Calls every listener of `event`, each on its own. A listener that throws stops neither the
// listeners after it nor whatever the transport does next: the exception is thrown again on the
// next tick, where it is an uncaught exception. EventEmitter.emit() would stop at the first
// listener that throws and throw into the transport's own code.
function emitEach(emitter, event, ...args){
	for(const listener of emitter.rawListeners(event)){
		try{
			listener.apply(emitter, args);
		}catch(err){
			process.nextTick(() => { throw err; });
		}
	}
}
// Hands a received chunk to the 'data' listeners one byte at a time. Every listener gets every
// byte: a listener that throws costs neither the listeners after it nor the bytes after it. The
// first error is thrown once the whole chunk is delivered, where it surfaces as it always did.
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
	if(failed) throw first;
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

module.exports = { emitEach, deliver, plainError, notConnected };
