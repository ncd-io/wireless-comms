// Feeds the parser input it should survive, and prints what happened. No hardware is needed.
//
//   node test/fuzz/parser-fuzz.js
//
// 1. 300,000 frames with a valid checksum, a random frame type and 1 to 40 random data bytes.
//    Expected: the decoder never throws, so the line shows {}.
// 2. 20 MB of pseudo-random bytes. Expected: no frame delivered, one framing_lost notice, and a
//    buffer that never grows past maxFrameLength + 4 bytes.
//
// The random numbers are seeded, so every run feeds the same bytes. Takes a few seconds.
const path = require('path');
const P = require(path.resolve(__dirname, '../../lib/protocol/NcdDigiParser.js'));
const { fakeTransport, apiFrame } = require('../helpers/fake-transport');
const log = console.log; console.log = () => {};
let x = 12345; const r = (n) => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return (x >>> 8) % n; };
// 1. Valid-checksum frames of every type and random short bodies: does the decoder ever throw?
const throws = {};
for(let i = 0; i < 300000; i++){
	const t = fakeTransport(); const d = new P(t); d.partialFrameTimeoutMs = 0;
	const type = r(256); const body = Array.from({length: 1 + r(40)}, () => r(256));
	try{ t.receive(apiFrame(type, body)); }catch(e){ throws[type.toString(16)] = (throws[type.toString(16)] || 0) + 1; }
	d.close();
}
log('decoder throws by frame type: ' + JSON.stringify(throws));
// 2. 20 MB of noise: time, false frames, max buffer.
const t = fakeTransport(); const d = new P(t); d.partialFrameTimeoutMs = 0;
let frames = 0, max = 0, lost = 0; d.on('digi_frame', () => frames++);
d.on('protocol_comms_notice', (n) => { if(n.notice == 'framing_lost') lost++; });
const s = Date.now();
try{ for(let i = 0; i < 20e6; i++){ t._emitter.emit('data', r(256)); if(d.temp.length > max) max = d.temp.length; } }catch(e){ log('threw in noise: ' + e.message); }
log(`20 MB noise: ${Date.now() - s} ms, false frames ${frames}, framing_lost ${lost}, max buffer ${max}`);
process.exit(Object.keys(throws).length || frames ? 1 : 0);
