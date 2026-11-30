// What transport_error carries when the port is held by another transport, and when the device is
// missing. Opens PORT, opens it a second time, then tries /dev/ttyNOPE. Sends nothing to the modem.
// Expected: the second open gives code ERR_NCD_PORT_BUSY, the missing device gives no code.
//
//   PORT  serial device, default /dev/ttymxc2
//   WC    directory of the package to test, default this checkout
const comms = require(process.env.WC || require('path').resolve(__dirname, '../..'));
const PORT = process.env.PORT || '/dev/ttymxc2';
const log = console.log; console.log = () => {};
const a = new comms.NcdSerial(PORT, 115200);
a.on('comms_status', (s) => {
  if (s.status != 'connected') return;
  log('first link ready');
  const b = new comms.NcdSerial(PORT, 115200);
  b.on('transport_error', (err) => { log('second: code', err.code, '| message', err.message); b.close(); 
    const c = new comms.NcdSerial('/dev/ttyNOPE', 115200);
    c.on('transport_error', (e) => { log('missing: code', e.code, '| message', e.message); c.close(); a.close(() => process.exit(0)); });
    c.setupSerial(); });
  b.setupSerial();
});
a.on('transport_error', (e) => { log('first link failed:', e.code, e.message); process.exit(2); });
a.setupSerial();
setTimeout(() => { log('timed out'); process.exit(3); }, 15000);
