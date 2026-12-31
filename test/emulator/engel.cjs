// Test sureci yalniz 127.0.0.1:EMU_PORT'a baglanabilir; baska her baglanti reddedilir.
const net = require('node:net'), dns = require('node:dns'), dgram = require('node:dgram');
const P = Number(process.env.EMU_PORT), asil = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  const f = Array.isArray(a[0]) ? a[0] : a, o = typeof f[0] === 'object' && f[0] ? f[0] : { port: f[0], host: f[1] };
  if (!(o.host === '127.0.0.1' && Number(o.port) === P)) { console.error('ENGELLENDI', o.host ?? o.path, o.port); throw new Error('Ag kapali: ' + o.host); }
  return asil.apply(this, a);
};
for (const h of [dns, dns.promises]) for (const k of Object.keys(h)) if (/^(lookup|resolve)/.test(k)) h[k] = () => { throw new Error('DNS kapali'); };
dgram.createSocket = () => { throw new Error('UDP kapali'); };
