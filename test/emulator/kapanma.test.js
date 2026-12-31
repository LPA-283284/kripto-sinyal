import test, { after } from "node:test";
import assert from "node:assert/strict";
import { ag } from "./ag.js";
import { adlar, bosalt, cihaz, ek, kayit, sinyal, sunucu, yeniUid } from "./yardim.js";

after(() => setTimeout(() => process.exit(), 200).unref());

test("kesintide sayfa kapanır: kuyruk ilk zaman ve kimlikle geri gelir, başka kullanıcıya geçmez", async () => {
  const uid = yeniUid(), baska = yeniUid(), once = cihaz();
  await ek(uid, { items: [kayit("A")] });
  await ek(baska, { items: [kayit("Z")] });
  ag("red");
  for (const b of ["B", "C", "D"]) once.j.record(uid, sinyal(b)); // cevap beklenmeden sayfa kapanır
  await new Promise(r => setTimeout(r, 300));
  const bekleyen = [...once.storage.m.values()].map(v => JSON.parse(v));
  assert.equal(bekleyen.length, 3);
  const { deleteApp } = await import("firebase/app");
  await deleteApp(once.db.app);
  ag("acik");
  const sonra = cihaz({ storage: once.storage });
  await bosalt(sonra, baska);
  assert.deepEqual(adlar(await sunucu(baska)), ["Z"]);
  assert.equal(once.storage.length, 3);
  await bosalt(sonra, uid);
  const { items } = await sunucu(uid);
  assert.deepEqual(items.map(i => i.base).sort(), ["A", "B", "C", "D"]);
  for (const e of bekleyen) assert.deepEqual(items.find(i => i.id === e.id), e);
  assert.equal(once.storage.length, 0);
});
