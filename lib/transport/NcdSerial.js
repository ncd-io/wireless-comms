const events = require("events");
const { SerialPort } = require('serialport');
const readOptions = require("./options.js");

// The longest delay a Node timer takes. Anything longer is run after 1 ms instead.
const TIMER_MAX = 2147483647;
const OPTIONS = {
	// Milliseconds to wait between attempts to reopen the port, and before a reconnect() reopens it.
	reconnectMs: { default: 5000, type: 'number', positive: true, max: TIMER_MAX }
};

module.exports = class NcdSerial{
	constructor(port, baudRate, options, ...extra){
		options = readOptions('NcdSerial', '(path, baudRate, options)', options, extra, OPTIONS);
		this.port = port;
		this.baudRate = baudRate;
		this._emitter = new events.EventEmitter();
		this.tout = null;
		this.serialReconnectTime = options.reconnectMs;
		this._available = false;
		this._closing = false;
		this._status = 'init';
		this._replaceReason = null;
	}
	// The state of the link: 'init' (constructed, never started), 'disconnected' (down, and this
	// transport is working to bring it up), 'connected', or 'stopped' (down, and nothing happens
	// until the consumer calls something). Every change is emitted as comms_status, with a reason.
	get status(){ return this._status; }
	_setStatus(status, reason){
		if(this._status === status) return;
		// close() has the last word until the consumer starts the transport again.
		if(this._closing && status != 'stopped') return;
		this._status = status;
		this._emitter.emit('comms_status', { status: status, reason: reason });
	}
	// Narration for a log: things that are neither a change of state nor a failure.
	_notice(notice, details){
		this._emitter.emit('transport_comms_notice', Object.assign({ notice: notice }, details));
	}
	// Points this transport at another port, or the same port at another baud rate, and opens it at
	// once. Takes what the constructor takes; an option left out keeps the value it has. Everything
	// is checked before anything is touched, so a refused call leaves the current link as it was.
	// A link that was up is reported as disconnected with the reason 'retarget'. Listeners and an
	// attached parser stay. Works after close() too.
	retarget(port, baudRate, options, ...extra){
		var read = readOptions('NcdSerial', 'retarget(path, baudRate, options)', options, extra, OPTIONS);
		var was = { port: this.port, baudRate: this.baudRate };
		this.port = port;
		this.baudRate = baudRate;
		var addressError = this._addressError();
		if(addressError){
			this.port = was.port;
			this.baudRate = was.baudRate;
			throw addressError;
		}
		if(options && options.reconnectMs !== undefined) this.serialReconnectTime = read.reconnectMs;
		if(this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}
		this._replaceReason = 'retarget';
		this.setupSerial();
	}
	// Drops the link if it is up and re-establishes it after serialReconnectTime. On a link that
	// is already down this only makes sure one retry is pending. After close() it does nothing:
	// the link stays closed until setupSerial() is called.
	reconnect(){
		if(this._closing) return;
		var wasUp = this._available;
		if(wasUp){
			this._discard(this.serial);
			this._available = false;
		}
		this._schedule();
		this._setStatus('disconnected', wasUp ? 'reconnect' : 'starting');
	}
	// Schedules one attempt to open the port, unless one is already pending.
	_schedule(){
		var obj = this;
		if(this.tout !== null) return;
		this.tout = setTimeout(function() {
			obj.tout = null;
			if(!obj._available && !obj._closing){
				// Never throw from here: nothing could catch it. With no usable path or baud rate
				// the transport reports it and goes idle until setupSerial(), retarget() or
				// reconnect() is called again.
				var err = obj._addressError();
				if(err){
					// A port still opening must not bring a stopped transport up later.
					obj._discard(obj.serial);
					obj._setStatus('stopped', 'no_address');
					obj._emitter.emit('transport_error', err);
					return;
				}
				obj.setupSerial();
			}
		}, this.serialReconnectTime);
		this._notice('retry_scheduled', { delayMs: this.serialReconnectTime });
	}
	// Closes a port object this transport is done with. It is marked first, so the handlers
	// setupSerial() attached to it ignore whatever it still emits. A port that is still opening
	// cannot be closed yet; its 'open' handler closes it when it sees the mark. The callback is
	// held until the port is really down, which for a port caught opening or already closing is
	// later than this call.
	_discard(serial, cb){
		if(serial){
			serial._ncdDiscarded = true;
			if(serial.isOpen){
				serial._ncdBusy = true;
				whenDown(serial, cb);
				serial.close(() => down(serial));
				return;
			}
			if(serial._ncdBusy){
				whenDown(serial, cb);
				return;
			}
		}
		if(typeof cb == 'function') process.nextTick(cb);
	}
	// What is wrong with the path and baud rate, as an Error, or null when the port can be opened.
	_addressError(){
		var pathOk = typeof this.port == 'string' && this.port.trim() !== '';
		var baudOk = typeof this.baudRate == 'number' && Number.isFinite(this.baudRate) && this.baudRate > 0;
		if(pathOk && baudOk) return null;
		var err = new Error('NcdSerial: no usable port. path must be a non-empty string and baudRate a number above 0 (path: ' + String(this.port) + ', baudRate: ' + String(this.baudRate) + ')');
		err.code = 'ERR_NCD_NO_ADDRESS';
		return err;
	}
	setupSerial(){
		var obj = this;
		// Checked before anything is touched, so a refused call leaves a port that is open alone.
		var addressError = this._addressError();
		if(addressError) throw addressError;
		obj._closing = false;
		// What comms_status will say once the new port is opening: a link that was up was replaced
		// (or retargeted); anything else is a start.
		var reason = this._status == 'connected' ? (this._replaceReason || 'replaced') : 'starting';
		this._replaceReason = null;

		this._discard(this.serial);
		// A link that was up is gone from here on; the replacement is not up until it opens.
		this._available = false;
		// Every handler below checks that this port object is still the one in use. One that has
		// been replaced or discarded can still emit, and must not be taken for the live link.
		var serial = this.serial = new SerialPort({
			path: this.port,
			baudRate: this.baudRate,
			autoOpen: false
		});
		function stale(){ return obj.serial !== serial || serial._ncdDiscarded === true; }

		this.serial.on('error', function(err) {
			// An error from a port this transport is done with is not a failure of the link, only
			// worth a note.
			if(stale() || obj._closing){
				obj._notice('stale_error', { error: err });
				return;
			}
			obj._emitter.emit('transport_error', err);
		});
		this.serial.on('open',function() {
			if(stale()){
				// close() or a replacement arrived while this port was still opening.
				serial.close(() => down(serial));
				return;
			}
			serial._ncdBusy = false;
			obj._closing = false;
			obj._available = true;
			if (obj.tout) { clearTimeout(obj.tout); obj.tout = null; }
			obj._setStatus('connected', 'opened');
		});
		this.serial.on('data',function(d) {
			if(stale()) return;
			deliver(obj._emitter, d);
		});
		// Any close of the current port that this transport did not ask for is a drop, whether or
		// not it carried an error. serialport attaches one to a real disconnect; a close without
		// one means something else closed the port, and it is just as gone.
		this.serial.on('close', function(err){
			if(stale() || obj._closing) return;
			obj._available = false;
			if(err){
				obj._emitter.emit('transport_error', err);
				// A listener may have called close() or setupSerial() itself; then leave it be.
				if(stale() || obj._closing) return;
			}
			obj._setStatus('disconnected', 'dropped');
			// And the same again.
			if(stale() || obj._closing) return;
			// An unexpected drop: try to reopen at once. If that fails, the open callback
			// below takes over and retries every serialReconnectTime. This runs inside an
			// event handler, so it must not throw.
			var addressError = obj._addressError();
			if(addressError){
				obj._setStatus('stopped', 'no_address');
				obj._emitter.emit('transport_error', addressError);
				return;
			}
			obj.setupSerial();
		});
		// Busy from here until the open has succeeded or failed: see _discard().
		serial._ncdBusy = true;
		this.serial.open((err) => {
			if(err){
				down(serial);
				if(stale() || obj._closing) return;
				markBusy(err);
				obj._emitter.emit('transport_error', err);
				// A listener may have called close() or setupSerial() itself; then leave it be.
				if(stale() || obj._closing) return;
				obj._schedule();
			}
		});
		this._setStatus('disconnected', reason);
	}
	// The serial ports present on this machine, as serialport reports them. Resolves with an
	// array of {path, manufacturer, serialNumber, ...}.
	static list(){
		return SerialPort.list();
	}
	// True while the serial port is open. Read-only; _available is the field behind it and is kept
	// for existing consumers.
	get available(){ return this._available; }
	on(a,b){ this._emitter.on(a,b); }
	removeListener(a,b){ this._emitter.removeListener(a,b); }
	// Stops: cancels any pending retry and closes the port, whether it is open or still opening.
	// The link stays closed until setupSerial() is called. The callback, if given, is called once
	// the port is down.
	close(cb){
		this._closing = true;
		if(this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}
		this._discard(this.serial, cb);
		this._available = false;
		this._setStatus('stopped', 'closed');
	}
	// Nothing is queued: a write on a closed link fails at once. Returns false and, if a callback
	// was given, calls it on the next tick with an error whose code is ERR_NCD_NOT_CONNECTED.
	write(m,cb){
		if(!this._available){
			return notConnected('NcdSerial: the serial port is not open', cb);
		}
		this.serial.write(m, cb);
		return true;
	}
};
// A port object is busy while an open or a close is in flight. Callbacks waiting for it to be down
// are kept on the object and called by down().
function whenDown(serial, cb){
	if(typeof cb != 'function') return;
	if(!serial._ncdWaiters) serial._ncdWaiters = [];
	serial._ncdWaiters.push(cb);
}
function down(serial){
	serial._ncdBusy = false;
	var waiters = serial._ncdWaiters || [];
	serial._ncdWaiters = [];
	waiters.forEach((cb) => cb());
}
// serialport reports a failed open with a message and no code. The one case worth telling apart
// in code is a port another process has open and locked, which on Linux and macOS reads
// "Error Resource temporarily unavailable Cannot lock port". That error is given the code
// ERR_NCD_PORT_BUSY. The lock is advisory: only a process that takes it, as serialport does, is
// seen. On Windows a held port reads "Access denied", the same as a permission problem, and gets
// no code.
function markBusy(err){
	if(err && err.code === undefined && /Cannot lock port/.test(String(err.message))) err.code = 'ERR_NCD_PORT_BUSY';
}
// Hands a received chunk to the listeners one byte at a time. A listener that throws must not cost
// the bytes after it: the whole chunk is delivered, and the first error is thrown afterwards, where
// it surfaces as it always did.
function deliver(emitter, d){
	var failed = false, first;
	for(var z=0; z<d.length; z++){
		try{
			emitter.emit('data', d[z]);
		}catch(err){
			if(!failed){ failed = true; first = err; }
		}
	}
	if(failed) throw first;
}
function notConnected(message, cb){
	var err = new Error(message);
	err.code = 'ERR_NCD_NOT_CONNECTED';
	if(typeof cb == 'function') process.nextTick(cb, err);
	return false;
}
