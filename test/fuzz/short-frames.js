// For each frame type the parser decodes, finds the data lengths at which decoding throws. No
// hardware is needed.
//
//   node test/fuzz/short-frames.js                       this checkout's parser
//   node test/fuzz/short-frames.js /path/to/Parser.js    another copy, to compare
//
// Each frame has a valid checksum and 0 to 40 data bytes of 0x01 after the frame type. Expected for
// this checkout: "never throws" on every line, because a frame shorter than its type's minimum is
// refused before it is decoded. An older parser lists the lengths that crash it.
const path = require('path');
const { fakeTransport, apiFrame } = require('../helpers/fake-transport');
const P = require(path.resolve(process.argv[2] || path.resolve(__dirname, '../../lib/protocol/NcdDigiParser.js')));
const log = console.log; console.log = () => {};
const out = []; let any = false;
for(const type of [0x88,0x8a,0x8b,0x8d,0x8e,0x90,0x91,0x92,0x95,0x97]){
	let throwsAt = [], msg = '';
	for(let n = 0; n <= 40; n++){
		const t = fakeTransport(); const d = new P(t); if('partialFrameTimeoutMs' in d) d.partialFrameTimeoutMs = 0;
		try{ t.receive(apiFrame(type, new Array(n).fill(1))); }catch(e){ throwsAt.push(n); msg = e.message + ' @' + (e.stack.split('\n').find((l) => /Parser\.js/.test(l)) || '').replace(/.*\/([A-Za-z]+\.js):(\d+).*/, '$1:$2'); }
	}
	if(throwsAt.length) any = true;
	out.push('0x' + type.toString(16) + ': ' + (throwsAt.length ? 'throws with ' + throwsAt[0] + '..' + throwsAt[throwsAt.length-1] + ' data bytes (' + msg + ')' : 'never throws'));
}
log(out.join('\n'));
process.exit(any ? 1 : 0);
