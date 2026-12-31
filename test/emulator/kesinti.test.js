import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ag } from "./ag.js";
import { F, adlar, bosalt, cihaz, ek, izle, kayit, sinyal, sunucu, sure, yeniUid, bekle } from "./yardim.js";

after(() => setTimeout(() => process.exit(), 200).unref());
const uc = () => ({ items: [kayit("A"), kayit("B"), kayit("C")] });

test("disableNetwork: okuma hemen hata verir, kayıtlar durur", async t => {
  const uid = yeniUid(), c = cihaz(), g = izle(c.j, uid);
  await ek(uid, uc());
  await F.disableNetwork(c.db);
  const r = await sure(c.j.refresh(uid));
  t.diagnostic(`okuma hatası ${r.ms} ms`);
  assert.equal(g.son.error, true);
  assert.equal(g.son.items, null);
  const y = await sure(c.j.record(uid, sinyal("D")));
  t.diagnostic(`runTransaction disableNetwork'ü dinlemez: sonuç=${y.deger}, ${y.ms} ms`);
  await F.enableNetwork(c.db);
  await bosalt(c, uid);
  assert.deepEqual(adlar(await sunucu(uid)), ["A", "B", "C", "D"]);
});

test("açılışta ağ yok: uyarı çıkar, sunucu değişmez, ağ gelince kuyruk tam yazılır", async t => {
  const uid = yeniUid(), c = cihaz(), g = izle(c.j, uid);
  await ek(uid, uc());
  ag("red");
  const o = await sure(c.j.refresh(uid));
  assert.equal(g.son.error, true);
  const bas = Date.now(), zaman = [];
  const uclu = ["D", "E", "F"].map(b => c.j.record(uid, sinyal(b)).then(s => { zaman.push(Date.now() - bas); return s; }));
  assert.deepEqual(await Promise.all(uclu), [false, false, false]);
  t.diagnostic(`okuma hatası ${o.ms} ms; 3 yazmanın hata süreleri ${zaman.join(" / ")} ms (sırayla)`);
  assert.equal(g.son.failed, 3);
  assert.equal(g.son.volatile, false);
  assert.equal(c.storage.length, 3);
  ag("acik");
  assert.deepEqual(adlar(await sunucu(uid)), ["A", "B", "C"]);
  const y = await sure(bosalt(c, uid));
  t.diagnostic(`ağ gelince kuyruk ${y.deger} turda, ${y.ms} ms`);
  assert.deepEqual(adlar(await sunucu(uid)), ["A", "B", "C", "D", "E", "F"]);
  assert.equal(g.son.failed, 0);
  assert.equal(c.storage.length, 0);
  await c.j.refresh(uid);
  assert.equal(g.son.error, false);
});

test("bağlantı sürekli kopup gelirken 12 kayıt eksiksiz ve mükerrersiz", async t => {
  const uid = yeniUid(), c = cihaz(), g = izle(c.j, uid);
  await ek(uid, uc());
  let dur = false;
  const cirpin = (async () => { while (!dur) { ag("red"); await bekle(25); ag("acik"); await bekle(45); } })();
  const adet = Array.from({ length: 12 }, (_, i) => "K" + i);
  const hepsi = Promise.all(adet.map(b => c.j.record(uid, sinyal(b))));
  await bekle(6000);
  dur = true; await cirpin;
  const ilk = await hepsi, tur = await bosalt(c, uid);
  t.diagnostic(`ilk denemede ${ilk.filter(Boolean).length}/12, sonra ${tur} tur`);
  assert.deepEqual(adlar(await sunucu(uid)), ["A", "B", "C", ...adet].sort());
  assert.equal(g.son.failed ?? 0, 0);
});
