'use strict';
require('./helpers/fake-serialport');
const test = require('node:test');
const assert = require('node:assert');

test('the package exports the two transports, the Digi parser and serialSupport, and nothing else', () => {
	const comms = require('../index.js');
	assert.deepStrictEqual(Object.keys(comms).sort(), ['NcdDigiParser', 'NcdSerial', 'NcdTCP', 'serialSupport']);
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
		'NcdDigiParser,NcdSerial,NcdTCP,serialSupport',
		'true',
		'serialport is not available here'
	]);
});

test('NcdSerial is the same class every time it is read', () => {
	const comms = require('../index.js');
	assert.strictEqual(comms.NcdSerial, comms.NcdSerial);
	assert.strictEqual(comms.NcdSerial, require('../lib/transport/NcdSerial.js'));
});

// serialSupport(): can a serial port work here? One answer on bare metal and in any container.
const fs = require('node:fs');
const os = require('node:os');

test('serialSupport() reports a serial module that cannot be loaded, without throwing', () => {
	const run = withoutSerialport(`
		const res = comms.serialSupport();
		const withPath = comms.serialSupport('/dev/null');
		console.log(JSON.stringify([res.ok, res.reason, res.error.message, withPath.reason]));
	`);
	assert.strictEqual(run.status, 0, run.stderr);
	assert.deepStrictEqual(JSON.parse(run.stdout), [false, 'module', 'serialport is not available here', 'module']);
});

test('serialSupport() with no path checks only that the module loads', () => {
	const comms = require('../index.js');
	assert.deepStrictEqual(comms.serialSupport(), { ok: true });
});

test('serialSupport(path) reports a device that is not there', () => {
	const comms = require('../index.js');
	const res = comms.serialSupport(path.join(os.tmpdir(), 'ncd-no-such-port-' + process.pid));
	assert.strictEqual(res.ok, false);
	assert.strictEqual(res.reason, 'missing');
	assert.strictEqual(res.error.code, 'ENOENT');
});

test('serialSupport(path) reports a device the process may not open', (t) => {
	if(process.platform == 'win32' || process.getuid() === 0) return t.skip('needs a non-root POSIX user');
	const comms = require('../index.js');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ncd-serial-'));
	const file = path.join(dir, 'ttyLOCKED');
	fs.writeFileSync(file, '');
	fs.chmodSync(file, 0o000);
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const res = comms.serialSupport(file);
	assert.strictEqual(res.ok, false);
	assert.strictEqual(res.reason, 'permission');
	assert.strictEqual(res.error.code, 'EACCES');
});

test('serialSupport(path) passes a path that exists and can be read and written', (t) => {
	if(process.platform == 'win32') return t.skip('POSIX paths');
	const comms = require('../index.js');
	assert.deepStrictEqual(comms.serialSupport('/dev/null'), { ok: true });
});

test('serialSupport(path) on Windows checks only the module: COM ports are not files', (t) => {
	const comms = require('../index.js');
	const real = Object.getOwnPropertyDescriptor(process, 'platform');
	Object.defineProperty(process, 'platform', { value: 'win32' });
	t.after(() => Object.defineProperty(process, 'platform', real));
	assert.deepStrictEqual(comms.serialSupport('COM3'), { ok: true });
});

test('serialSupport() refuses a path that is not a non-empty string', () => {
	const comms = require('../index.js');
	for(const bad of [null, '', '  ', 7, {}]) assert.throws(() => comms.serialSupport(bad), TypeError);
});
