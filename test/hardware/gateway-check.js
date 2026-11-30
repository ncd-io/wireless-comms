// Hardware check of @ncd-io/wireless-comms against a real modem on a serial port. See README.md in
// this directory for how to run it and what the output means.
//
// Read-only towards the modem: AT queries only, no parameter is written and nothing is addressed
// to a sensor. Section G opens the port at 9600 baud and sends one AT frame, which the modem sees
// as noise. The port must be free: stop whatever holds it first.
//
//   PORT          serial device, default /dev/ttymxc2
//   WC            directory of the package to test, default this checkout
//   ONLY_SUPPORT  when set, print the serialSupport() line and stop
//
// This is not part of `npm test` and is not published with the package.
const WC = process.env.WC || require('path').resolve(__dirname, '../..');
const comms = require(WC + '/index.js');
const net = require('net');
const PORT = process.env.PORT || '/dev/ttymxc2', BAUD = 115200;
const log = console.log; const say = (...a) => log(...a);
let libLines = 0; console.log = () => { libLines++; };
const wait = (ms) => new Promise(r => setTimeout(r, ms));
const hex = (a) => Array.from(a || []).map(x => ('0' + x.toString(16)).slice(-2)).join('');
const until = (fn, ms) => new Promise(r => { const t0 = Date.now(); const i = setInterval(() => { if (fn() || Date.now() - t0 > ms) { clearInterval(i); r(Date.now() - t0); } }, 10); });
const timed = async (p) => { const t0 = Date.now(); try { const r = await p; return { ms: Date.now() - t0, ok: true, r }; } catch (e) { return { ms: Date.now() - t0, ok: false, e }; } };
const show = (x) => x.ok ? (x.r.status + ' ' + hex(x.r.data) + ' (' + x.ms + ' ms)') : ('REJECTED "' + (x.e.error || x.e.message || x.e) + '" (' + x.ms + ' ms)');
(async () => {
  say('== node', process.version, process.arch, '| serialport', require(WC + '/node_modules/serialport/package.json').version, '| uid', process.getuid());
  say('A serialSupport():', JSON.stringify(comms.serialSupport()), '|', PORT + ':', JSON.stringify(comms.serialSupport(PORT), (k, v) => k == 'error' ? v.code : v), '| /dev/ttyNOPE:', JSON.stringify(comms.serialSupport('/dev/ttyNOPE'), (k, v) => k == 'error' ? v.code : v));
  if (process.env.ONLY_SUPPORT) return process.exit(0);

  const t = new comms.NcdSerial(PORT, BAUD);
  const digi = new comms.NcdDigiParser(t);
  const ev = []; for (const e of ['ready', 'closed_comms']) t.on(e, () => ev.push(e)); t.on('transport_error', (err) => ev.push('transport_error:' + (err.code || err.message)));
  const notices = {}; digi.on('protocol_comms_notice', (n) => { notices[n.notice] = (notices[n.notice] || 0) + 1; });
  const types = {}; let rx = 0; const macs = new Set();
  digi.on('digi_frame', f => { types[f.type] = (types[f.type] || 0) + 1; });
  digi.on('receive_packet', f => { rx++; macs.add(f.mac); });
  t.setupSerial();
  const openMs = await until(() => t._available, 8000);
  say('B open: available', t._available, 'after', openMs, 'ms | events', ev.join(','));
  if (!t._available) { say('port did not open; stopping'); process.exit(2); }
  for (const c of ['SH', 'SL', 'ID', 'VR', 'AP', 'AO', 'BD', 'NP', 'DB']) say('  AT ' + c + ':', show(await timed(digi.send.at_command(c))));
  const lat = []; for (let i = 0; i < 20; i++) lat.push((await timed(digi.send.at_command('SL'))).ms);
  say('  20 x AT SL latency ms: min', Math.min(...lat), 'max', Math.max(...lat), 'avg', Math.round(lat.reduce((a, b) => a + b) / lat.length));
  say('C withTimeout(1).at_command(SL):', show(await timed(digi.send.withTimeout(1).at_command('SL'))));
  await wait(300);
  digi.localTimeoutMs = 2000;
  say('  AT ND (resolves with first answer, or times out at localTimeoutMs=2000):', (() => 0)() || '', await (async () => { const x = await timed(digi.send.at_command('ND')); return x.ok ? 'first answer, ' + x.r.data.length + ' data bytes (' + x.ms + ' ms)' : show(x); })());
  digi.localTimeoutMs = 5000;
  say('D listening 30 s ...'); await wait(30000);
  say('  receive_packet:', rx, '| senders:', macs.size, '| frame types:', JSON.stringify(types), '| notices:', JSON.stringify(notices));

  let t1 = Date.now(); t.reconnect();
  say('F reconnect(): available', t._available, '| write returns', t.write([0x7e]), '| AT in the gap:', show(await timed(digi.send.at_command('SL'))));
  say('  back up after', await until(() => t._available, 12000) + (Date.now() - t1 - 0) * 0, 'ms more; total', Date.now() - t1, 'ms | AT SL:', show(await timed(digi.send.at_command('SL'))));
  t1 = Date.now(); await new Promise(r => t.close(r));
  say('  close(cb) called back after', Date.now() - t1, 'ms; isOpen', t.serial.isOpen);
  t.setupSerial(); await until(() => t._available, 5000);
  say('  setupSerial() straight after: available', t._available, '| AT SL:', show(await timed(digi.send.at_command('SL'))), '| events', ev.join(','));

  // J: a second transport on the same device while the first holds it.
  const t2 = new comms.NcdSerial(PORT, BAUD, { reconnectMs: 400 }); const ev2 = [];
  t2.on('ready', () => ev2.push('ready')); t2.on('closed_comms', () => ev2.push('closed_comms')); t2.on('transport_error', (e) => ev2.push('transport_error:' + (e.code || e.message)));
  t2.setupSerial(); await wait(1500); await new Promise(r => t2.close(r));
  say('J second open of the held port, 1.5 s:', ev2.length ? ev2.join(' | ') : 'no events', '| first still answers:', show(await timed(digi.send.at_command('SL'))));

  // K, L: TCP against the real modem, through a loopback bridge that owns the serial port.
  await new Promise(r => t.close(r)); digi.close();
  const { SerialPort } = require(WC + '/node_modules/serialport');
  const sp = new SerialPort({ path: PORT, baudRate: BAUD }); await new Promise((r, j) => { sp.on('open', r); sp.on('error', j); });
  let sock = null, inject = false; sp.on('data', (d) => { if (!sock) return; if (inject) { inject = false; sock.write(Buffer.from([0x7e])); } sock.write(d); });
  const mk = () => net.createServer((s) => { sock = s; s.on('data', (d) => sp.write(d)); s.on('error', () => {}); s.on('close', () => { if (sock === s) sock = null; }); });
  let srv = mk(); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const tcpPort = srv.address().port;
  const tcp = new comms.NcdTCP('127.0.0.1', tcpPort, { reconnectMs: 500, inactivityTimeoutSec: 0 }); const tdigi = new comms.NcdDigiParser(tcp);
  const tev = []; tcp.on('ready', () => tev.push('ready')); tcp.on('closed_comms', () => tev.push('closed_comms')); tcp.on('transport_error', (e) => tev.push('te:' + e.code));
  const tn = []; tdigi.on('protocol_comms_notice', (n) => tn.push(n.notice));
  tcp.setupClient(); await until(() => tcp._available, 3000);
  say('K TCP via bridge: available', tcp._available, '| AT SL:', show(await timed(tdigi.send.at_command('SL'))), '| AT ID:', show(await timed(tdigi.send.at_command('ID'))));
  inject = true;
  say('L stray 0x7E put in front of the next response: AT SL:', show(await timed(tdigi.send.at_command('SL'))), '| notices:', tn.join(','), '| then AT SL:', show(await timed(tdigi.send.at_command('SL'))));
  sock.destroy(); await new Promise(r => srv.close(r)); await wait(1800);
  say('  bridge stopped for 1.8 s:', tev.join(' '));
  tev.length = 0; srv = mk(); await new Promise(r => srv.listen(tcpPort, '127.0.0.1', r)); await until(() => tcp._available, 3000);
  say('  bridge back:', tev.join(' '), '| AT SL:', show(await timed(tdigi.send.at_command('SL'))));
  await new Promise(r => tcp.close(r)); tdigi.close(); if (sock) sock.destroy(); await new Promise(r => srv.close(r));
  const dead = new comms.NcdTCP('127.0.0.1', tcpPort, { reconnectMs: 300 }); const dev = []; dead.on('closed_comms', () => dev.push('closed_comms')); dead.on('transport_error', (e) => dev.push('te:' + e.code));
  dead.setupClient(); await wait(1100); dead.close();
  say('  TCP never reachable, 1.1 s:', dev.join(' '));
  await new Promise(r => sp.close(r));

  // H, I: failure paths.
  const nope = new comms.NcdSerial('/dev/ttyNOPE', BAUD, { reconnectMs: 400 }); const nev = [];
  nope.on('closed_comms', () => nev.push('closed_comms')); nope.on('transport_error', (e) => nev.push('te:' + (e.code || e.message)));
  nope.setupSerial(); await wait(1500); nope.close();
  say('H missing device, 1.5 s:', nev.join(' | '));
  const thrown = (fn) => { try { fn(); return 'did not throw'; } catch (e) { return e.code || e.constructor.name; } };
  say('I no address: serial', thrown(() => new comms.NcdSerial('', BAUD).setupSerial()), '| tcp', thrown(() => new comms.NcdTCP(null, null).setupClient()), '| old 4-arg NcdTCP', thrown(() => new comms.NcdTCP('h', 1, false, 0)));

  // G: wrong baud rate.
  const w = new comms.NcdSerial(PORT, 9600); const wd = new comms.NcdDigiParser(w); const wn = {}; let wf = 0;
  wd.on('protocol_comms_notice', (n) => { wn[n.notice] = (wn[n.notice] || 0) + 1; }); wd.on('digi_frame', () => wf++);
  w.setupSerial(); await until(() => w._available, 5000);
  say('G wrong baud 9600: opened', w._available, '| AT SL:', show(await timed(wd.send.withTimeout(1500).at_command('SL'))));
  await wait(30000);
  say('  after 30 s: frames', wf, '| notices', JSON.stringify(wn), '| bytes discarded so far', wd._discarded);
  await new Promise(r => w.close(r)); wd.close();
  const z = new comms.NcdSerial(PORT, BAUD); const zd = new comms.NcdDigiParser(z); z.setupSerial(); await until(() => z._available, 5000);
  say('Z back at 115200: AT SL:', show(await timed(zd.send.at_command('SL'))), '| library log lines suppressed in this run:', libLines);
  await new Promise(r => z.close(r)); zd.close();
  process.exit(0);
})().catch(e => { say('ERROR', e && e.stack || e); process.exit(1); });
