'use strict';
require('./helpers/fake-serialport');
const test = require('node:test');
const assert = require('node:assert');

test('the package exports the two transports and the Digi parser, and nothing else', () => {
	const comms = require('../index.js');
	assert.deepStrictEqual(Object.keys(comms).sort(), ['NcdDigiParser', 'NcdSerial', 'NcdTCP']);
	for(const name of Object.keys(comms)) assert.strictEqual(typeof comms[name], 'function');
});

test('the constructors do no I/O', () => {
	const comms = require('../index.js');
	const FakeSerialPort = require('./helpers/fake-serialport');
	FakeSerialPort.reset();
	const serial = new comms.NcdSerial('/dev/null', 115200);
	const tcp = new comms.NcdTCP('127.0.0.1', 1, { inactivityTimeoutSec: 0 });
	assert.strictEqual(FakeSerialPort.instances.length, 0);
	assert.strictEqual(serial._available, false);
	assert.strictEqual(tcp._available, false);
	assert.strictEqual(tcp.client, undefined);
});

// A host that only uses TCP must not need the native serial module. Each case runs in its own
// process, with `serialport` made impossible to load.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
function withoutSerialport(body){
	const script = `
		const Module = require('module');
		const load = Module._load;
		Module._load = function(request, ...rest){
			if(request === 'serialport') throw new Error('serialport is not available here');
			return load.call(this, request, ...rest);
		};
		const comms = require(${JSON.stringify(path.join(__dirname, '..', 'index.js'))});
		${body}
	`;
	return spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
}

test('the package loads, and NcdTCP and NcdDigiParser work, where serialport cannot be loaded', () => {
	const run = withoutSerialport(`
		const { NcdTCP, NcdDigiParser } = comms;
		const tcp = new comms.NcdTCP('10.0.0.1', 2101, { inactivityTimeoutSec: 0 });
		new NcdDigiParser(tcp);
		console.log(typeof NcdTCP, typeof NcdDigiParser, typeof comms.NcdTCP);
	`);
	assert.strictEqual(run.status, 0, run.stderr);
	assert.strictEqual(run.stdout.trim(), 'function function function');
});

test('NcdSerial is listed as an export, and reaching for it is what loads serialport', () => {
	const run = withoutSerialport(`
		console.log(Object.keys(comms).sort().join(','));
		console.log('NcdSerial' in comms);
		try{ comms.NcdSerial; console.log('loaded'); }
		catch(err){ console.log(err.message); }
	`);
	assert.strictEqual(run.status, 0, run.stderr);
	assert.deepStrictEqual(run.stdout.trim().split('\n'), [
		'NcdDigiParser,NcdSerial,NcdTCP',
		'true',
		'serialport is not available here'
	]);
});

test('NcdSerial is the same class every time it is read', () => {
	const comms = require('../index.js');
	assert.strictEqual(comms.NcdSerial, comms.NcdSerial);
	assert.strictEqual(comms.NcdSerial, require('../lib/transport/NcdSerial.js'));
});
