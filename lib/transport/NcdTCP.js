const events = require("events");
const net = require("net");
const readOptions = require("./options.js");

// The longest delay a Node timer takes. Anything longer is run after 1 ms instead.
const TIMER_MAX = 2147483647;
const OPTIONS = {
	// Milliseconds to wait before re-dialling after a drop or a reconnect().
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
	// anything is touched, so a refused call leaves the current link as it was. A link that was up
	// is reported as disconnected with the reason 'retarget'. Listeners and an attached parser
	// stay. Works after close() too.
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
	// already down this only makes sure one re-dial is pending. After close() it does nothing: the
	// link stays closed until setupClient() is called.
	reconnect(){
		if(this._closing) return;
		var wasUp = this._available;
		if(wasUp){
			this._discard(this.client);
			this._available = false;
		}
		this._schedule();
		this._setStatus('disconnected', wasUp ? 'reconnect' : 'starting');
	}
	// Schedules one re-dial, unless one is already pending.
	_schedule(){
		var obj = this;
		if(this.tout !== null) return;
		this.tout = setTimeout(function() {
			obj.tout = null;
			if(!obj._available && !obj._closing){
				// Never throw from here: nothing could catch it. With no usable address the
				// transport reports it and goes idle until setupClient(), retarget() or
				// reconnect() is called again.
				var err = obj._addressError();
				if(err){
					// A dial still in flight must not bring a stopped transport up later.
					obj._discard(obj.client);
					obj._setStatus('stopped', 'no_address');
					obj._emitter.emit('transport_error', err);
					return;
				}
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
		// What comms_status will say once the new socket is on its way: a link that was up was
		// replaced (or retargeted, or timed out); anything else is a start.
		var reason = this._status == 'connected' ? (this._replaceReason || 'replaced') : 'starting';
		this._replaceReason = null;
		this._discard(this.client);
		// A link that was up is gone from here on; the replacement is not up until it connects.
		this._available = false;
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
			obj._emitter.emit('transport_error', err);
		});
		this.client.on('connect', () => {
			if(stale()) return;
			obj._closing = false;
			obj._available = true;
			if(obj.tout){
				clearTimeout(obj.tout);
				obj.tout = null;
			}
			obj._setStatus('connected', 'opened');
		});
		this.client.on('data',function(d) {
			if(stale()) return;
			deliver(obj._emitter, d);
		});
		// Any close of the current socket that close() did not ask for is a drop, whether or not it
		// carried an error: a modem that closes its end cleanly is just as gone.
		this.client.on('close', function(){
			if(stale() || obj._closing) return;
			// A dial that failed closes its socket too; the status is already 'disconnected' then,
			// and the failure was reported by transport_error.
			var wasUp = obj._available;
			obj._available = false;
			if(wasUp) obj._setStatus('disconnected', 'dropped');
			// A listener may have called close() or setupClient() itself; then leave it be.
			if(stale() || obj._closing) return;
			obj._schedule();
		});

		// A dial that has neither connected nor failed after connectTimeoutMs is reported and its
		// socket destroyed. The 'close' that follows schedules the next attempt as for any failed dial.
		var dial = null;
		if(this.connectTimeoutMs){
			dial = setTimeout(() => {
				dial = null;
				if(stale() || obj._closing || obj._available) return;
				var err = new Error('NcdTCP: no connection to ' + obj.host + ':' + obj.port + ' within ' + obj.connectTimeoutMs + ' ms');
				err.code = 'ERR_NCD_CONNECT_TIMEOUT';
				obj._emitter.emit('transport_error', err);
				// A listener may have called close() or setupClient() itself; then leave it be.
				if(stale() || obj._closing) return;
				client.destroy();
			}, this.connectTimeoutMs);
			var settled = () => { if(dial !== null){ clearTimeout(dial); dial = null; } };
			client.once('connect', settled);
			client.once('close', settled);
		}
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
				if(!obj._available) return;
				obj._notice('inactivity_timeout', { seconds: obj.inactive_timeout });
				// A listener may have called close() or setupClient() itself; then leave it be.
				if(stale() || obj._closing) return;
				var addressError = obj._addressError();
				if(addressError){
					obj._discard(client);
					obj._available = false;
					obj._setStatus('stopped', 'no_address');
					obj._emitter.emit('transport_error', addressError);
					return;
				}
				obj._replaceReason = 'inactivity';
				obj.setupClient();
			});
		}

		this._setStatus('disconnected', reason);

		// TODO forcing a write of empty byte improves reactivity on at least macOS, but still not extremely fast and the method doesn't make a lot of sense.
		// Look to implement in future after additional testing if required.
		// The tcp keepalive interval in nodejs is set via the OS layer interaction following library may allow for this, but may not be worth incompatiblilities
		// https://www.npmjs.com/package/net-keepalive
	}
	// True while the socket is connected. Read-only; _available is the field behind it and is kept
	// for existing consumers.
	get available(){ return this._available; }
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
		this._available = false;
		this._setStatus('stopped', 'closed');
	}
	// Nothing is queued and no reconnect is triggered: a write on a closed link fails at once.
	// Returns false and, if a callback was given, calls it on the next tick with an error whose
	// code is ERR_NCD_NOT_CONNECTED.
	write(m,cb){
		if(!this._available){
			return notConnected('NcdTCP: the socket is not connected', cb);
		}
		if(m.constructor == Array) m = Buffer.from(m);
		this.client.write(m, cb);
		return true;
	}
};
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
