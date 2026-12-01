const events = require("events");
const { performance } = require('perf_hooks');
const emitEach = require('../emitEach.js');
// How late the partial-frame timer may fire and still be believed: see _watchPartial().
const LATE_TIMER_MS = 100;
// The shortest legal value of the length field (frame type byte plus what follows it) for each
// frame type this parser decodes: the fixed fields of Digi's frame format, with every optional or
// variable field at its smallest. A frame type not listed has no minimum.
const MIN_LENGTH = {
	0x88: 5,  // local AT command response: id, command (2), status
	0x8A: 2,  // modem status
	0x8B: 7,  // extended transmit status: id, reserved (2), retries, delivery, discovery
	0x8D: 42, // route information: 9 header bytes, four 64-bit addresses
	0x8E: 18, // aggregate addressing update: reserved, new address, old address
	0x90: 12, // receive packet: address (8), reserved (2), options
	0x91: 18, // explicit receive indicator: as 0x90 plus endpoints (2), cluster (2), profile (2)
	0x92: 16, // I/O sample indicator, with no samples
	0x95: 32, // node identification indicator, with a 2-byte identifier string
	0x97: 15  // remote AT command response: id, address (8), reserved (2), command (2), status
};
class NcdDigiParser{
	constructor(transport){
		// The transport this parser reads from and writes to: an NcdSerial, an NcdTCP, or anything
		// with on(), write() and removeListener(). `serial` is the older name for the same object.
		this.transport = transport;
		this._emitter = new events.EventEmitter();
		// The parser's own signalling: 'close', and one 'digi-response:<frame id>' event per request
		// waiting for its response. Kept apart from _emitter so no consumer can listen to or fire them.
		this._internal = new events.EventEmitter();
		// Where the checked settings below are kept: see SETTINGS at the end of this file.
		this._settings = {};
		this.temp = [];
		this._idCount = 0;
		// The longest frame accepted, as its length field counts it (frame type through the last
		// data byte). A frame that states more is dropped as soon as its length is read. 0: no limit.
		this.maxFrameLength = 1024;
		// Bytes thrown away with no valid frame between them before the 'framing_lost' notice. 0: never.
		this.framingLostAfterBytes = 1024;
		// How long an unfinished frame may sit with no byte arriving before it is given up. 0: forever.
		this.partialFrameTimeoutMs = 1000;
		this._discarded = 0;
		this._framingLost = false;
		this._sawByte = false;
		this._partialTimer = null;
		// How long a request waits for its response, in milliseconds. Local: AT commands, which
		// the modem answers itself. Remote: anything that goes over the air (transmit requests,
		// explicit addressing, remote AT commands). send.withTimeout() overrides either per call.
		this.localTimeoutMs = 5000;
		this.remoteTimeoutMs = 5000;
		this.report_rssi = false;
		var that = this;
		function receive(d){
			that.dataIn(d);
		}
		this.transport.on('data', receive);
		// Detach from the transport, where the listener was registered. A transport without
		// removeListener() is reached through its emitter.
		this._internal.on('close', () => {
			var target = typeof that.transport.removeListener == 'function' ? that.transport : that.transport._emitter;
			if(that._partialTimer){
				clearTimeout(that._partialTimer);
				that._partialTimer = null;
			}
			if(target) target.removeListener('data', receive);
		});
		this.send = new outgoingFrame(this);
		this.frame = new incomingFrame(this);
		this.lastSent = [];
	}
	close(){
		this._internal.emit('close');
	}
	getId(){
		if(this._idCount == 255) this._idCount = 0;
		return ++this._idCount;
	}
	// Takes one received byte. A candidate frame that is rejected (impossible length, bad checksum,
	// went stale) gives up only its first byte: the rest is searched for the next start delimiter
	// and read again, so a real frame that began inside a false one is still delivered. This is
	// a loop, not recursion, and it ends: every rejection puts back fewer bytes than it took.
	dataIn(d){
		this._sawByte = true;
		var pending = [d];
		for(var i = 0; i < pending.length; i++){
			var rejected = this._byte(pending[i]);
			if(rejected){
				pending = this._salvage(rejected).concat(pending.slice(i + 1));
				i = -1;
			}
		}
		if(this.temp.length) this._watchPartial();
	}
	// The part of a rejected candidate worth reading again: from its next start delimiter on.
	_salvage(rejected){
		var at = rejected.indexOf(126, 1);
		this._lost(at == -1 ? rejected.length : at);
		return at == -1 ? [] : rejected.slice(at);
	}
	// Counts bytes thrown away since the last valid frame, and says so once when it is clear the
	// stream is not framing at all: a wrong baud rate, a modem not in API mode 1, a wrong device.
	_lost(bytes){
		this._discarded += bytes;
		if(this._framingLost || !this.framingLostAfterBytes || this._discarded < this.framingLostAfterBytes) return;
		this._framingLost = true;
		this._notice('framing_lost', {discarded: this._discarded});
	}
	// Returns the candidate's bytes when it is rejected, otherwise nothing.
	_byte(d){
		if(!this.temp.length && d != 126){
			this._lost(1);
			return;
		}
		//Add incoming byte to buffer
		this.temp.push(d);
		// With both length bytes in, refuse a length no real frame has, instead of waiting for
		// that many bytes. A stray 0x7E ahead of a frame reads as a length of 0x7E00.
		if(this.temp.length == 3 && this.maxFrameLength && msbLsb(this.temp[1], this.temp[2]) > this.maxFrameLength){
			return this._reject('frame_too_long');
		}
		// With the frame type in, refuse a length too short for that type to hold its fixed
		// fields. The decoders are never handed a frame they cannot read.
		if(this.temp.length == 4 && msbLsb(this.temp[1], this.temp[2]) < (MIN_LENGTH[this.temp[3]] || 0)){
			return this._reject('frame_too_short');
		}
		//A valid packet can be no less than 6 bytes (delimiter, lengthMSB, lengthLSB, frameType, [...frame data], checksum);
		if(this.temp.length < 6) return;

		//get the reported length and actual length of the frame
		var length = msbLsb(this.temp[1], this.temp[2]);
		var fLength = this.temp.length-4;

		//If the frame length is less than the actual length, we are still waiting for data
		if(length > fLength) return;

		//If the buffer is longer than it should be, send an overflow error
		if(length != fLength) return this._reject('frame_too_long');

		//If the checksum didn't match, emit an error
		if(this.checksum(this.temp.slice(3,-1)) != this.temp[this.temp.length-1]) return this._reject('checksum_mismatch');

		// A full packet with a matching checksum. The buffer is cleared before anything is emitted,
		// so a listener that throws cannot leave a finished frame in it.
		var bytes = this.temp;
		this.temp = [];
		var wasLost = this._framingLost;
		this._discarded = 0;
		this._framingLost = false;
		var frame = this.frame.parse(bytes);
		if(frame.mac) frame.mac = frame.mac.toLowerCase();
		if(wasLost) this._notice('framing_restored');
		// A frame with an ID is the response to a request: it goes to the request waiting for that
		// ID, on the internal emitter. Any other frame is emitted under its type name.
		// What a consumer listens to goes out through emitEach(): a listener that throws costs
		// neither the listeners after it nor the 'digi_frame' that follows, and its exception is
		// thrown again on the next tick.
		if(typeof frame.id != 'undefined') this._internal.emit('digi-response:'+frame.id, frame);
		else emitEach(this._emitter, frame.type, frame);
		//Send out the frame to everyone listening to a general call
		emitEach(this._emitter, 'digi_frame', frame);
	}
	// Everything the parser has to say about input it did not accept goes out as one event,
	// 'protocol_comms_notice', with an object: {notice: <what happened>, ...details}. None of it
	// stops the parser; it is there to be logged and looked at when something seems off.
	_notice(notice, details){
		emitEach(this._emitter, 'protocol_comms_notice', Object.assign({notice: notice}, details));
	}
	// Reports a rejected candidate and hands its bytes back.
	_reject(notice){
		var bytes = this.temp;
		this.temp = [];
		this._notice(notice, {data: bytes});
		return bytes;
	}
	// A candidate left unfinished with no byte arriving for partialFrameTimeoutMs is rejected like
	// any other, so a false one cannot hold up the frames that follow it. One timer runs while a
	// candidate is open and checks whether any byte arrived since it last looked, so the wait is
	// between one and two times partialFrameTimeoutMs.
	//
	// What the timer can see is bytes processed, not bytes arrived. When the process was blocked
	// past the timeout, Node runs the expired timer before it reads the input that is waiting,
	// and the rest of a good frame may be sitting unread. A timer that fires more than
	// LATE_TIMER_MS after it was due is taken as that case: the silence proves nothing, and the
	// candidate is watched for one more period. The time is taken from performance.now(), which
	// does not jump when the wall clock is set.
	_watchPartial(){
		if(this._partialTimer || !this.partialFrameTimeoutMs) return;
		var that = this;
		var due = performance.now() + this.partialFrameTimeoutMs;
		this._sawByte = false;
		this._partialTimer = setTimeout(function(){
			that._partialTimer = null;
			if(!that.temp.length) return;
			if(that._sawByte || performance.now() - due > LATE_TIMER_MS) return that._watchPartial();
			var pending = that._salvage(that._reject('frame_timeout'));
			for(var i = 0; i < pending.length; i++) that.dataIn(pending[i]);
		}, this.partialFrameTimeoutMs);
		if(typeof this._partialTimer.unref == 'function') this._partialTimer.unref();
	}

	checksum(data){
		return (255 - (data.reduce((t, n) => t+n) & 255));
	}

	// Sends one request frame and resolves with its one response. A command that draws several
	// responses under one frame id, such as network discovery, resolves with the first; the rest
	// arrive on 'digi_frame'.
	_send(frame, timeoutMs){
		var that = this;
		// Frame types 8 and 9 are the local AT command and its queued form.
		if(typeof timeoutMs == 'undefined'){
			timeoutMs = (frame[0] == 8 || frame[0] == 9) ? this.localTimeoutMs : this.remoteTimeoutMs;
		}
		return new Promise((fulfill, reject) => {
			var packet = [126, (frame.length >> 8), (frame.length & 255)];
			packet.push(...frame);
			packet.push(this.checksum(frame));
			var event = 'digi-response:'+frame[1];
			var tOut = setTimeout(() => {
				that._internal.removeAllListeners(event);
				reject({error: 'Request timed out without response', original: frame});
			}, timeoutMs);
			that._internal.on(event, (frame) => {
				clearTimeout(tOut);
				that._internal.removeAllListeners(event);
				fulfill(frame);
			});
			that.transport.write(packet, (err) => {
				that.lastSent = packet;
				if(err){
					// The transport refused the frame, so no response can come. Fail now instead
					// of after the response timeout, and leave nothing behind for this frame id.
					clearTimeout(tOut);
					that._internal.removeAllListeners(event);
					reject({error: 'Transport refused the write', original: frame, cause: err});
				}
			});
		});


		//send data!
	}
	on(a,b){ this._emitter.on(a,b); }
	removeListener(a,b){ this._emitter.removeListener(a,b); }
	// The name this property had before a parser could sit on a TCP transport. Kept for existing
	// consumers; it is the same object as `transport`, read or assigned.
	get serial(){ return this.transport; }
	set serial(transport){ this.transport = transport; }
}
class outgoingFrame{
	constructor(master){
		this.master = master;
	}
	// A view of this object whose requests wait `ms` for their response instead of the parser's
	// default: modem.send.withTimeout(30000).at_command('ED', [5]). The view inherits every
	// method from this object and adds one property of its own, so this object, the defaults and
	// any other request in flight are untouched.
	withTimeout(ms){
		if(typeof ms != 'number' || !Number.isFinite(ms) || ms <= 0 || ms > 2147483647){
			throw new TypeError('NcdDigiParser: withTimeout() takes a number of milliseconds above 0 and no more than 2147483647');
		}
		var view = Object.create(this);
		view._timeoutMs = ms;
		return view;
	}
	at_command(command, param, queue){
		var frame = [queue ? 9 : 8, this.master.getId()];
		for(var i=0;i<command.length;i++) frame.push(command.charCodeAt(i));
		if(typeof param == 'undefined') return this.master._send(frame, this._timeoutMs);
		frame.push(...toArray(param));
		return this.master._send(frame, this._timeoutMs);
	}
	remote_at_command(mac, command, param, apply){
		var frame = [23, this.master.getId()];
		frame.push(...toArray(mac));
		frame.push(255, 254);
		frame.push(apply ? 2 : 0);
		for(var i=0;i<command.length;i++) frame.push(command.charCodeAt(i));
		if(typeof param == 'undefined') return this.master._send(frame, this._timeoutMs);
		frame.push(...toArray(param));
		return this.master._send(frame, this._timeoutMs);
	}
	//For broadcast, set mac to [0,0,0,0,0,0,255,255]
	transmit_request(mac, data, opts){
		var config = this.transmissionOptions(opts);
		var frame = [16, this.master.getId()];
		var conf = [255, 254, (config >> 8), (config & 255)];
		frame = frame.concat(toArray(mac), conf, toArray(data));
		return this.master._send(frame, this._timeoutMs);
	}
	explicit_addressing_command(mac, source, destination, cluster, profile, data, opts){
		var config = this.transmissionOptions(opts);
		var frame = [17, this.master.getId()];
		frame.push(...toArray(mac));
		var payload = [255, 254, source, destination, cluster[0], cluster[1], profile[0], profile[1], (config >> 8), (config & 255)];
		frame.push(...payload);
		frame.push(...toArray(data));
		return this.master._send(frame, this._timeoutMs);
	}
	transmissionOptions(opts){
		var config = Object.assign({
			//Number of allowed hops, 0 = maximum
			rad: 0,
			//1 = Disable ACK
			ack: 0,
			//1 = Disable route discovery
			rd: 0,
			//Enable NACK messages
			nack: 0,
			//Enable Trace Route
			trace: 0,
			//Delivery method - 1 = point_multipoint, 2 = repeater_mode, 3 = digimesh
			method: 3
		}, opts);
		return (config.rad << 8) | (config.ack | (config.rd << 1) | (config.nack << 2) | (config.trace << 3) | (config.method << 6));

	}

}
class incomingFrame{
	constructor(parent){
		this.parent = parent;
		this.frameType = {
             "136": 'at_command_response',
             "138": 'modem_status',
             "139": 'transmit_status',
             "141": 'route_information_packet',
             "142": 'aggregate_addressing_update',
             "144": 'receive_packet',
             "145": 'explicit_rx_indicator',
             "146": 'io_data_sample_indicator',
             "149": 'node_identification_indicator',
             "151": 'remote_command_response'
        };
	}
	parse(data){
		var type = typeof this.frameType[data[3]] == 'undefined' ? 'unknown' : this.frameType[data[3]];
		var frame;
		if(typeof this[type] == 'function'){
			frame = this[type](data.slice(4, -1));
		}else{
			// A frame type this parser has no decoder for: hand it on undecoded rather than throw.
			frame = {
				frame_type: data[3],
				data: data.slice(4, -1)
			};
		}
		frame.type = type;
		return frame;
	}

	//Parse frame methods
	at_command_response(frame){
		return {
			id: frame[0],
			command: String.fromCharCode(frame[1])+String.fromCharCode(frame[2]),
			status: (['OK', 'ERROR', 'Invalid Command', 'Invalid Parameter', 'Tx Failure'])[frame[3] & 7],
			data: frame.length > 4 ? frame.slice(4) : false,
			hasError: (frame[3] > 0)
		};
	}
	modem_status(frame){
		var status = ({"0":"Hardware reset", "1": "Watchdog timer reset", "11": "Network woke up", "12": "Network went to sleep"})[frame[0]];
		return {
			status: typeof status == 'undefined' ? 'Unknown' : status,
			status_code: frame[0]
		};
	}
	transmit_status(frame){
		return {
			id: frame[0],
			address: frame.slice(1, 3),
			retries: frame[3],
			delivery_status: this.deliveryStatus(frame[4]),
			discovery_status: frame[5] == 0 ? "No discovery overhead" : "Route discovery",
			// Delivery failed. Route discovery (frame[5]) is routing detail, not an error.
			hasError: (frame[4] != 0)
		};
	}
	route_information_packet(frame){
		return {
			source_event: frame[0] == 17 ? "NACK" : "Trace route",
			format: frame[1],
			timestamp: frame.slice(2, 6).reduce(msbLsb),
			ack_timeouts: frame[6],
			tx_blocked: frame[7],
			destination_mac: toMac(frame.slice(9, 17)),
			source_mac: toMac(frame.slice(17, 25)),
			responder_mac: toMac(frame.slice(25, 33)),
			receiver_mac: toMac(frame.slice(33, 41)),
		};
	}
	aggregate_addressing_update(frame){
		return {
			format: frame[0],
			new_address: toMac(frame.slice(1, 9)),
			old_address: toMac(frame.slice(9, 17))
		};
	}
	receive_packet(frame){
		var ret = {
			mac: toMac(frame.slice(0, 8)),
			receive_options: this.receiveOptions(frame[10]),
			data: frame.slice(11)
		};
		// A promise for the modem's DB response. It never rejects: a read that fails resolves with
		// an rssi of 0, which a real reading never is, so a consumer that only chains .then() still
		// gets the packet.
		if(this.parent.report_rssi) ret.rssi = this.parent.send.at_command('DB').catch(() => ({data: [0]}));
		return ret;
	}
	explicit_rx_indicator(frame){
		return {
			source_mac: toMac(frame.slice(0, 8)),
			source_endpoint: frame[10],
			destination_endpoint: frame[11],
			cluster_id: frame.slice(12, 14),
			profile_id: frame.slice(14, 16),
			receive_options: this.receiveOptions(frame[16]),
			data: frame.slice(17)
		};
	}
	io_data_sample_indicator(frame){
		return {
			source_mac: toMac(frame.slice(0, 8)),
			source_addr: frame.slice(8, 10).reduce(msbLsb),
			receive_options: this.receiveOptions(frame[10] & 3),
			sample_count: frame[11],
			digital_pins: frame.slice(12, 14).reduce(msbLsb),
			analog_pins: frame[14],
			// 0 when the frame carries no samples at all.
			digital_samples: frame.slice(15, 17).reduce(msbLsb, 0),
			analog_samples: chunk(frame.slice(17), 2).map((i) => msbLsb(i[0], i[1]))
		};
	}
	node_identification_indicator(frame){
		var packet = {
			source_mac: toMac(frame.slice(0, 8)),
			receive_options: this.receiveOptions(frame[10]),
			remote_mac: toMac(frame.slice(13, 21)),
			node_id: frame.slice(21, 23),
			device_type: frame[25] ? (frame[25] == 1 ? "Normal Mode" : "End Device") : "Coordinator",
			source_event: frame[26],
			digi_profile: frame.slice(27, 29),
			digi_manufacturer: frame.slice(29, 31)
		};
		if(frame.length > 34) packet.digi_dd = frame.slice(31, 35);
		if(frame.length > 35) packet.rssi = frame[35];
		return packet;
	}
	remote_command_response(frame){
		return {
			id: frame[0],
			remote_mac: toMac(frame.slice(1, 9)),
			command: String.fromCharCode(frame[11])+String.fromCharCode(frame[12]),
			status: (['OK', 'ERROR', 'Invalid Command', 'Invalid Parameter', 'Tx Failure'])[frame[13] & 7],
			// The same shape as the local AT command response: false when there is no data.
			data: frame.length > 14 ? frame.slice(14) : false,
			hasError: (frame[13] > 0)
		};
	}
	deliveryStatus(status){
		return ({
			"0": "Success",
			"1": "MAC ACK failure",
			"2": "Collision avoidance failure",
			"33": "Network ACK failure",
			"37": "Route not found",
			"49": "Internal resource error",
			"50": "Internal error",
			"116": "Payload too large",
			"117": "Indirect message requested"
		})[status];
	}
	receiveOptions(byte){
		// Bit 0: acknowledged. Bit 1: broadcast. Bits 6-7: delivery method.
		var method = byte & 192;
		return {
			ack: (byte & 1) == 1,
			broadcast: (byte & 2) == 2,
			type: method == 192 ? "DigiMesh" : (method == 128 ? "Repeater Mode" : (method == 64 ? "Point-Multipoint" :  ""))
		};
	}
}
function msbLsb(m,l){return (m<<8)+l;}
function toHex(n){return ("00" + n.toString(16)).substr(-2);}

function toMac(arr){
	return arr.reduce((h,c,i) => {return (i==1?toHex(h):h)+':'+toHex(c);});
}
// A payload as a plain array of bytes: arrays pass through, a Buffer or typed array is copied,
// anything else is taken as a single byte.
function toArray(d){
	if(Array.isArray(d)) return d;
	if(d !== null && typeof d == 'object' && typeof d.length == 'number') return Array.from(d);
	return [d];
}
function chunk(a, l){
	var arr = [];
	for(var i=0;i<a.length;i+=l){
		arr.push(a.slice(i, i+l));
	}
	return arr;
}
// The parser's settings are checked when they are assigned, so a bad value fails at the line that
// set it instead of as a timer that never fires or a frame that is never accepted. Each is a whole
// or fractional number from 0 (or above 0, where 0 has no meaning) up to its maximum.
const TIMER_MAX = 2147483647;
const SETTINGS = {
	maxFrameLength: { max: 65535, whole: true },
	framingLostAfterBytes: { max: Number.MAX_SAFE_INTEGER, whole: true },
	partialFrameTimeoutMs: { max: TIMER_MAX },
	localTimeoutMs: { max: TIMER_MAX, positive: true },
	remoteTimeoutMs: { max: TIMER_MAX, positive: true }
};
Object.keys(SETTINGS).forEach((name) => {
	var rule = SETTINGS[name];
	Object.defineProperty(NcdDigiParser.prototype, name, {
		enumerable: true,
		configurable: true,
		get(){ return this._settings[name]; },
		set(value){
			var ok = typeof value == 'number' && Number.isFinite(value) && value <= rule.max
				&& (rule.positive ? value > 0 : value >= 0) && (!rule.whole || Number.isInteger(value));
			if(!ok){
				throw new TypeError('NcdDigiParser: ' + name + ' must be a ' + (rule.whole ? 'whole ' : '') + 'number '
					+ (rule.positive ? 'above 0' : 'from 0') + ' and no more than ' + rule.max + ' (got ' + String(value) + ')');
			}
			this._settings[name] = value;
		}
	});
});
module.exports = NcdDigiParser;
