// T-002: portföy, izleme listesi ve ayarlar gerçek Firebase SDK ve yerel emülatörle.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { F, cihaz, bekle, yeniUid } from "./yardim.js";
import { connectSync } from "../../src/sync.js";

after(() => setTimeout(() => process.exit(), 200).unref());
const YOL = { tx: "portfolio", coins: "watchlist", settings: "settings" };
const okuyucu = cihaz().db;
const ref = (db, uid, kind) => F.doc(db, "users", uid, "data", YOL[kind]);
const yaz = (uid, kind, veri) => F.setDoc(ref(okuyucu, uid, kind), veri);
const oku = async (uid, kind) => (await F.getDocFromServer(ref(okuyucu, uid, kind))).data();
const islem = (id, ek) => ({ id, coin: "BTC", type: "buy", amount: 1, price: 100, fee: 0, ts: 1700000000000, ...ek });
function bagla(db, uid, kind, ek) {
  const g = { veri: null, durum: [] };
  g.kanal = connectSync({ kind, ref: ref(db, uid, kind), listen: F.onSnapshot, arrayUnion: F.arrayUnion,
    arrayRemove: F.arrayRemove, transact: fn => F.runTransaction(db, fn),
    receive: v => { g.veri = v; }, status: m => g.durum.push(m), ...ek });
  return g;
}
async function hazir(g, kosul = v => v) {
  for (let i = 0; i < 80; i++) { if (g.veri && kosul(g.veri)) return; await bekle(100); }
  assert.fail("sunucudan veri gelmedi: " + g.durum.at(-1));
}

test("KANIT: eski kod internetsiz açılışta sunucudaki portföyü siler", async () => {
  const uid = yeniUid(), { db } = cihaz();
  await yaz(uid, "tx", { tx: [islem("1"), islem("2")] });
  await F.disableNetwork(db);
  const birak = F.onSnapshot(ref(db, uid, "tx"), s => { if (!s.exists()) F.setDoc(ref(db, uid, "tx"), { tx: [] }).catch(() => {}); });
  await bekle(500); await F.enableNetwork(db); await bekle(2000); birak();
  assert.deepEqual((await oku(uid, "tx")).tx, []);
});
for (const [kind, veri] of [["tx", { tx: [islem("1"), islem("2")] }], ["coins", { coins: ["XRP", "ADA"] }],
  ["settings", { alarms: [], capital: "5000", riskPct: "2", onboarded: true, ozel: "kalsin" }]])
  test(`internetsiz açılış ${kind} belgesini değiştirmez, bağlantı gelince veri görünür`, async () => {
    const uid = yeniUid(), { db } = cihaz();
    await yaz(uid, kind, veri); await F.disableNetwork(db);
    const g = bagla(db, uid, kind);
    await bekle(500);
    assert.equal(g.veri, null); assert.ok(g.durum.at(-1));
    assert.equal(await g.kanal.save({ add: kind === "tx" ? islem("9") : "SOL", field: "capital", value: "1" }), false);
    await F.enableNetwork(db); await hazir(g); await bekle(500); g.kanal.close();
    assert.deepEqual(await oku(uid, kind), veri);
  });
test("gerçek yeni kullanıcıya ilk belge açılır, iki cihaz aynı anda açsa da eklenen silinmez", async () => {
  const uid = yeniUid(), a = bagla(cihaz().db, uid, "tx"), b = bagla(cihaz().db, uid, "tx");
  await Promise.all([hazir(a), hazir(b)]);
  assert.equal(await a.kanal.save({ add: islem("1") }), true);
  await bekle(500); a.kanal.close(); b.kanal.close();
  assert.equal((await oku(uid, "tx")).tx.length, 1);
});
test("iki cihazın eşzamanlı 20 eklemesi ve silmesi kaybolmaz, tekrar kopya üretmez", async () => {
  const uid = yeniUid(); await yaz(uid, "tx", { tx: [islem("eski")], ozel: 7 });
  const a = bagla(cihaz().db, uid, "tx"), b = bagla(cihaz().db, uid, "tx");
  await Promise.all([hazir(a), hazir(b)]);
  const is = [];
  for (let i = 0; i < 10; i++) is.push(a.kanal.save({ add: islem("a" + i) }), b.kanal.save({ add: islem("b" + i) }));
  is.push(a.kanal.save({ add: islem("a0") }), b.kanal.save({ remove: "eski" }));
  const sonuc = await Promise.all(is); a.kanal.close(); b.kanal.close();
  const d = await oku(uid, "tx");
  assert.equal(d.ozel, 7); assert.ok(!d.tx.some(t => t.id === "eski"));
  assert.equal(new Set(d.tx.map(t => t.id)).size, d.tx.length);
  assert.equal(d.tx.length, sonuc.slice(0, 20).filter(Boolean).length);
  assert.equal(d.tx.length, 20);
});
test("iki cihaz farklı ayar değiştirince ikisi de kalır", async () => {
  const uid = yeniUid(); await yaz(uid, "settings", { alarms: [], capital: "1", riskPct: "1", onboarded: true });
  const a = bagla(cihaz().db, uid, "settings"), b = bagla(cihaz().db, uid, "settings");
  await Promise.all([hazir(a), hazir(b)]);
  await Promise.all([a.kanal.save({ field: "capital", value: "900" }), b.kanal.save({ field: "riskPct", value: "3" })]);
  a.kanal.close(); b.kanal.close();
  const d = await oku(uid, "settings"); assert.equal(d.capital, "900"); assert.equal(d.riskPct, "3");
});
test("eski biçimli kayıtlar görünür ve yeni ekleme onları değiştirmez", async () => {
  const uid = yeniUid(), eski = [{ id: 5, coin: "ETH", type: "buy", amount: "2", price: 10 }, islem("1")];
  await yaz(uid, "tx", { tx: eski });
  const g = bagla(cihaz().db, uid, "tx"); await hazir(g);
  assert.equal(g.veri.tx.length, 2);
  assert.equal(await g.kanal.save({ add: islem("2") }), true); g.kanal.close();
  assert.deepEqual((await oku(uid, "tx")).tx.slice(0, 2), eski);
});
test("bozuk belge üzerine yazılmaz", async () => {
  const uid = yeniUid(); await yaz(uid, "tx", { tx: "bozuk" });
  const g = bagla(cihaz().db, uid, "tx"); await bekle(1500);
  assert.equal(await g.kanal.save({ add: islem("1") }), false); g.kanal.close();
  assert.deepEqual(await oku(uid, "tx"), { tx: "bozuk" });
});
test("kapatılan (hesabı değişen) kanal yazmaz ve ekrana veri vermez", async () => {
  const uid = yeniUid(); await yaz(uid, "tx", { tx: [islem("1")] });
  const g = bagla(cihaz().db, uid, "tx"); await hazir(g);
  g.kanal.close(); g.veri = null;
  assert.equal(await g.kanal.save({ add: islem("2") }), false);
  await yaz(uid, "tx", { tx: [islem("1"), islem("3")] }); await bekle(500);
  assert.equal(g.veri, null);
  assert.deepEqual((await oku(uid, "tx")).tx.map(t => t.id), ["1", "3"]);
});
