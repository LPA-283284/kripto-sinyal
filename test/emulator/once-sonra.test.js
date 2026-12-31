// Aynı senaryo, önce eski kod sonra yeni kod. Eski kodun testleri kaybın OLDUĞUNU doğrular.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ag } from "./ag.js";
import { eskiGunluk } from "./eski-kod.js";
import { F, adlar, bekle, bosalt, cevap, cihaz, ek, kayit, sinyal, sunucu, TP, yeniUid } from "./yardim.js";

after(() => setTimeout(() => process.exit(), 200).unref());
const eskiCihaz = fetch => {
  const c = cihaz();
  return eskiGunluk({ getDoc: F.getDoc, setDoc: F.setDoc, userJournalDoc: c.ref, fetch, SIGNAL_RULE_VERSION: "v2" });
};
const bes = () => ({ items: ["A", "B", "C", "D", "E"].map(b => kayit(b)) });

async function kesinti(kaydet, bitir) {
  const uid = yeniUid();
  await ek(uid, bes());
  ag("red");
  const p = kaydet(uid);
  await bekle(1500);
  ag("acik");
  await Promise.race([p, bekle(15000)]);
  await bitir?.(uid);
  return adlar(await sunucu(uid));
}
test("kesintide açılış: eski kod 5 kaydı siler, yeni kod korur", async t => {
  const e = eskiCihaz(), y = cihaz();
  const eski = await kesinti(uid => e.recordJournalSignal(uid, sinyal("YENI")));
  const yeni = await kesinti(uid => y.j.record(uid, sinyal("YENI")), uid => bosalt(y, uid));
  t.diagnostic(`5 kayıt + 1 yeni -> eski: ${eski.length} [${eski}], yeni: ${yeni.length} [${yeni}]`);
  assert.deepEqual(eski, ["YENI"]);
  assert.deepEqual(yeni, ["A", "B", "C", "D", "E", "YENI"]);
});

test("4 cihaz x 10 kayıt: eski kod kaybeder, yeni kod kaybetmez", async t => {
  const uidE = yeniUid(), uidY = yeniUid();
  const e = Array.from({ length: 4 }, () => eskiCihaz()), y = Array.from({ length: 4 }, () => cihaz());
  await Promise.all(e.map(async (c, d) => { for (let i = 0; i < 10; i++) await c.recordJournalSignal(uidE, sinyal(`D${d}K${i}`)); }));
  await Promise.all(y.map(async (c, d) => { for (let i = 0; i < 10; i++) await c.j.record(uidY, sinyal(`D${d}K${i}`)); }));
  await Promise.all(y.map(c => bosalt(c, uidY)));
  const eski = (await sunucu(uidE)).items.length, yeni = (await sunucu(uidY)).items.length;
  t.diagnostic(`40 kayıttan -> eski: ${eski}, yeni: ${yeni}`);
  assert.ok(eski < 40);
  assert.equal(yeni, 40);
});

test("değerlendirme sırasında ekleme: eski kod siler, yeni kod korur", async t => {
  const sonuc = [];
  for (const yeniMi of [false, true]) {
    const uid = yeniUid(), diger = cihaz();
    await ek(uid, bes());
    let ilk = true;
    const fetch = async () => { if (ilk) { ilk = false; await diger.j.record(uid, sinyal("ARADA")); } return cevap(TP); };
    if (yeniMi) await cihaz({ fetch }).j.refresh(uid);
    else await eskiCihaz(fetch).resolveJournal(uid);
    sonuc.push(adlar(await sunucu(uid)).includes("ARADA"));
  }
  t.diagnostic(`araya giren kayıt duruyor mu -> eski: ${sonuc[0]}, yeni: ${sonuc[1]}`);
  assert.deepEqual(sonuc, [false, true]);
});
