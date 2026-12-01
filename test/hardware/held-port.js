// What comms_status carries when the port is held by another transport, and when the device is
// missing. Opens PORT, opens it a second time, then tries /dev/ttyNOPE. Sends nothing to the modem.
// Expected: the second open fails with the code ERR_NCD_PORT_BUSY, the missing device with
// ERR_NCD_OPEN_FAILED.
//
//   PORT  serial device, default /dev/ttymxc2
//   WC    directory of the package to test, default this checkout
const comms = require(process.env.WC || require('path').resolve(__dirname, '../..'));
const PORT = process.env.PORT || '/dev/ttymxc2';
const log = console.log; console.log = () => {};
const a = new comms.NcdSerial(PORT, 115200);
let started = false;
a.on('comms_status', (s) => {
  if (s.error) { log('first link failed:', s.error.code, s.error.message); process.exit(2); }
  if (s.state != 'connected' || started) return;
  started = true;
  log('first link ready');
  const b = new comms.NcdSerial(PORT, 115200);
  b.on('comms_status', (s) => {
    if (!s.error) return;
    log('second: state', s.state + ':' + s.reason, '| changed', s.changed, '| code', s.error.code, '| message', s.error.message, '| target', JSON.stringify(s.target)); b.close();
    const c = new comms.NcdSerial('/dev/ttyNOPE', 115200);
    c.on('comms_status', (s) => { if (!s.error) return; log('missing: state', s.state + ':' + s.reason, '| changed', s.changed, '| code', s.error.code, '| message', s.error.message); c.close(); a.close(() => process.exit(0)); });
    c.setupSerial(); });
  b.setupSerial();
});
a.setupSerial();
setTimeout(() => { log('timed out'); process.exit(3); }, 15000);
