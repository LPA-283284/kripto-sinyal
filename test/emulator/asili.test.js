// Paketlerin yutulduğu bağlantı (zayıf mobil ağ, otel Wi-Fi'ı): istek ne cevap ne hata alır.
// En kötü durum: ağ dönse de eski istek kendiliğinden hata vermez. Gerçek tarayıcı onu bir süre sonra kesebilir.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ag } from "./ag.js";
import { adlar, bosalt, cevap, cihaz, depo, ek, icinde, izle, kayit, sinyal, sunucu, sure, TP, yeniUid } from "./yardim.js";

after(() => setTimeout(() => process.exit(), 200).unref());
const SINIR = 60000;

test("asılı bağlantı", async t => {
  const uid = yeniUid(), c = cihaz({ fetch: async () => cevap(TP) }), g = izle(c.j, uid);
  await ek(uid, { items: [kayit("A")] });
  ag("kara");
  const okuma = sure(c.j.refresh(uid));
  const ilk = c.j.record(uid, sinyal("B"));
  const bitti = await icinde(ilk, SINIR);
  const uyari = g.son.failed, okumaHatasi = g.son.error; // ağ açılmadan önceki ekran
  const yedek = [...c.storage.m];
  ag("acik");
  const o = await icinde(okuma, 1) ? await okuma : null;
  t.diagnostic(`okuma ${o ? o.ms + " ms'de hata" : "asılı"}; yazma ${SINIR} ms içinde ${bitti ? "bitti" : "BİTMEDİ"}; uyarı sayısı ${uyari}`);

  await t.test("veri kaybı yok: eski kayıt duruyor, sinyal yerel depoda", async () => {
    assert.ok(adlar(await sunucu(uid)).includes("A")); // gRPC yapısında B, ağ döner dönmez yazılmış olabilir
    assert.equal(yedek.length, 1);
  });
  await t.test("okuma hata verir", () => assert.equal(o !== null && okumaHatasi, true));
  await t.test(`yazma ${SINIR / 1000} sn içinde uyarı verir`, () => assert.equal(uyari, 1));
  await t.test("ağ gelince sıra açılır, yeni sinyal ve kuyruk yazılır", async () => {
    c.j.retry(uid);
    c.j.record(uid, sinyal("C"));
    await icinde(c.j.retry(uid), 12000);
    assert.deepEqual(adlar(await sunucu(uid)), ["A", "B", "C"]);
  });
  await t.test("ağ gelince Yenile biter ve düğme açılır", async () => {
    await icinde(c.j.refresh(uid), 5000);
    assert.equal(g.son.busy, false);
  });
  await t.test("sayfa yenilenince kuyruk yazılır", async () => {
    const yeni = cihaz({ storage: depo([...yedek, ...c.storage.m]) });
    await bosalt(yeni, uid);
    const ad = adlar(await sunucu(uid));
    assert.equal(ad.filter(x => x === "B").length, 1);
    assert.equal(ad.filter(x => x === "C").length, 1);
  });
});
