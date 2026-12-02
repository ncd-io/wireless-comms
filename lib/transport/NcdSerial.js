const events = require("events");
const { performance } = require('perf_hooks');
const { SerialPort } = require('serialport');
const readOptions = require("./options.js");
const { emitEach, deliver, plainError, notConnected, SETTLE_MS } = require("./emit.js");

// The longest delay a Node timer takes. Anything longer is run after 1 ms instead.
const TIMER_MAX = 2147483647;
const OPTIONS = {
	// Milliseconds to wait between attempts to reopen the port.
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
		this._closing = false;
		this._state = 'init';
		this._reason = null;
		this._stateSince = Date.now();
		this._error = null;
		this._replaceReason = null;
		// When the port last opened, on performance.now(): see drop() in setupSerial().
		this._upAt = 0;
		// The pause between the close of a port being replaced and the next open.
		this._settleMs = SETTLE_MS;
		this._fromRetry = false;
	}
	// The link as comms_status last described it: a fresh object each time.
	// state is 'init' (constructed, never started), 'disconnected' (down, and this transport is
	// working to bring it up), 'connected', or 'stopped' (down, and nothing happens until the
	// consumer calls something). reason is why, stateSince when the state was entered, error the
	// last failure in this state as {code, message} or null, target the address in use.
	get status(){
		return {
			state: this._state,
			reason: this._reason,
			stateSince: this._stateSince,
			error: this._error ? { code: this._error.code, message: this._error.message } : null,
			target: { path: this.port, baudRate: this.baudRate }
		};
	}
	// A change of state or of reason, with the failure that caused it if there was one.
	// stateSince follows the state only.
	_change(state, reason, error){
		// close() has the last word until the consumer starts the transport again.
		if(this._closing && state != 'stopped') return;
		if(this._state !== state){
			this._state = state;
			this._stateSince = Date.now();
		}
		// A stopped transport retries nothing.
		if(state == 'stopped' && this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}
		this._reason = reason;
		this._error = error || null;
		this._emitStatus();
	}
	// A failure that changes neither: an attempt that failed while the link was already down.
	_fail(err, fallback){
		this._error = plainError(err, fallback);
		this._emitStatus();
	}
	// Every emit is the whole description, the same object the status getter returns. Nothing in
	// it says whether this emit is a change or a failed attempt: a failed attempt is an emit with
	// an error whose state is the one the listener saw last.
	_emitStatus(){
		emitEach(this._emitter, 'comms_status', this.status);
	}
	// Narration for a log: things that are neither a change of state nor a failure.
	_notice(notice, details){
		emitEach(this._emitter, 'transport_comms_notice', Object.assign({ notice: notice }, details));
	}
	// Points this transport at another port, or the same port at another baud rate, and opens it at
	// once. Takes what the constructor takes; an option left out keeps the value it has. Everything
	// is checked before anything is touched, so a refused call leaves the current link as it was.
	// Whatever the state was, the link is reported as disconnected with the reason 'retarget' and
	// the new target. Listeners and an attached parser stay. Works after close() too.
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
	// Drops the link if it is up and re-establishes it: the port is closed and, once it is down
	// and _settleMs have passed, opened again. If that open fails the usual retries follow. On a
	// link that is already down this only makes sure one retry is pending, and reports nothing:
	// the reason the link went down stays. After close() it does nothing: the link stays closed
	// until setupSerial() is called.
	reconnect(){
		if(this._closing) return;
		if(this._state == 'connected'){
			// This must not throw: with no usable path the transport stops, as a drop would.
			var addressError = this._addressError();
			if(addressError){
				this._discard(this.serial);
				this._change('stopped', 'no_address', plainError(addressError));
				return;
			}
			this._replaceReason = 'reconnect';
			this.setupSerial();
			return;
		}
		var serial = this.serial;
		if(this._state != 'disconnected') this._change('disconnected', 'starting');
		// A listener may have called close() or setupSerial() itself; then leave it be.
		if(this._closing || this.serial !== serial) return;
		// An open in flight is the attempt: its outcome is reported and followed by a retry.
		if(this._opening()) return;
		this._schedule();
	}
	// True while the current port object is waiting to open or opening.
	_opening(){
		return !!this.serial && this.serial._ncdDiscarded !== true && this.serial._ncdBusy === true;
	}
	// Schedules one attempt to open the port, unless one is already pending.
	_schedule(){
		var obj = this;
		if(this.tout !== null) return;
		this.tout = setTimeout(function() {
			obj.tout = null;
			if(obj._state == 'disconnected' && !obj._closing){
				// Never throw from here: nothing could catch it. With no usable path or baud rate
				// the transport reports it and goes idle until setupSerial(), retarget() or
				// reconnect() is called again.
				var err = obj._addressError();
				if(err){
					// A port still opening must not bring a stopped transport up later.
					obj._discard(obj.serial);
					obj._change('stopped', 'no_address', plainError(err));
					return;
				}
				// An open still in flight is left to finish.
				if(obj._opening()) return;
				// The wait before this attempt has been served: reconnectMs.
				obj._fromRetry = true;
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
				whenDown(serial, cb);
				closeThenDown(serial, this.serialReconnectTime);
				return;
			}
			// serialport may be closing the port itself, as it does when a write fails. isOpen
			// already reads false then, but the device is held until that close finishes.
			if(serial.closing && !serial._ncdBusy && !serial._ncdWaited) waitForOwnClose(serial, this.serialReconnectTime);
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
		// What comms_status will say once the new port is opening: see the end of this method.
		var was = this._state;
		var replaceReason = this._replaceReason;
		this._replaceReason = null;
		// This call is the attempt: a retry scheduled earlier would only replace it.
		if(this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}

		// A retry follows a wait of reconnectMs. Any other call may be replacing a port that is
		// open or has only just gone down, and the open then waits a moment: see the end.
		var fromRetry = this._fromRetry === true;
		this._fromRetry = false;
		var old = this.serial;
		this._discard(old);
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
			// On a port that was open this is the drop. serialport fails the stream and closes
			// the port on a write error, and the 'close' events that follow arrive in an order
			// that depends on the binding; they come from a port already discarded.
			if(obj._state == 'connected'){
				drop(err);
				return;
			}
			obj._fail(err, 'ERR_NCD_OPEN_FAILED');
		});
		// The link that was up is gone: one report, with the error if there was one, then an
		// attempt to reopen. A link that had been up for serialReconnectTime is reopened at
		// once; if that fails, the open callback below takes over and retries every
		// serialReconnectTime. A link that dropped sooner waits serialReconnectTime like any
		// failed attempt: a port that opens and drops straight away would otherwise be reopened
		// without pause, for as long as it keeps doing so. The time up is measured on
		// performance.now(), which does not jump when the wall clock is set. This runs inside an
		// event handler, so it must not throw.
		function drop(err){
			var shortLived = performance.now() - obj._upAt < obj.serialReconnectTime;
			obj._discard(serial);
			obj._change('disconnected', 'dropped', err ? plainError(err, 'ERR_NCD_LINK_ERROR') : null);
			// A listener may have called close() or setupSerial() itself; then leave it be.
			if(obj.serial !== serial || obj._closing) return;
			if(shortLived){
				// The retry replaces this port, and waits for it to be down if it still is not.
				obj._schedule();
				return;
			}
			// Reopen at once, unless the old port is still on its way down: an open that
			// overtakes the close finds the device locked and costs a whole serialReconnectTime.
			if(serial._ncdBusy) whenDown(serial, reopen);
			else reopen();
		}
		function reopen(){
			// Something else may have taken over while the old port was closing.
			if(obj.serial !== serial || obj._closing) return;
			var addressError = obj._addressError();
			if(addressError){
				obj._change('stopped', 'no_address', plainError(addressError));
				return;
			}
			obj.setupSerial();
		}
		this.serial.on('open',function() {
			if(stale()){
				// close() or a replacement arrived while this port was still opening.
				closeThenDown(serial, obj.serialReconnectTime);
				return;
			}
			serial._ncdBusy = false;
			obj._closing = false;
			if (obj.tout) { clearTimeout(obj.tout); obj.tout = null; }
			obj._upAt = performance.now();
			obj._change('connected', 'opened');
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
			if(obj._state == 'connected'){
				drop(err || null);
				return;
			}
			// Not expected: the current port closing while the link is not up. Make sure a
			// retry is pending.
			obj._schedule();
		});
		// Busy from here until the open has succeeded or failed: see _discard().
		serial._ncdBusy = true;
		function open(){
			// close() or a replacement arrived before this port was opened: it never will be.
			if(serial._ncdDiscarded){
				down(serial);
				return;
			}
			serial.open((err) => {
				if(err){
					down(serial);
					if(stale() || obj._closing) return;
					markBusy(err);
					obj._fail(err, 'ERR_NCD_OPEN_FAILED');
					// A listener may have called close() or setupSerial() itself; then leave it be.
					if(stale() || obj._closing) return;
					obj._schedule();
				}
			});
		}
		// The port this one replaces may still be closing, or opening only to be closed. Opening
		// before it has let go of the device finds the device locked and costs a whole
		// serialReconnectTime, so the open waits for it. Then it waits _settleMs more, as NcdTCP
		// does, for the device to be ready to be opened again.
		var settleMs = fromRetry ? 0 : this._settleMs;
		function settled(){
			if(settleMs > 0) setTimeout(open, settleMs);
			else open();
		}
		if(old && old._ncdBusy) whenDown(old, settled);
		else if(old) settled();
		else open();
		// retarget() is always reported, with the new target. Otherwise a link that was up was
		// replaced, and a transport that was not started is starting. One that was already down
		// and trying stays as it was reported: the reason it went down is kept.
		if(replaceReason == 'retarget') this._change('disconnected', 'retarget');
		else if(was == 'connected') this._change('disconnected', replaceReason || 'replaced');
		else if(was != 'disconnected') this._change('disconnected', 'starting');
	}
	// The serial ports present on this machine, as serialport reports them. Resolves with an
	// array of {path, manufacturer, serialNumber, ...}.
	static list(){
		return SerialPort.list();
	}
	// True while the serial port is open. Both names are read from the state, so they cannot
	// disagree with it, and neither can be written: an assignment throws in strict code.
	get available(){ return this._state == 'connected'; }
	get _available(){ return this._state == 'connected'; }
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
		// Closing again reports nothing. Closing a transport stopped for no address does: it is
		// closed now, and reconnect() no longer starts it.
		if(this._state == 'stopped' && this._reason == 'closed') return;
		this._change('stopped', 'closed');
	}
	// Nothing is queued: a write on a closed link fails at once. Returns false and, if a callback
	// was given, calls it on the next tick with an error whose code is ERR_NCD_NOT_CONNECTED.
	write(m,cb){
		if(this._state != 'connected'){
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
// Closes a port this transport is done with and marks it down when the close has finished. A close
// that never calls back is given up on after `giveUpMs`, so nothing waiting for the port (a
// reopen, a close(cb) callback) is held for good.
function closeThenDown(serial, giveUpMs){
	// Waited for here, so not again by waitForOwnClose() should it still read as closing.
	serial._ncdWaited = true;
	serial._ncdBusy = true;
	var timer = setTimeout(() => down(serial), giveUpMs);
	if(timer.unref) timer.unref();
	serial.close(() => {
		clearTimeout(timer);
		down(serial);
	});
}
// Marks a port that serialport is closing by itself as busy until that close has finished. The
// port emits 'close' twice on the way: once when the failed stream is destroyed, while `closing`
// is still set, and once when the device is released. If the close fails it emits 'error'. Should
// neither come, the port is taken to be down after `giveUpMs`, so a reopen is never held for good.
function waitForOwnClose(serial, giveUpMs){
	// Once only: a port given up on is not waited for again.
	serial._ncdWaited = true;
	serial._ncdBusy = true;
	var timer = setTimeout(finish, giveUpMs);
	if(timer.unref) timer.unref();
	function check(){ if(!serial.closing) finish(); }
	function finish(){
		clearTimeout(timer);
		serial.removeListener('close', check);
		serial.removeListener('error', check);
		down(serial);
	}
	serial.on('close', check);
	serial.on('error', check);
}
// serialport reports a failed open with a message and no code. The one case worth telling apart
// in code is a port another process has open and locked, which on Linux and macOS reads
// "Error Resource temporarily unavailable Cannot lock port". That error is given the code
// ERR_NCD_PORT_BUSY. The lock is advisory: only a process that takes it, as serialport does, is
// seen. On Windows a held port reads "Access denied", the same as a permission problem, and gets
// the code of any other failed open, ERR_NCD_OPEN_FAILED.
function markBusy(err){
	if(err && err.code === undefined && /Cannot lock port/.test(String(err.message))) err.code = 'ERR_NCD_PORT_BUSY';
}
