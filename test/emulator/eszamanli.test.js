import test, { after } from "node:test";
import assert from "node:assert/strict";
import { adlar, bosalt, cevap, cihaz, depo, ek, izle, kayit, sinyal, sunucu, sure, TP, yeniUid } from "./yardim.js";

after(() => setTimeout(() => process.exit(), 200).unref());

test("5 cihaz x 15 kayıt aynı anda: 75 kayıt, 75 kimlik", async t => {
  const uid = yeniUid(), cihazlar = Array.from({ length: 5 }, () => cihaz());
  const r = await sure(Promise.all(cihazlar.flatMap((c, d) =>
    Array.from({ length: 15 }, (_, i) => c.j.record(uid, sinyal(`D${d}K${i}`))))));
  const turlar = await Promise.all(cihazlar.map(c => bosalt(c, uid)));
  const { items } = await sunucu(uid);
  t.diagnostic(`ilk denemede ${r.deger.filter(Boolean).length}/75, ${r.ms} ms; ek tur ${turlar}; sunucuda ${items.length}`);
  assert.equal(items.length, 75);
  assert.equal(new Set(items.map(i => i.id)).size, 75);
  assert.equal(new Set(items.map(i => i.base)).size, 75);
  assert.ok(cihazlar.every(c => c.storage.length === 0));
});

test("aynı sinyal 5 cihazdan üçer kez: tek kayıt; ters yön ayrı kayıt", async () => {
  const uid = yeniUid(), cihazlar = Array.from({ length: 5 }, () => cihaz());
  await Promise.all(cihazlar.flatMap(c => [1, 2, 3].map(() => c.j.record(uid, sinyal("AYNI")))));
  await Promise.all(cihazlar.map(c => bosalt(c, uid)));
  assert.equal((await sunucu(uid)).items.length, 1);
  await cihazlar[0].j.record(uid, sinyal("AYNI", { verdict: "SAT", stop: 110, tp1: 90 }));
  assert.equal((await sunucu(uid)).items.length, 2);
});

test("değerlendirme sürerken başka cihaz ekler ve çözer: hiçbiri kaybolmaz, ek alanlar durur", async () => {
  const uid = yeniUid(), b = cihaz();
  await ek(uid, { surum: 7, not: { x: 1 }, items: [kayit("A", { ozel: "kalsın" }), kayit("B")] });
  let ilk = true;
  const c = cihaz({ fetch: async url => {
    if (ilk) {
      ilk = false;
      await b.j.record(uid, sinyal("YENI"));
      const d = await sunucu(uid);
      d.items.find(i => i.base === "B").status = "STOP";
      await ek(uid, d);
    }
    return cevap(url.includes("YENI") ? [] : TP);
  } });
  await c.j.refresh(uid);
  const d = await sunucu(uid), bul = x => d.items.find(i => i.base === x);
  assert.deepEqual(adlar(d), ["A", "B", "YENI"]);
  assert.equal(bul("A").status, "TP");
  assert.equal(bul("A").ozel, "kalsın");
  assert.equal(bul("B").status, "STOP");
  assert.equal(bul("YENI").status, "bekliyor");
  assert.deepEqual([d.surum, d.not], [7, { x: 1 }]);
});

test("iki cihaz değerlendirirken iki cihaz 10'ar kayıt ekler", async () => {
  const uid = yeniUid(), eskiler = Array.from({ length: 10 }, (_, i) => kayit("E" + i));
  await ek(uid, { items: eskiler });
  const fetch = async url => cevap(/symbol=E/.test(url) ? TP : []);
  const cozen = [cihaz({ fetch }), cihaz({ fetch })], ekleyen = [cihaz(), cihaz()];
  await Promise.all([...cozen.map(c => c.j.refresh(uid)),
    ...ekleyen.flatMap((c, d) => Array.from({ length: 10 }, (_, i) => c.j.record(uid, sinyal(`Y${d}${i}`))))]);
  await Promise.all(ekleyen.map(c => bosalt(c, uid)));
  await cozen[0].j.refresh(uid);
  const { items } = await sunucu(uid);
  assert.equal(items.length, 30);
  assert.equal(items.filter(i => i.status === "TP").length, 10);
});

test("bozuk belge ezilmez, neden gösterilir, onarılınca kuyruk yazılır", async () => {
  for (const bozuk of [{ items: "metin" }, { baska: 1 }, { items: [null] }, { items: [{ base: "A" }] }, { items: { 0: "x" } }]) {
    const uid = yeniUid(), c = cihaz(), g = izle(c.j, uid);
    await ek(uid, bozuk);
    assert.equal(await c.j.record(uid, sinyal("B")), false);
    await c.j.refresh(uid);
    assert.deepEqual(await sunucu(uid), bozuk);
    assert.match(g.son.writeReason, /bozuk/);
    assert.match(g.son.readReason, /bozuk/);
    await ek(uid, { items: [] });
    await bosalt(c, uid);
    assert.deepEqual(adlar(await sunucu(uid)), ["B"]);
  }
});

test("200 sınırı: yalnız en eskiler düşer, değerlendirme kayıt düşürmez", async () => {
  const uid = yeniUid(), simdi = Math.floor(Date.now() / 1000);
  await ek(uid, { items: Array.from({ length: 200 }, (_, i) => kayit("S" + i, { time: simdi - 90000 + i, status: "TP" })) });
  const cihazlar = [cihaz(), cihaz()];
  await Promise.all(cihazlar.flatMap((c, d) => [0, 1, 2].map(i => c.j.record(uid, sinyal(`N${d}${i}`)))));
  await Promise.all(cihazlar.map(c => bosalt(c, uid)));
  const ad = new Set(adlar(await sunucu(uid)));
  assert.equal(ad.size, 200);
  for (let i = 0; i < 200; i++) assert.equal(ad.has("S" + i), i >= 6, "S" + i);
  for (const d of [0, 1]) for (const i of [0, 1, 2]) assert.ok(ad.has(`N${d}${i}`));
  const uid2 = yeniUid();
  await ek(uid2, { items: Array.from({ length: 205 }, (_, i) => kayit("S" + i, { time: simdi - 7200 + i, status: i ? "TP" : "bekliyor" })) });
  await cihaz({ fetch: async () => cevap(TP) }).j.refresh(uid2);
  assert.equal((await sunucu(uid2)).items.length, 205);
});

test("yazıldı ama sayfa kapandı: depoda kalan kopya mükerrer üretmez; iki sekme aynı kuyruk", async () => {
  const uid = yeniUid(), c = cihaz();
  const p = c.j.record(uid, sinyal("A"));
  const kopya = [...c.storage.m];
  assert.equal(kopya.length, 1);
  await p;
  const sekmeler = [cihaz({ storage: depo(kopya) }), cihaz({ storage: depo(kopya) })];
  await Promise.all(sekmeler.map(s => bosalt(s, uid)));
  assert.equal((await sunucu(uid)).items.length, 1);
  assert.ok(sekmeler.every(s => s.storage.length === 0));
});
