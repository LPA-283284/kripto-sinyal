import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import dns from "node:dns";
import dgram from "node:dgram";
import http2 from "node:http2";

const PORT = Number(process.env.EMU_PORT);
test("engel: emülatör dışındaki her bağlantı reddedilir", async () => {
  for (const adres of ["http://127.0.0.1:" + (PORT + 1), "http://localhost:" + PORT, "http://192.0.2.1", "https://ornek.invalid"])
    await assert.rejects(fetch(adres), e => /Ag kapali|DNS kapali/.test(e.cause?.message), adres);
  assert.throws(() => net.connect(443, "192.0.2.1"), /Ag kapali/);
  assert.throws(() => net.connect("\\\\.\\pipe\\x"), /Ag kapali/);
  assert.throws(() => dns.lookup("ornek.invalid", () => {}), /DNS kapali/);
  assert.throws(() => dgram.createSocket("udp4"), /UDP kapali/);
  await assert.rejects(new Promise((_, r) => http2.connect("http://192.0.2.1").on("error", r)), /Ag kapali/);
});
test("engel: emülatör portu açık", async () => {
  assert.equal((await fetch(`http://127.0.0.1:${PORT}/`)).ok, true);
});
