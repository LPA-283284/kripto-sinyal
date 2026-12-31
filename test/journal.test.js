import test from "node:test";
import assert from "node:assert/strict";
import { createJournal, evaluate } from "../src/journal.js";

const entry = { base: "A", verdict: "AL", price: 100, stop: 90, tp1: 110 };
const pending = { ...entry, id: "old", time: 1, status: "bekliyor", resultPct: null };
const hit = [[12345, 0, 111, 95, 103]];
const response = data => ({ ok: true, json: async () => data });

function fixture(initial) {
  const docs = new Map([["a", initial]]);
  const versions = new Map();
  let id = 0;
  const f = { now: 100000000, writes: 0, conflicts: 0, attempts: 0,
    data: (uid = "a") => docs.get(uid), fetch: async () => response(hit) };
  async function read(uid) {
    if (f.error) throw Object.assign(new Error(), { code: f.error === true ? "permission-denied" : f.error });
    const data = structuredClone(docs.get(uid));
    return { exists: () => data !== undefined, data: () => data, metadata: { fromCache: f.cache } };
  }
  async function runTransaction(fn) {
    for (let n = 0; n < 5; n++) {
      f.attempts++;
      let uid, version, write;
      const result = await fn({
        get(key) {
          uid = key;
          version = versions.get(uid);
          return read(uid);
        },
        set(key, data, options) {
          assert.equal(key, uid);
          if (f.invalid && data.items.some(it => it.base === f.invalid)) throw { code: "invalid-argument" };
          write = options?.merge ? { ...docs.get(key), ...data } : data;
        },
      });
      if (f.force > 0) { f.force--; f.conflicts++; continue; }
      if (versions.get(uid) !== version) { f.conflicts++; continue; }
      if (write) {
        docs.set(uid, structuredClone(write));
        versions.set(uid, (version ?? 0) + 1);
        f.writes++;
        if (f.denyAfterWrite) { f.error = "permission-denied"; continue; }
        if (f.lost) { f.lost = false; throw new Error("cevap kayıp"); }
      }
      return result;
    }
    throw new Error("çakışma");
  }
  f.run = runTransaction;
  f.device = options => createJournal({ runTransaction, ref: uid => uid, getDoc: read,
    now: () => f.now, uuid: () => String(++id), fetch: (...args) => f.fetch(...args), rule: "v2", ...options });
  f.ids = () => id;
  f.j = f.device();
  return f;
}

test("yazma sonrası ikinci denemede izin reddi, doğrulanana kadar belirsiz kalır", async () => {
  const f = fixture();
  let view;
  f.j.subscribe("a", v => { view = v; });
  f.denyAfterWrite = true;
  assert.equal(await f.j.record("a", entry), false);
  assert.equal(f.attempts, 2);
  assert.equal(f.writes, 1);
  assert.equal(view.uncertain, 1);
  f.denyAfterWrite = f.error = false;
  await f.j.retry("a");
  assert.equal(view.uncertain, 0);
  assert.equal(view.failed, 0);
  assert.equal(f.data().items.length, 1);
  assert.equal(f.writes, 1);
});

test("okuma hatasında yazılmaz, eski görünüm korunur ve uyarı kalkar", async () => {
  const f = fixture({ items: [pending] });
  let view;
  f.j.subscribe("a", v => { view = v; });
  await f.j.refresh("a");
  const before = view.items;
  f.error = true;
  await assert.rejects(f.j.load("a"));
  await f.j.refresh("a");
  assert.equal(view.items, before);
  assert.equal(view.error, true);
  assert.match(view.readReason, /izin|izni/);
  assert.equal(await f.j.record("a", entry), false);
  assert.equal(view.failed, 1);
  assert.equal(view.uncertain, 0);
  assert.equal(f.writes, 1);
  f.error = false;
  await f.j.retry("a");
  await f.j.refresh("a");
  assert.equal(view.failed, 0);
  assert.equal(view.error, false);
  assert.equal(view.items.length, 2);
});

test("bozuk belge korunur", async () => {
  const f = fixture({ items: {} });
  let view;
  f.j.subscribe("a", v => { view = v; });
  await assert.rejects(f.j.load("a"));
  assert.equal(await f.j.record("a", entry), false);
  assert.equal(f.writes, 0);
  assert.match(view.writeReason, /bozuk/);
});

test("yalnız sunucuda olmayan belge boş sayılır", async () => {
  const f = fixture();
  f.cache = true;
  await assert.rejects(f.j.load("a"));
  f.cache = false;
  assert.deepEqual(await f.j.load("a"), []);
  await f.j.record("a", entry);
  assert.equal(f.data().items.length, 1);
});

test("20 eşzamanlı sinyal sürüm çakışmasına rağmen saklanır", async () => {
  const f = fixture({ items: [], extra: 7 });
  f.force = 1;
  await Promise.all(Array.from({ length: 20 }, (_, i) => f.j.record("a", { ...entry, base: String(i) })));
  assert.equal(f.conflicts, 1);
  assert.equal(f.attempts, 2);
  assert.equal(f.ids(), 20);
  assert.equal(f.data().extra, 7);
  assert.equal(new Set(f.data().items.map(it => it.id)).size, 20);
  assert.equal(new Set(f.data().items.map(it => it.base)).size, 20);
});

test("iki cihaz aynı sinyali bir kez yazar, ters yön ve 12 saat sınırı ayrı", async () => {
  const f = fixture();
  await Promise.all([f.j.record("a", entry), f.device().record("a", entry)]);
  assert.equal(f.data().items.length, 1);
  await f.j.record("a", { ...entry, verdict: "SAT" });
  f.now += 43200000;
  await f.j.record("a", entry);
  assert.equal(f.data().items.length, 3);
});

test("cevabı kaybolan yazma aynı kimlikle tek kez denenir", async () => {
  const f = fixture();
  f.lost = true;
  let view;
  f.j.subscribe("a", v => { view = v; });
  assert.equal(await f.j.record("a", entry), false);
  assert.equal(view.uncertain, 1);
  f.now += 86400000;
  await Promise.all([f.j.retry("a"), f.j.retry("a")]);
  assert.equal(f.attempts, 2);
  assert.equal(f.ids(), 1);
  assert.equal(f.writes, 1);
  assert.equal(f.data().items[0].id, "1");
});

test("fiyat beklenirken eklenen kayıt korunur", async () => {
  const f = fixture({ items: [pending] });
  f.fetch = async () => {
    await f.device().record("a", { ...entry, base: "B" });
    return response(hit);
  };
  await f.j.resolve("a");
  assert.deepEqual(f.data().items.map(it => it.status), ["TP", "bekliyor"]);
});

test("diğer cihazın sonucu değişmez", async () => {
  const f = fixture({ items: [pending] });
  f.fetch = async () => {
    f.fetch = async () => response(hit);
    await f.device().resolve("a");
    return response([[1000, 0, 111, 80, 91]]);
  };
  await f.j.resolve("a");
  assert.equal(f.data().items[0].status, "TP");
  assert.equal(f.writes, 1);
});

test("aynı kimlikte farklı sinyaller ayrılır, belirsizler korunur", async () => {
  const f = fixture({ items: [pending, pending, { ...pending, base: "B" }] });
  await f.j.resolve("a");
  assert.deepEqual(f.data().items.map(it => it.status), ["bekliyor", "bekliyor", "TP"]);
});

test("kuyruk kullanıcıya özel ve ilk zaman korunur", async () => {
  const f = fixture();
  f.error = true;
  await f.j.record("a", entry);
  f.error = false;
  f.now += 86400000;
  await f.j.retry("b");
  assert.equal(f.writes, 0);
  await f.j.retry("a");
  assert.equal(f.data().items[0].time, 100000);
  assert.equal(f.data("b"), undefined);
});

test("yalnız ekleme en eski kayıtları düşürür", async () => {
  const f = fixture({ items: Array.from({ length: 201 }, (_, i) => ({ ...pending, time: i })) });
  await f.j.resolve("a");
  assert.equal(f.data().items.length, 201);
  await f.j.record("a", entry);
  assert.equal(f.data().items.length, 200);
  assert.equal(f.data().items[0].time, 2);
});

test("fiyat hataları sayılır, başarılı yenilemede temizlenir", async () => {
  const f = fixture({ items: [pending, { ...pending, base: "B" }] });
  let view;
  f.j.subscribe("a", v => { view = v; });
  f.fetch = async url => {
    if (url.includes("BUSDT")) throw new Error("kesinti");
    return { ok: false };
  };
  await f.j.refresh("a");
  assert.equal(view.missing, 2);
  assert.equal(f.writes, 0);
  f.fetch = async () => response(hit);
  await f.j.refresh("a");
  assert.equal(view.missing, 0);
});

function fakeStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: i => [...data.keys()][i],
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
}

test("beş deneme tükenince sıra ilerler, yeniden deneme eksikleri tamamlar", async () => {
  const f = fixture();
  f.force = 5;
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    f.j.record("a", { ...entry, base: String(i) })));
  assert.equal(results.filter(Boolean).length, 0);
  assert.equal(f.attempts, 5);
  await f.j.retry("a");
  assert.equal(new Set(f.data().items.map(it => it.base)).size, 20);
});

test("ilk denemeden önce saklanır, iki sekme yalnız kendi kullanıcısının kuyruğunu tamamlar", async () => {
  const f = fixture(), storage = fakeStorage(), j = f.device({ storage });
  let view;
  j.subscribe("a", v => { view = v; });
  f.error = true;
  const first = j.record("a", entry);
  const second = j.record("a", { ...entry, base: "B" });
  assert.equal(f.attempts, 0);
  assert.equal(storage.length, 2);
  await Promise.all([first, second]);
  assert.equal(view.volatile, false);
  assert.equal(view.failed, 2);
  storage.setItem("journal:pending:a:broken", "{");
  storage.setItem("journal:pending:a:bad", '{"id":"bad"}');
  f.error = false;
  await f.device({ storage }).retry("b");
  assert.equal(f.writes, 0);
  await Promise.all([f.device({ storage }).retry("a"), f.device({ storage }).retry("a")]);
  assert.deepEqual(f.data().items.map(it => it.id), ["1", "2"]);
  assert.equal(f.writes, 1);
  assert.equal(storage.length, 2);
  assert.equal(storage.getItem("journal:pending:a:broken"), "{");
});

test("dolu depoda bellekte bekler ve kayıt sonrası görünür", async () => {
  const f = fixture(), storage = fakeStorage();
  storage.setItem = () => { throw new Error("dolu"); };
  const j = f.device({ storage });
  let view;
  j.subscribe("a", v => { view = v; });
  f.error = true;
  await j.record("a", entry);
  assert.equal(view.volatile, true);
  f.error = false;
  await j.retry("a");
  assert.equal(view.failed, 0);
  assert.deepEqual(view.items, f.data().items);
});

test("iki yenileme tek istek yapar, geç dönen sonuç yeni kaydı ezmez", async () => {
  const f = fixture({ items: [pending] });
  let view, finish, start, count = 0;
  const started = new Promise(resolve => { start = resolve; });
  f.j.subscribe("a", v => { view = v; });
  f.fetch = () => new Promise(resolve => { count++; finish = resolve; start(); });
  const one = f.j.refresh("a"), two = f.j.refresh("a");
  await started;
  assert.deepEqual(view.items, [pending]);
  await f.j.record("a", { ...entry, base: "B" });
  assert.equal(view.items.length, 2);
  finish(response([]));
  await Promise.all([one, two]);
  assert.equal(count, 1);
  assert.deepEqual(view.items, f.data().items);
  assert.equal(view.busy, false);
});

test("asılı fiyat isteği iptal edilir ve yeniden yenilenebilir", async () => {
  const f = fixture({ items: [pending] }), j = f.device({ timeoutMs: 5 });
  let view, signal;
  j.subscribe("a", v => { view = v; });
  f.fetch = (_, options) => { signal = options.signal; return new Promise(() => {}); };
  await j.refresh("a");
  assert.equal(signal.aborted, true);
  assert.equal(view.busy, false);
  assert.equal(view.missing, 1);
  f.fetch = async () => response(hit);
  await j.refresh("a");
  assert.equal(view.items[0].status, "TP");
});

test("boş mum iki saatten sonra sayılır, HTTP 400 kodu -1121 ayrıdır", async () => {
  const f = fixture({ items: [pending, { ...pending, base: "B" }] });
  let view;
  f.j.subscribe("a", v => { view = v; });
  f.fetch = async url => url.includes("BUSDT") ? { ok: false, status: 400, json: async () => ({ code: -1121 }) } : response([]);
  for (const age of [1800, 7200, 7201]) {
    f.now = (pending.time + age) * 1000;
    await f.j.refresh("a");
    assert.equal(view.missing, age > 7200 ? 1 : 0);
    assert.equal(view.unknown, 1);
    assert.equal(f.writes, 0);
  }
});

test("randomUUID yoksa rastgele baytlar kullanılır, kimlik hatası eşzamanlı fırlamaz", async () => {
  const f = fixture();
  const j = f.device({ uuid: undefined, crypto: { getRandomValues: bytes => bytes.fill(10) } });
  await j.record("a", entry);
  assert.equal(f.data().items[0].id, "0a".repeat(16));
  const broken = f.device({ uuid: undefined, crypto: {} });
  assert.equal(await broken.record("a", entry), false);
});

test("asılı işlem sırayı bırakır, geç onay görünümü ve hatayı değiştirmez", async () => {
  const f = fixture(), storage = fakeStorage();
  let finish, view;
  const j = f.device({ storage, writeTimeoutMs: 10, runTransaction: async fn => {
    const result = await f.run(fn);
    if (!finish) await new Promise(resolve => { finish = resolve; });
    return result;
  } });
  j.subscribe("a", v => { view = v; });
  assert.equal(await j.record("a", entry), false);
  assert.equal(view.failed, 1);
  assert.match(view.writeReason, /süresi/);
  const restored = f.device({ storage });
  let restoredView;
  restored.subscribe("a", v => { restoredView = v; });
  f.error = "permission-denied";
  const first = restored.retry("a");
  assert.equal(restoredView.failed, 0);
  assert.equal(await first, false);
  assert.equal(restoredView.uncertain, 1);
  f.error = false;
  await restored.retry("a");
  assert.equal(restored.retry("a"), undefined);
  assert.equal(restoredView.uncertain, 0);
  assert.equal(storage.length, 0);
  assert.equal(f.data().items.length, 1);
  await j.retry("a");
  assert.equal(f.attempts, 4);
  assert.equal(storage.length, 0);
  await j.record("a", { ...entry, base: "B" });
  f.error = true;
  await j.refresh("a");
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.error, true);
  assert.equal(view.busy, false);
  assert.equal(view.items.length, 2);
  assert.deepEqual(view.items, f.data().items);
});

test("ters depo sırasından 00 ve 16 kalır", async () => {
  const f = fixture(), storage = fakeStorage();
  for (const hour of [8, 16, 0]) {
    const id = String(hour);
    storage.setItem("journal:pending:a:" + id, JSON.stringify({ ...pending, id, time: hour * 3600 }));
  }
  await f.device({ storage }).retry("a");
  assert.deepEqual(f.data().items.map(it => it.id), ["0", "16"]);
  assert.equal(storage.length, 0);
  assert.equal(f.attempts, 1);
});

test("geç tamamlanan yazmayı yenileme doğrular ve kuyruğu temizler", async () => {
  const f = fixture(), storage = fakeStorage();
  let finish, view;
  const j = f.device({ storage, writeTimeoutMs: 10, runTransaction: fn => finish ? f.run(fn) :
    new Promise(resolve => { finish = () => resolve(f.run(fn)); }) });
  j.subscribe("a", v => { view = v; });
  await j.record("a", entry);
  assert.equal(view.uncertain, 1);
  for (const code of ["unavailable", "permission-denied"]) {
    f.error = code;
    assert.equal(await j.retry("a"), false);
    assert.equal(view.uncertain, 1);
  }
  f.error = false;
  finish();
  await new Promise(resolve => setImmediate(resolve));
  await j.refresh("a");
  assert.equal(storage.length, 0);
  assert.equal(view.failed, 0);
  assert.equal(view.uncertain, 0);
  assert.equal(view.writeReason, undefined);
  assert.equal(j.retry("a"), undefined);
});

test("geçici hatada yazma sürerken gelen sinyal ilk partiyi de taşır", async () => {
  const f = fixture();
  let second;
  const j = f.device({ runTransaction: async fn => {
    if (second) return f.run(fn);
    second = j.record("a", { ...entry, base: "B" });
    throw { code: "unavailable" };
  } });
  assert.equal(await j.record("a", entry), false);
  assert.equal(await second, true);
  assert.deepEqual(f.data().items.map(it => it.base), ["A", "B"]);
});

test("geçersiz kayıt sürerken gelen sinyal ve sonraki parti hatalı kaydı atlar", async () => {
  const f = fixture();
  let second;
  f.invalid = "A";
  const j = f.device({ runTransaction: fn => {
    second ??= j.record("a", { ...entry, base: "B" });
    return f.run(fn);
  } });
  assert.equal(await j.record("a", entry), false);
  assert.equal(await second, true);
  await j.record("a", { ...entry, base: "C" });
  await j.retry("a", true);
  assert.equal(f.attempts, 3);
  assert.deepEqual(f.data().items.map(it => it.base), ["B", "C"]);
});

test("iki kayıtlı partide yalnız geçersiz kayıt bekler", async () => {
  const f = fixture(), storage = fakeStorage(), j = f.device({ storage });
  f.invalid = "A";
  await Promise.all([j.record("a", entry), j.record("a", { ...entry, base: "B" })]);
  assert.equal(f.attempts, 3);
  assert.equal(storage.length, 1);
  assert.equal(JSON.parse(storage.getItem(storage.key(0))).base, "A");
  assert.equal(f.data().items[0].base, "B");
});

test("20 kayıt birlikte denenir, kalıcı hata elle yeniden denenir", async () => {
  for (const code of ["permission-denied", "invalid-journal", "invalid-argument", "unauthenticated"]) {
    const f = fixture(), storage = fakeStorage(), j = f.device({ storage });
    let view;
    j.subscribe("a", v => { view = v; });
    f.error = code;
    await Promise.all(Array.from({ length: 20 }, (_, i) => j.record("a", { ...entry, base: String(i) })));
    assert.equal(view.failed, 20);
    assert.equal(view.uncertain, 0);
    assert.ok(view.writeReason);
    assert.equal(storage.length, 20);
    f.now += 600000;
    f.error = false;
    await j.retry("a", true);
    const attempts = code === "invalid-argument" ? 21 : 1;
    assert.equal(f.attempts, attempts);
    await j.retry("a");
    assert.equal(f.attempts, attempts + 1);
    assert.equal(view.items.length, 20);
    assert.equal(view.failed, 0);
    assert.equal(storage.length, 0);
  }
});

test("geçici hata aralığı beş dakikada sınırlanır ve başarıda sıfırlanır", async () => {
  const f = fixture();
  f.error = "unavailable";
  await f.j.record("a", entry);
  for (const seconds of [30, 60, 120, 240, 300, 300]) {
    const before = f.attempts;
    f.now += seconds * 1000 - 1;
    await f.j.retry("a", true);
    assert.equal(f.attempts, before);
    f.now++;
    await f.j.retry("a", true);
    assert.equal(f.attempts, before + 1);
  }
  f.error = false;
  await f.j.retry("a");
  f.error = "unavailable";
  await f.j.record("a", { ...entry, base: "B" });
  f.now += 30000;
  f.error = false;
  await f.j.retry("a", true);
  assert.equal(f.data().items.length, 2);
});

test("fiyat beklerken sürüm değişse de değerlendirme hatası yenilemeye kadar kalır", async () => {
  const f = fixture({ items: [pending] });
  let view;
  f.j.subscribe("a", v => { view = v; });
  f.fetch = async () => {
    await f.j.record("a", { ...entry, base: "B" });
    f.error = true;
    return response(hit);
  };
  await f.j.refresh("a");
  assert.equal(view.error, true);
  f.error = false;
  await f.j.record("a", { ...entry, base: "C" });
  assert.equal(view.error, true);
  f.fetch = async () => response(hit);
  await f.j.refresh("a");
  assert.equal(view.error, false);
  assert.equal(view.items.length, 3);
});

test("diğer 400 kodları ve asılı hata gövdesi fiyat hatasıdır", async () => {
  const f = fixture({ items: [pending] }), j = f.device({ timeoutMs: 5 });
  let view;
  j.subscribe("a", v => { view = v; });
  for (const json of [async () => ({ code: -1100 }), () => new Promise(() => {})]) {
    f.fetch = async () => ({ ok: false, status: 400, json });
    await j.refresh("a");
    assert.equal(view.unknown, 0);
    assert.equal(view.missing, 1);
    assert.equal(view.busy, false);
  }
});

// Önceki App.jsx değerlendirmesinin bağımsız karşılığı.
function previous(it, rows, ms) {
  const age = ms / 1000 - it.time;
  if (!rows.length) {
    if (age > 14 * 86400) {
      it.status = "VERİ YOK";
      it.resolvedAt = Math.floor(ms / 1000);
    }
    return it;
  }
  const long = it.verdict === "AL";
  let count = 0;
  for (const k of rows) {
    const high = +k[2], low = +k[3], close = +k[4];
    count++;
    if (long ? low <= it.stop : high >= it.stop) {
      it.status = "STOP";
      it.resultPct = ((long ? it.stop - it.price : it.price - it.stop) / it.price) * 100;
    } else if (long ? high >= it.tp1 : low <= it.tp1) {
      it.status = "TP";
      it.resultPct = ((long ? it.tp1 - it.price : it.price - it.tp1) / it.price) * 100;
    } else if (count >= 72) {
      it.status = "ZAMAN";
      it.resultPct = ((long ? close - it.price : it.price - close) / it.price) * 100;
    } else continue;
    it.resolvedAt = Math.floor(+k[0] / 1000);
    return it;
  }
  if (rows.length < 72 && age > 4 * 86400) {
    const close = +rows[rows.length - 1][4];
    it.status = "ZAMAN";
    it.resultPct = ((long ? close - it.price : it.price - close) / it.price) * 100;
    it.resolvedAt = Math.floor(ms / 1000);
  }
  return it;
}

test("AL ve SAT için önceki sonuç, yüzde ve zaman birebir korunur", () => {
  const flat = Array.from({ length: 72 }, (_, i) => [i * 3600000, 0, "105", "97", "101.7"]);
  const both = [1999, 0, 110, 90, 102];
  for (const it of [pending, { ...pending, verdict: "SAT", stop: 110, tp1: 90 }]) {
    for (const rows of [[], hit, [[1999, 0, 105, 90, 93]], [both], flat.slice(1),
      flat, [...flat, both], [...flat.slice(1), both]]) {
      for (const age of [345600, 345601, 1209600, 1209601]) {
        const ms = (age + it.time) * 1000;
        assert.deepEqual({ ...it, ...evaluate(it, rows, ms) }, previous({ ...it }, rows, ms));
      }
    }
  }
});
