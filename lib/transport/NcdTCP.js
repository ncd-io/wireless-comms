const events = require("events");
const net = require("net");
const { performance } = require('perf_hooks');
const readOptions = require("./options.js");
const { emitEach, deliver, plainError, notConnected } = require("./emit.js");

// The longest delay a Node timer takes. Anything longer is run after 1 ms instead.
const TIMER_MAX = 2147483647;
const OPTIONS = {
	// Milliseconds to wait between attempts to re-dial, and before a reconnect() re-dials.
	reconnectMs: { default: 5000, type: 'number', positive: true, max: TIMER_MAX },
	// Seconds without traffic after which the socket is closed and re-dialled. 0 or false: never.
	// The largest value is the longest delay a Node timer takes, in seconds.
	inactivityTimeoutSec: { default: 900, type: 'number', falseIsZero: true, max: Math.floor(TIMER_MAX / 1000) },
	// Milliseconds a dial may take before it is given up and reported. Without this a host that
	// answers nothing fails only when the operating system gives up, which can be minutes.
	// 0: leave it to the operating system.
	connectTimeoutMs: { default: 5000, type: 'number', max: TIMER_MAX },
	// TCP keepalive, and the idle time in milliseconds before the first probe. 0 leaves the delay
	// to the operating system. The interval between probes and their count are always the
	// operating system's; Node does not expose them.
	keepAlive: { default: true, type: 'boolean' },
	keepAliveInitialDelayMs: { default: 0, type: 'number' }
};

module.exports = class NcdTCP{
	constructor(host, port, options, ...extra){
		options = readOptions('NcdTCP', '(host, port, options)', options, extra, OPTIONS);
		this.port = port;
		this.host = host;
		this._emitter = new events.EventEmitter();
		this.tout = null;
		this._applyOptions(options, Object.keys(OPTIONS));
		this._closing = false;
		this._state = 'init';
		this._reason = null;
		this._stateSince = Date.now();
		this._error = null;
		this._replaceReason = null;
		// When the socket last connected, on performance.now(): see drop() in setupClient().
		this._upAt = 0;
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
			target: { host: this.host, port: this.port }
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
	// Copies the named options, already checked by readOptions(), onto the fields that hold them.
	_applyOptions(options, names){
		var fields = {
			reconnectMs: 'tcpReconnectTime',
			inactivityTimeoutSec: 'inactive_timeout',
			connectTimeoutMs: 'connectTimeoutMs',
			keepAlive: 'keepAlive',
			keepAliveInitialDelayMs: 'keepAliveInitialDelay'
		};
		for(var name of names) this[fields[name]] = options[name];
	}
	// Points this transport at another address and connects to it at once. Takes what the
	// constructor takes; an option left out keeps the value it has. Everything is checked before
	// anything is touched, so a refused call leaves the current link as it was. Whatever the state
	// was, the link is reported as disconnected with the reason 'retarget' and the new target.
	// Listeners and an attached parser stay. Works after close() too.
	retarget(host, port, options, ...extra){
		var read = readOptions('NcdTCP', 'retarget(host, port, options)', options, extra, OPTIONS);
		var was = { host: this.host, port: this.port };
		this.host = host;
		this.port = port;
		var addressError = this._addressError();
		if(addressError){
			this.host = was.host;
			this.port = was.port;
			throw addressError;
		}
		this._applyOptions(read, Object.keys(options || {}).filter((name) => options[name] !== undefined));
		if(this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}
		this._replaceReason = 'retarget';
		this.setupClient();
	}
	// Drops the link if it is up and re-establishes it after tcpReconnectTime. On a link that is
	// already down this only makes sure one re-dial is pending, and reports nothing: the reason
	// the link went down stays. After close() it does nothing: the link stays closed until
	// setupClient() is called.
	reconnect(){
		if(this._closing) return;
		var client = this.client;
		var wasUp = this._state == 'connected';
		if(wasUp) this._discard(client);
		if(this._state != 'disconnected') this._change('disconnected', wasUp ? 'reconnect' : 'starting');
		// A listener may have called close() or setupClient() itself; then leave it be.
		if(this._closing || this.client !== client) return;
		// A dial in flight is the attempt: its outcome is reported and followed by a retry.
		// Scheduling another here would replace it before it could report, and a consumer that
		// asks often enough during an outage would never be told why the link is down.
		if(this._dialling()) return;
		this._schedule();
	}
	// True while the current socket is dialling and has neither connected nor failed.
	_dialling(){
		return !!this.client && this.client._ncdDialling === true && this.client._ncdDiscarded !== true;
	}
	// Schedules one re-dial, unless one is already pending.
	_schedule(){
		var obj = this;
		if(this.tout !== null) return;
		this.tout = setTimeout(function() {
			obj.tout = null;
			if(obj._state == 'disconnected' && !obj._closing){
				// Never throw from here: nothing could catch it. With no usable address the
				// transport reports it and goes idle until setupClient(), retarget() or
				// reconnect() is called again.
				var err = obj._addressError();
				if(err){
					// A dial still in flight must not bring a stopped transport up later.
					obj._discard(obj.client);
					obj._change('stopped', 'no_address', plainError(err));
					return;
				}
				// A dial still in flight is left to finish or to time out.
				if(obj._dialling()) return;
				obj.setupClient();
			}
		}, this.tcpReconnectTime);
		this._notice('retry_scheduled', { delayMs: this.tcpReconnectTime });
	}
	// Destroys a socket this transport is done with. It is marked first, so the handlers
	// setupClient() attached to it ignore whatever it still emits.
	_discard(client){
		if(!client) return;
		client._ncdDiscarded = true;
		client.destroy();
	}
	// What is wrong with host and port, as an Error, or null when they can be dialled. Node would
	// accept a missing host and dial localhost; this does not.
	_addressError(){
		var port = typeof this.port == 'string' && this.port.trim() !== '' ? Number(this.port) : this.port;
		var hostOk = typeof this.host == 'string' && this.host.trim() !== '';
		var portOk = typeof port == 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
		if(hostOk && portOk) return null;
		var err = new Error('NcdTCP: no usable address. host must be a non-empty string and port a whole number from 1 to 65535 (host: ' + String(this.host) + ', port: ' + String(this.port) + ')');
		err.code = 'ERR_NCD_NO_ADDRESS';
		return err;
	}
	setupClient(){
		var obj = this;
		// Checked before anything is touched, so a refused call leaves a link that is up alone.
		var addressError = this._addressError();
		if(addressError) throw addressError;
		obj._closing = false;
		// What comms_status will say once the new socket is on its way: see the end of this method.
		var was = this._state;
		var replaceReason = this._replaceReason;
		this._replaceReason = null;
		// This call is the attempt: a retry scheduled earlier would only replace it.
		if(this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}
		this._discard(this.client);
		// Every handler below checks that this socket is still the one in use. A socket that has
		// been replaced or discarded still emits 'close', and must not be taken for a drop.
		var client = this.client = new net.Socket();
		function stale(){ return obj.client !== client || client._ncdDiscarded === true; }
		this.client.setNoDelay();

		this.client.on('error', (err) => {
			// A failed dial arrives here, and so does an error on a link that was up. An error from
			// a socket this transport is done with is not a failure of the link, only worth a note.
			if(stale() || obj._closing){
				obj._notice('stale_error', { error: err });
				return;
			}
			// On a link that was up this is the drop: the 'close' that follows comes from a
			// socket already discarded. Waiting for it would leave a gap in which the link
			// reads as up and a write is accepted and then fails.
			if(obj._state == 'connected'){
				drop(err);
				return;
			}
			obj._fail(err, 'ERR_NCD_OPEN_FAILED');
		});
		// The link that was up is gone: one report, with the error if there was one, then an
		// attempt to bring it back, as NcdSerial does. A link that had been up for
		// tcpReconnectTime is re-dialled at once; if that fails, the usual retries follow every
		// tcpReconnectTime. A link that dropped sooner waits tcpReconnectTime like any failed
		// attempt: a host that accepts and then closes every connection would otherwise be
		// dialled without pause. The time up is measured on performance.now(), which does not
		// jump when the wall clock is set. This runs inside an event handler, so it must not throw.
		function drop(err){
			var shortLived = performance.now() - obj._upAt < obj.tcpReconnectTime;
			obj._discard(client);
			obj._change('disconnected', 'dropped', err ? plainError(err, 'ERR_NCD_LINK_ERROR') : null);
			// A listener may have called close() or setupClient() itself; then leave it be.
			if(obj.client !== client || obj._closing) return;
			if(shortLived){
				obj._schedule();
				return;
			}
			var addressError = obj._addressError();
			if(addressError){
				obj._change('stopped', 'no_address', plainError(addressError));
				return;
			}
			obj.setupClient();
		}
		this.client.on('connect', () => {
			if(stale()) return;
			obj._closing = false;
			if(obj.tout){
				clearTimeout(obj.tout);
				obj.tout = null;
			}
			obj._upAt = performance.now();
			obj._change('connected', 'opened');
		});
		this.client.on('data',function(d) {
			if(stale()) return;
			deliver(obj._emitter, d);
		});
		// Any close of the current socket that close() did not ask for is a drop, whether or not it
		// carried an error: a modem that closes its end cleanly is just as gone.
		this.client.on('close', function(){
			if(stale() || obj._closing) return;
			if(obj._state == 'connected'){
				drop(null);
				return;
			}
			// A dial that failed closes its socket too; the state is already 'disconnected' then,
			// and the failure was reported from the 'error' handler or the dial timeout.
			obj._schedule();
		});

		// A dial that has neither connected nor failed after connectTimeoutMs is reported and its
		// socket destroyed. The 'close' that follows schedules the next attempt as for any failed dial.
		var dial = null;
		if(this.connectTimeoutMs){
			dial = setTimeout(() => {
				dial = null;
				if(stale() || obj._closing || obj._state == 'connected') return;
				var err = new Error('NcdTCP: no connection to ' + obj.host + ':' + obj.port + ' within ' + obj.connectTimeoutMs + ' ms');
				err.code = 'ERR_NCD_CONNECT_TIMEOUT';
				obj._fail(err);
				// A listener may have called close() or setupClient() itself; then leave it be.
				if(stale() || obj._closing) return;
				client.destroy();
			}, this.connectTimeoutMs);
			var settled = () => { if(dial !== null){ clearTimeout(dial); dial = null; } };
			client.once('connect', settled);
			client.once('close', settled);
		}
		client._ncdDialling = true;
		var dialled = () => { client._ncdDialling = false; };
		client.once('connect', dialled);
		client.once('close', dialled);
		this.client.connect(this.port, this.host);
		this.client.setKeepAlive(this.keepAlive, this.keepAliveInitialDelay);
		if(this.inactive_timeout){
			this.client.setTimeout(Math.ceil(this.inactive_timeout*1000));
			this.client.on('timeout', () => {
				if(stale() || obj._closing) return;
				// A link that is up and has gone quiet is replaced at once: waiting reconnectMs
				// here would be a gap in which sends fail for no reason. If the host is gone the
				// new dial fails and the usual retries follow. A dial still in flight is left to
				// finish or to its own timeout (connectTimeoutMs): scheduling a re-dial here would
				// discard it before that timeout could report, and with an inactivity timeout
				// shorter than the dial timeout no failure would ever be reported. This runs
				// inside an event handler, so it must not throw.
				if(obj._state != 'connected') return;
				obj._notice('inactivity_timeout', { seconds: obj.inactive_timeout });
				// A listener may have called close() or setupClient() itself; then leave it be.
				if(stale() || obj._closing) return;
				var addressError = obj._addressError();
				if(addressError){
					obj._discard(client);
					obj._change('stopped', 'no_address', plainError(addressError));
					return;
				}
				obj._replaceReason = 'inactivity';
				obj.setupClient();
			});
		}

		// retarget() is always reported, with the new target. Otherwise a link that was up was
		// replaced (or timed out), and a transport that was not started is starting. One that was
		// already down and trying stays as it was reported: the reason it went down is kept.
		if(replaceReason == 'retarget') this._change('disconnected', 'retarget');
		else if(was == 'connected') this._change('disconnected', replaceReason || 'replaced');
		else if(was != 'disconnected') this._change('disconnected', 'starting');

		// TODO forcing a write of empty byte improves reactivity on at least macOS, but still not extremely fast and the method doesn't make a lot of sense.
		// Look to implement in future after additional testing if required.
		// The tcp keepalive interval in nodejs is set via the OS layer interaction following library may allow for this, but may not be worth incompatiblilities
		// https://www.npmjs.com/package/net-keepalive
	}
	// True while the socket is connected. Both names are read from the state, so they cannot
	// disagree with it, and neither can be written: an assignment throws in strict code.
	get available(){ return this._state == 'connected'; }
	get _available(){ return this._state == 'connected'; }
	on(a,b){ this._emitter.on(a,b); }
	removeListener(a,b){ this._emitter.removeListener(a,b); }
	// Stops: cancels any pending re-dial and destroys the socket, whether it is connected or
	// still dialling. The link stays closed until setupClient() is called. The callback, if given,
	// is called once the socket is down.
	close(cb){
		this._closing = true;
		if(this.tout){
			clearTimeout(this.tout);
			this.tout = null;
		}
		var client = this.client;
		if(typeof cb == 'function'){
			if(client && !client.destroyed) client.once('close', () => cb());
			else process.nextTick(cb);
		}
		this._discard(client);
		// Closing again reports nothing. Closing a transport stopped for no address does: it is
		// closed now, and reconnect() no longer starts it.
		if(this._state == 'stopped' && this._reason == 'closed') return;
		this._change('stopped', 'closed');
	}
	// Nothing is queued and no reconnect is triggered: a write on a closed link fails at once.
	// Returns false and, if a callback was given, calls it on the next tick with an error whose
	// code is ERR_NCD_NOT_CONNECTED.
	write(m,cb){
		if(this._state != 'connected'){
			return notConnected('NcdTCP: the socket is not connected', cb);
		}
		if(m.constructor == Array) m = Buffer.from(m);
		this.client.write(m, cb);
		return true;
	}
};
