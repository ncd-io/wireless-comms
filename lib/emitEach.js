// Shared by the transports and the parser: how an event is handed to a consumer's listeners.

// Calls every listener of `event`, each on its own. A listener that throws stops neither the
// listeners after it nor whatever the transport does next: the exception is thrown again on the
// next tick, where it is an uncaught exception. EventEmitter.emit() would stop at the first
// listener that throws and throw into the transport's own code.
//
// Events reach every listener in the order they were emitted. A listener may call back into the
// transport (close(), retarget(), ...), which emits again; that emit waits until the one being
// delivered has reached all its listeners. Delivered at once, the listeners after the caller
// would get the later event first and be left holding the earlier one as the latest.
function emitEach(emitter, event, ...args){
	var queue = emitter._ncdQueue || (emitter._ncdQueue = []);
	queue.push([event, args]);
	if(emitter._ncdDelivering) return;
	emitter._ncdDelivering = true;
	try{
		while(queue.length){
			var next = queue.shift();
			for(const listener of emitter.rawListeners(next[0])){
				try{
					listener.apply(emitter, next[1]);
				}catch(err){
					process.nextTick(() => { throw err; });
				}
			}
		}
	}finally{
		emitter._ncdDelivering = false;
	}
}

module.exports = emitEach;
