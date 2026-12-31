import test from "node:test";
import assert from "node:assert/strict";
import { connectSync, confirmAlarms, pendingTrade, usableTrade, settleDraft, removeAlarm,
  writableDraft, draftValue, pendingAlarm, addAlarm,
  accountSession, flushDrafts, datedTrade, tradeMatch, receiveDrafts, canAbandon } from "../src/sync.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
const trade = { id: "a", coin: "BTC", amount: 1, price: 100, ts: 1, type: "buy", extra: 42 };

function fake(kind, data) {
  const server = { data, writes: [], calls: 0 };
  const snap = (value, metadata = {}) => ({
    metadata, exists: () => value !== undefined, data: () => value,
  });
  const ref = {};
  server.channel = connectSync({
    kind, ref, timeout: 30,
    status(message) { server.message = message; },
    receive(value) { server.screen = value; },
    listen(target, options, next, fail) {
      assert.equal(target, ref);
      assert.equal(options.includeMetadataChanges, true);
      server.emit = (metadata, value = server.data) => next(snap(value, metadata));
      server.fail = fail;
      return () => { server.closed = true; };
    },
    arrayUnion: item => list => [...list, item],
    arrayRemove: item => list => list.filter(x => x !== item),
    async transact(fn) {
      server.calls++;
      if (server.reject) throw new Error("denied");
      await fn({
        async get(target) {
          assert.equal(target, ref);
          await server.pause;
          return snap(server.data);
        },
        set(target, value) {
          assert.equal(target, ref);
          assert.equal(server.data, undefined);
          server.data = value;
          server.writes.push(value);
        },
        update(target, patch) {
          assert.equal(target, ref);
          const [field] = Object.keys(patch);
          const op = patch[field];
          if (kind !== "settings") assert.equal(typeof op, "function");
          server.data = { ...server.data, [field]: typeof op === "function" ? op(server.data[field]) : op };
          server.writes.push(patch);
        },
      });
    },
  });
  return server;
}

for (const kind of ["coins", "tx", "settings"]) {
  test(kind + " sadece doğrulanmış yoklukta oluşturulur", async () => {
    const s = fake(kind);
    s.emit({ fromCache: true });
    s.emit({ hasPendingWrites: true });
    assert.equal(await s.channel.save({}), false);
    assert.equal(s.calls, 0);
    assert.ok(s.message);
    s.emit();
    s.emit();
    await tick();
    assert.equal(s.writes.length, 1);
    assert.deepEqual(s.data[kind], kind === "coins" ? ["BTC", "ETH", "SOL"] : kind === "tx" ? [] : undefined);
    if (kind === "settings") assert.equal(s.data.onboarded, false);
    s.emit();
    assert.equal(s.screen, s.data);
    assert.equal(s.calls, 1);
  });

  test(kind + " oluşturma yarışında sunucudaki belge korunur", async () => {
    const s = fake(kind);
    s.emit();
    s.data = { tx: [trade], coins: ["X"], capital: "9" };
    await tick();
    assert.equal(s.writes.length, 0);
  });

  test(kind + " bozuk belge hem dinleyicide hem işlemde reddedilir", async () => {
    const invalid = { tx: {}, coins: null, alarms: "bad" };
    const s = fake(kind, invalid);
    s.emit();
    assert.equal(await s.channel.save({}), false);
    assert.equal(s.calls, 0);
    const t = fake(kind, { tx: [], coins: [], alarms: [] });
    t.emit();
    t.data = invalid;
    assert.equal(await t.channel.save({ field: "capital", value: "2", add: kind === "tx" ? trade : "ETH" }), false);
    assert.equal(t.writes.length, 0);
    assert.match(t.message, /geçersiz/);
  });
}

for (const [kind, item, other, id] of [
  ["tx", trade, { ...trade, id: "b" }, "a"],
  ["coins", "BTC", "ETH", "BTC"],
]) {
  test(kind + " eşzamanlı ve tekrarlı değişiklikler", async () => {
    const s = fake(kind, { [kind]: [], unknown: 7 });
    s.emit();
    s.data = { ...s.data, [kind]: [other] };
    for (let i = 0; i < 2; i++) assert.ok(await s.channel.save({ add: item }));
    assert.deepEqual(s.data, { [kind]: [other, item], unknown: 7 });
    assert.ok(await s.channel.save({ remove: id }));
    assert.equal(await s.channel.save({ remove: id }), true);
    assert.deepEqual(s.data, { [kind]: [other], unknown: 7 });
    assert.equal(s.writes.length, 2);
  });
}

test("eski işlemler görünür, kimliksiz silme ve ekleme eski veriyi bozmaz", async () => {
  const legacy = [{ price: "100" }, { amount: "2" }];
  const tx = [null, ...legacy, 7];
  const s = fake("tx", { tx });
  s.emit();
  assert.deepEqual(s.screen.tx, legacy);
  await s.channel.save({ remove: undefined });
  assert.equal(s.writes.length, 0);
  assert.ok(await s.channel.save({ add: trade }));
  assert.deepEqual(s.data.tx, [null, ...legacy, 7, trade]);
  assert.equal(await s.channel.save({ add: { ...trade, id: "b", price: "100" } }), false);
  assert.equal(s.writes.length, 1);
});

test("yinelenen semboller ve eski alarmlar eklemeyi engellemez", async () => {
  const c = fake("coins", { coins: ["BTC", null, "BTC"] });
  c.emit();
  assert.deepEqual(c.screen.coins, ["BTC", "BTC"]);
  assert.ok(await c.channel.save({ add: "ETH" }));
  assert.deepEqual(c.data.coins, ["BTC", null, "BTC", "ETH"]);
  const alarm = { id: 1, coin: "ETH", dir: "above", level: 2, fired: false };
  const s = fake("settings", { alarms: [null, {}, false], capital: false });
  s.emit();
  assert.deepEqual(s.screen.alarms, [{}]);
  assert.ok(await s.channel.save({ field: "alarms", value: list => [...list, alarm] }));
  assert.deepEqual(s.data.alarms, [null, {}, false, alarm]);
  assert.equal(await s.channel.save({ field: "alarms", value: list => [...list, {}] }), false);
  assert.equal(s.writes.length, 1);
});

test("ayar yalnız değişen alanı gönderir, sunucu onayı beklenir", async () => {
  const s = fake("settings", { riskPct: 1, extra: true });
  s.emit();
  s.data = { ...s.data, riskPct: 2 };
  assert.ok(await s.channel.save({ field: "capital", value: "15" }));
  assert.deepEqual(s.writes, [{ capital: "15" }]);
  s.emit({ hasPendingWrites: true });
  assert.equal(s.screen.capital, undefined);
  s.emit();
  assert.deepEqual(s.screen, { riskPct: 2, extra: true, capital: "15" });
});

test("hesap kapanışı veya dinleme hatası devam eden yazmayı durdurur", async () => {
  for (const close of [true, false]) {
    const s = fake("coins", { coins: ["ETH"] });
    s.emit();
    const pending = s.channel.save({ add: "BTC" });
    await Promise.resolve();
    if (close) s.channel.close();
    else s.fail();
    assert.equal(await pending, false);
    assert.equal(await s.channel.save({ add: "X" }), false);
    assert.equal(s.writes.length, 0);
    if (!close) assert.match(s.message, /dinlenemiyor/);
    const next = fake("coins", { coins: [] });
    next.emit();
    s.emit({}, { coins: ["Y"] });
    assert.deepEqual(next.screen.coins, []);
    assert.deepEqual(s.screen.coins, ["ETH"]);
    assert.equal(next.calls, 0);
  }
});

test("başarısız ve askıda kalan kayıt ekrana yansımaz", async () => {
  const s = fake("tx", { tx: [] });
  s.emit();
  s.reject = true;
  assert.equal(await s.channel.save({ add: trade }), false);
  assert.equal(s.message, "Kayıt doğrulanamadı.");
  s.reject = false;
  let release;
  s.pause = new Promise(resolve => { release = resolve; });
  assert.equal(await s.channel.save({ add: trade }), false);
  assert.match(s.message, /doğrulanamadı/);
  release();
  await tick();
  assert.deepEqual(s.screen.tx, []);
  assert.equal(s.writes.length, 0);
});

test("alarm yalnız sunucu tetiklemeyi doğrulayınca yeniden kurulabilir", () => {
  const sent = new Set(["a"]);
  confirmAlarms(sent, []);
  confirmAlarms(sent, [{ id: "a", fired: false }]);
  assert.ok(sent.has("a"));
  confirmAlarms(sent, [{ id: "a", fired: true }]);
  assert.ok(!sent.has("a"));
});

test("belirsiz ekleme aynı formda aynı işlemle yinelenir", async () => {
  const fields = { coin: "BTC", type: "buy", amount: 1, price: 100, fee: 0 };
  const first = pendingTrade(null, fields, "");
  const retry = pendingTrade(first, { ...fields }, "");
  assert.equal(retry.trade, first.trade);
  const s = fake("tx", { tx: [first.trade] });
  s.emit();
  assert.ok(await s.channel.save({ add: retry.trade }));
  assert.equal(s.writes.length, 0);
  assert.equal(pendingTrade(first, fields, "2026-01-01"), null);
  const other = { ...fields, amount: 2 };
  assert.equal(pendingTrade(first, other, ""), null);
  assert.equal(pendingTrade(first, fields, ""), first);
  assert.equal(canAbandon(first, [first.trade], false), false);
  assert.equal(canAbandon(first, [], true), false);
  assert.equal(canAbandon(first, [], false), true);
  const session = sessions()("a");
  session.pending(first);
  session.pending(null);
  assert.equal(session.pending(), null);
  assert.equal(pendingTrade(session.pending(), other, "").trade.amount, 2);
  s.channel.close();
  assert.equal(s.channel.writable(), false);
});

test("başarıdan sonra geciken görüntüye kadar değer uyarısız kalır", async () => {
  const capital = { value: "15", status: "Kaydediliyor" };
  const server = { data: { capital: "10" }, versions: { capital: 1 } };
  const same = receiveDrafts({ capital }, server, { capital: "10", riskPct: "2" });
  const saved = settleDraft(same.drafts, "capital", capital, true,
    same.server.versions.capital !== server.versions.capital);
  assert.deepEqual(saved.capital, { value: "15", status: "" });
  const session = sessions()("a");
  session.drafts(saved);
  assert.deepEqual(session.drafts(), {});
  assert.equal(await flushDrafts({ current: saved }, () => assert.fail()), true);
  assert.equal(receiveDrafts(saved, same.server, { capital: "15" }).drafts.capital, undefined);
});

test("eski yanıt daha yeni sunucu veya kullanıcı değerini ezmez", () => {
  const riskPct = { value: "2", status: "Kaydediliyor" };
  const server = { data: { riskPct: "1" }, versions: { riskPct: 1 } };
  const next = receiveDrafts({ riskPct }, server, { riskPct: "3" });
  const changed = next.server.versions.riskPct !== server.versions.riskPct;
  assert.equal(settleDraft(next.drafts, "riskPct", riskPct, true, changed).riskPct, undefined);
  const edited = { riskPct: { value: "4", status: "Kaydedilmedi" } };
  assert.equal(settleDraft(edited, "riskPct", riskPct, true, changed), edited);
  assert.equal(receiveDrafts(edited, next.server, { riskPct: "2" }).drafts, edited);
});

test("kapalı kanalda taslak kalır, başka alan veya eski yanıt silemez", async () => {
  const s = fake("settings", {});
  s.channel.close();
  const capital = { value: "15", status: "Kaydediliyor" };
  const riskPct = { value: "2", status: "Kaydediliyor" };
  const ok = await s.channel.save({ field: "capital", value: capital.value });
  const failed = settleDraft({ capital, riskPct }, "capital", capital, ok);
  const done = settleDraft(failed, "riskPct", riskPct, true, true);
  assert.deepEqual(done.capital, { value: "15", status: "Kaydedilmedi" });
  assert.equal(done.riskPct, undefined);
  assert.equal(settleDraft(done, "capital", capital, true), done);
});

test("eksik işlemler görüntüde kalır, toplama katılmaz", () => {
  const tx = [trade, { ...trade, amount: "1" }, { coin: "BTC", amount: 2 }];
  const s = fake("tx", { tx });
  s.emit();
  assert.deepEqual(s.screen.tx.filter(usableTrade), [trade]);
  assert.equal(s.screen.tx.length, 3);
  assert.equal(s.writes.length, 0);
});

test("tekrarlı kimlik silinemez", async () => {
  for (const tx of [[trade, trade], [trade, { ...trade, price: 2 }]]) {
    const s = fake("tx", { tx });
    s.emit();
    assert.equal(await s.channel.save({ remove: trade.id }), false);
    assert.match(s.message, /Silinemedi/);
    assert.equal(s.writes.length, 0);
    assert.throws(() => removeAlarm(tx, trade.id), /ambiguous-delete/);
  }
});

function sessions() {
  const values = new Map();
  const storage = { getItem: k => values.get(k), setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  return uid => accountSession(uid, () => storage);
}

test("yenilemeden sonra yalnız aynı kullanıcı aynı işlem kimliği ve zamanı ile dener", () => {
  const open = sessions();
  const fields = { coin: "BTC", type: "buy", amount: 1, price: 100, fee: 0 };
  const item = pendingTrade(null, fields, "");
  open("a").pending(item);
  assert.equal(open("b").pending(), null);
  const restored = open("a").pending();
  assert.deepEqual(restored, item);
  assert.equal(pendingTrade(restored, fields, ""), restored);
  assert.equal(tradeMatch([], restored.trade), "missing");
  assert.equal(tradeMatch([item.trade], restored.trade), "same");
  open("a").pending(null);
  assert.equal(open("a").pending(), null);
});

test("kapalı veya bozuk oturum deposu uygulamayı durdurmaz", () => {
  for (const storage of [() => { throw new Error(); }, () => ({ getItem: () => "{" })]) {
    const session = accountSession("a", storage);
    session.pending(null);
    assert.equal(session.pending(), null);
    assert.deepEqual(session.drafts(), {});
  }
});

test("çıkış iki yazmayı bekler, başarısız taslak yalnız sahibine döner", async () => {
  const open = sessions();
  const state = { current: { capital: { value: "10" }, riskPct: { value: "2" } } };
  const flush = ok => flushDrafts(state, async field => {
    await tick();
    state.current = settleDraft(state.current, field, state.current[field], ok || field === "riskPct");
    open("a").drafts(state.current);
  });
  assert.equal(await flush(false), false);
  assert.deepEqual(open("b").drafts(), {});
  const restored = open("a").drafts();
  assert.deepEqual(restored, { capital: { value: "10", status: "Kaydedilmedi", restored: true } });
  assert.equal(writableDraft(restored.capital), false);
  assert.equal(draftValue(restored.capital, "25"), "25");
  assert.equal(await flushDrafts({ current: restored }, () => assert.fail()), false);
  assert.equal(writableDraft(state.current.capital), true);
  assert.equal(draftValue(state.current.capital, "25"), "10");
  assert.equal(await flush(true), true);
  assert.deepEqual(open("a").drafts(), {});
});

test("belirsiz alarm aynı kimlikle tekrar gönderilir, tetiklenmiş kayıt korunur", async () => {
  const form = { coin: "BTC", dir: "above", level: 100 };
  const first = pendingAlarm(null, form, "a");
  const retry = pendingAlarm(first, { ...form }, "b");
  assert.equal(retry, first);
  assert.equal(pendingAlarm(first, { ...form, level: 101 }, "b").id, "b");
  const s = fake("settings", { alarms: [] });
  s.emit();
  const save = alarm => s.channel.save({ field: "alarms", value: items => addAlarm(items, alarm) });
  assert.equal(await save(first), true);
  s.data.alarms = [{ ...first, fired: true, firedAt: 123 }];
  assert.equal(await save(retry), true);
  assert.equal(await save({ ...retry, dir: "below" }), false);
  assert.equal(s.data.alarms[0].fired, true);
  assert.equal(s.writes.length, 1);
});

test("geçersiz yön hesaplara, geçersiz zaman geçmişe girmez", () => {
  for (const type of [undefined, "other", "BUY"]) assert.equal(usableTrade({ ...trade, type }), false);
  for (const ts of [NaN, Infinity, "1", null]) {
    const row = { ...trade, ts };
    assert.ok(usableTrade(row));
    assert.equal(datedTrade(row), false);
  }
  assert.ok(datedTrade(trade));
});

test("aynı kimlikte farklı içerik veya birden çok eşleşme reddedilir", async () => {
  for (const tx of [[{ ...trade, amount: 2 }], [trade, trade]]) {
    const s = fake("tx", { tx });
    s.emit();
    let reason;
    assert.equal(await s.channel.save({ add: trade, onReject: msg => { reason = msg; } }), false);
    assert.equal(reason, "Aynı kimlikte farklı kayıt var.");
    assert.equal(s.message, reason);
    assert.equal(s.writes.length, 0);
  }
});

test("zaten silinmiş işlem ve alarm yazılmaz, boş kimlik reddedilir", async () => {
  for (const kind of ["tx", "settings"]) {
    const s = fake(kind, kind === "tx" ? { tx: [] } : {});
    s.emit();
    const remove = id => s.channel.save(kind === "tx" ? { remove: id }
      : { field: "alarms", value: items => removeAlarm(items, id) });
    assert.equal(await remove("a"), true);
    assert.equal(s.message, "");
    for (const id of ["", " ", null, undefined]) assert.equal(await remove(id), false);
    assert.equal(s.writes.length, 0);
  }
});
