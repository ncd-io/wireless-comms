// retarget() on a real serial port: the same port at another baud rate and back, a device that
// does not exist, and back again. A parser stays attached throughout. Sends AT queries only; at
// 9600 baud the modem sees one of them as noise.
// Expected: 'connected:opened' within a few ms of each retarget to the real port, AT SL answered
// at 115200 and timing out at 9600, 'fail:ERR_NCD_OPEN_FAILED' per attempt for the missing device,
// and no 'disconnected:dropped' anywhere. The last step retargets while disconnected, which is
// reported too.
//
//   PORT  serial device, default /dev/ttymxc2
//   WC    directory of the package to test, default this checkout
const comms = require(process.env.WC || require('path').resolve(__dirname, '../..'));
const PORT = process.env.PORT || '/dev/ttymxc2';
const log = console.log; console.log = () => {};
const t = new comms.NcdSerial(PORT, 115200, { reconnectMs: 1000 }); const digi = new comms.NcdDigiParser(t);
let s = Date.now(); const ev = []; const rel = () => (Date.now() - s) + 'ms';
let last = t.status.state;
t.on('comms_status', (s) => { const failed = s.error && s.state == last; last = s.state; ev.push(rel() + ' ' + (failed ? 'fail:' + s.error.code : s.state + ':' + s.reason) + (s.target.path != PORT ? ' [' + s.target.path + ']' : '') + (s.target.baudRate != 115200 ? ' [' + s.target.baudRate + ']' : '')); });
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const at = async () => { try { const r = await digi.send.withTimeout(1000).at_command('SL'); return r.status; } catch (e) { return 'REJECTED ' + (e.error || e); } };
const step = async (label, fn, ms) => { s = Date.now(); ev.length = 0; fn(); await wait(ms); log(label + ':', ev.join(' | ') || 'no events', '| available', t.available, '| AT SL', await at()); };
(async () => {
  log('node', process.version);
  await step('open at 115200', () => t.setupSerial(), 500);
  await step('retarget to 9600', () => t.retarget(PORT, 9600), 500);
  await step('retarget to 115200', () => t.retarget(PORT, 115200), 500);
  await step('retarget to /dev/ttyNOPE', () => t.retarget('/dev/ttyNOPE', 115200), 2500);
  await step('retarget back', () => t.retarget(PORT, 115200), 500);
  t.close(() => process.exit(0));
})();
