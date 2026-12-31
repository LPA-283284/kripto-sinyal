function readItems(snap) {
  if (snap.metadata?.fromCache) throw new Error("Günlük sunucudan doğrulanamadı");
  if (!snap.exists()) return [];
  const items = snap.data()?.items;
  if (!Array.isArray(items) || items.some(it => !it || typeof it.base !== "string" || !Number.isFinite(it.time)))
    throw Object.assign(new Error("Günlük biçimi bozuk"), { code: "invalid-journal" });
  return items;
}

// Eski kimlikler tekil olmayabilir. Yalnız değişmeyen sinyal alanlarını kullan.
function identity(it) {
  return JSON.stringify([it.id, it.time, it.base, it.verdict, it.iv, it.price,
    it.stop, it.tp1, it.rule, it.conf, it.regime]);
}

function uniqueKeys(items) {
  const seen = new Set(), unique = new Set();
  for (const item of items) {
    const key = identity(item);
    if (seen.has(key)) unique.delete(key);
    else unique.add(key);
    seen.add(key);
  }
  return unique;
}

export function evaluate(it, candles, now) {
  if (!Array.isArray(candles) || !candles.length) {
    return now / 1000 - it.time > 14 * 86400
      ? { status: "VERİ YOK", resolvedAt: Math.floor(now / 1000) } : null;
  }
  const long = it.verdict === "AL";
  function result(status, price, time) {
    const resultPct = ((long ? price - it.price : it.price - price) / it.price) * 100;
    return { status, resultPct, resolvedAt: Math.floor(time / 1000) };
  }
  for (let i = 0; i < candles.length; i++) {
    const k = candles[i], high = +k[2], low = +k[3];
    if (long ? low <= it.stop : high >= it.stop) return result("STOP", it.stop, +k[0]);
    if (long ? high >= it.tp1 : low <= it.tp1) return result("TP", it.tp1, +k[0]);
    if (i === 71) return result("ZAMAN", +k[4], +k[0]);
  }
  return now / 1000 - it.time > 4 * 86400
    ? result("ZAMAN", +candles[candles.length - 1][4], now) : null;
}

const journalCodes = new Set(["invalid-journal", "permission-denied", "aborted", "unavailable",
  "deadline-exceeded", "resource-exhausted", "unauthenticated", "invalid-argument", "internal",
  "cancelled", "unknown", "not-found", "already-exists", "failed-precondition", "out-of-range",
  "unimplemented", "data-loss"]);

function reason(error) {
  const code = error?.code;
  console.warn(journalCodes.has(code) ? code : "journal-error");
  if (code === "permission-denied") return "Günlüğe erişim izni yok.";
  if (code === "invalid-journal") return "Günlük belgesinin biçimi bozuk.";
  if (code === "invalid-argument") return "Günlük kaydındaki bir değer geçersiz.";
  if (code === "unauthenticated") return "Oturum doğrulanamadı.";
  if (code === "deadline-exceeded") return "Günlük işleminin süresi doldu.";
  return "";
}

function newId(crypto) {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export function createJournal({ runTransaction, getDoc, ref, fetch, now, uuid, rule, storage,
  crypto = globalThis.crypto, timeoutMs = 15000, writeTimeoutMs = 20000 }) {
  const users = new Map();
  function state(uid) {
    if (!users.has(uid)) users.set(uid, {
      queue: new Map(), listeners: new Set(), view: { uid, items: null },
      tail: Promise.resolve(), version: 0, delay: 0, retryAt: 0,
    });
    return users.get(uid);
  }
  function publish(s, patch) {
    s.view = { ...s.view, ...patch };
    for (const listener of s.listeners) listener(s.view);
  }
  function subscribe(uid, listener) {
    const s = state(uid);
    s.listeners.add(listener);
    listener(s.view);
    return () => s.listeners.delete(listener);
  }
  async function load(uid) {
    return readItems(await getDoc(ref(uid)));
  }
  function update(uid, change, onSet) {
    const s = state(uid);
    const write = s.tail.then(async () => {
      let timer;
      try {
        return await Promise.race([runTransaction(transaction), new Promise((_, reject) => {
          timer = setTimeout(() => reject({ code: "deadline-exceeded" }), writeTimeoutMs);
        })]);
      } finally { clearTimeout(timer); }
    }).then(items => {
      s.version++;
      publish(s, { items });
      return items;
    });
    async function transaction(tx) {
      const doc = ref(uid);
      const items = readItems(await tx.get(doc));
      const next = change(items);
      if (next !== items) {
        onSet?.();
        tx.set(doc, { items: next }, { merge: true });
      }
      return next;
    }
    s.tail = write.catch(() => {});
    return write;
  }
  const prefix = uid => "journal:pending:" + encodeURIComponent(uid) + ":";
  function restore(uid, s) {
    if (!storage) return;
    const start = prefix(uid);
    try {
      const keys = Array.from({ length: storage.length }, (_, i) => storage.key(i));
      for (const key of keys) {
        if (!key?.startsWith(start) || s.queue.has(key)) continue;
        try {
          const entry = JSON.parse(storage.getItem(key));
          if (typeof entry?.id !== "string" || !entry.id || key !== start + entry.id ||
              typeof entry.base !== "string" || !entry.base || !["AL", "SAT"].includes(entry.verdict) ||
              entry.status !== "bekliyor" || !Number.isInteger(entry.time) ||
              ![entry.price, entry.stop, entry.tp1].every(Number.isFinite)) continue;
          s.queue.set(key, { key, entry, saved: true, uncertain: true });
        } catch { /* Bozuk kaydı yerinde bırak. */ }
      }
    } catch { /* Depo kapalıysa bellektekiler yine denenir. */ }
  }
  function notifyQueue(s) {
    const jobs = [...s.queue.values()], failed = jobs.filter(j => j.failed);
    publish(s, { failed: failed.length, volatile: failed.some(j => !j.saved),
      saving: jobs.some(j => !j.saved && !j.failed), writing: !!(s.active || s.next),
      uncertain: failed.filter(j => j.uncertain).length,
      writeReason: failed.find(j => j.reason)?.reason });
  }
  function remove(s, job) {
    s.queue.delete(job.key);
    if (job.saved) {
      try { storage.removeItem(job.key); } catch { /* Aynı kimlikle tekrar denenebilir. */ }
    }
  }
  function save(job) {
    if (!storage || job.saved) return;
    try {
      storage.setItem(job.key, JSON.stringify(job.entry));
      job.saved = true;
    } catch { job.saved = false; }
  }
  function schedule(uid, s) {
    // Aynı turdaki sinyalleri birleştir. Yazma sırasında gelenler sonraki partiyi bekler.
    return s.next ??= Promise.resolve(s.active).then(async () => {
      s.active = s.next;
      s.next = null;
      const batch = [...s.queue.values()].filter(j => !j.permanent).sort((a, b) =>
        a.entry.time - b.entry.time || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      try {
        return !batch.length || await writeBatch(batch);
      } finally {
        s.active = null;
        if ([...s.queue.values()].some(j => j.failed && !j.permanent)) {
          s.delay = Math.min((s.delay || 15000) * 2, 300000);
          s.retryAt = now() + s.delay;
        } else s.delay = s.retryAt = 0;
        notifyQueue(s);
      }
    });
    async function writeBatch(batch) {
      let setCalled = false;
      try {
        await update(uid, items => {
          const next = [...items];
          for (const { entry } of batch) {
            if (!next.some(it => it.id === entry.id ||
              (it.base === entry.base && it.verdict === entry.verdict &&
               Math.abs(it.time - entry.time) < 12 * 3600))) next.push(entry);
          }
          // 200 sınırında düşen kayıtlar belgede izlenmediğinden tekrarlanan parti farklı seçim yapabilir.
          return next.length === items.length ? items : next.sort((a, b) => a.time - b.time).slice(-200);
        }, () => { setCalled = true; });
        for (const job of batch) remove(s, job);
        return true;
      } catch (error) {
        if (setCalled) for (const job of batch) job.uncertain = true;
        if (error?.code === "invalid-argument" && batch.length > 1) {
          let ok = true;
          for (const job of batch) if (s.queue.has(job.key) && !await writeBatch([job])) ok = false;
          return ok;
        }
        const message = reason(error);
        const permanent = ["permission-denied", "invalid-journal", "invalid-argument", "unauthenticated"].includes(error?.code);
        for (const job of batch) Object.assign(job, { failed: true, reason: message, permanent,
          uncertain: job.uncertain || !permanent });
        return false;
      }
    }
  }
  async function record(uid, signal) {
    try {
      return enqueue(uid, signal);
    } catch (error) {
      publish(state(uid), { recordError: reason(error) || "Sinyal kuyruğa eklenemedi." });
      return false;
    }
  }
  function enqueue(uid, signal) {
    if (!uid || !signal?.stop || !signal.tp1) return;
    const job = { entry: {
      ...signal, regime: signal.regime || "?", conf: signal.conf || "?", rule,
      id: uuid ? uuid() : newId(crypto), time: Math.floor(now() / 1000),
      status: "bekliyor", resultPct: null, resolvedAt: null,
    } };
    const s = state(uid);
    if (!s.next) restore(uid, s);
    job.key = prefix(uid) + job.entry.id;
    s.queue.set(job.key, job);
    save(job);
    if (s.view.recordError) publish(s, { recordError: "" });
    const result = schedule(uid, s);
    if (!job.saved || s.view.failed) notifyQueue(s);
    return result;
  }
  function retry(uid, automatic = false) {
    const s = state(uid);
    if (automatic && now() < s.retryAt) return;
    if (s.next || s.active) return s.next || s.active;
    restore(uid, s);
    const jobs = [...s.queue.values()].filter(j => !automatic || !j.permanent);
    if (!jobs.length) return;
    for (const job of jobs) { job.permanent = false; save(job); }
    const result = schedule(uid, s);
    notifyQueue(s);
    return result;
  }

  async function prices(url) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        fetch(url, { signal: controller.signal }).then(async r =>
          ({ unknown: r.status === 400 && (await r.json())?.code === -1121,
            ok: r.ok, candles: r.ok ? await r.json() : null })),
        new Promise((_, reject) => {
          timer = setTimeout(() => { controller.abort(); reject(new Error("timeout")); }, timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }

  async function resolve(uid) {
    const s = state(uid);
    const version = s.version;
    const items = await load(uid);
    for (const item of items) {
      const job = s.queue.get(prefix(uid) + item.id);
      if (job && job.entry.id === item.id) remove(s, job);
    }
    notifyQueue(s);
    if (version === s.version) publish(s, { items });
    const unique = uniqueKeys(items), changes = new Map();
    let missing = 0, ambiguous = 0;
    const unknown = new Set();
    for (const it of items) {
      if (it.status !== "bekliyor") continue;
      const key = identity(it);
      if (!unique.has(key)) { ambiguous++; continue; }
      try {
        const url = `https://api.binance.com/api/v3/klines?symbol=${it.base}USDT&interval=1h&startTime=${(it.time + 1) * 1000}&limit=100`;
        const r = await prices(url);
        if (r.unknown) { unknown.add(it.base); continue; }
        if (!r.ok) { missing++; continue; }
        const candles = r.candles, time = now();
        const result = evaluate(it, candles, time);
        if (!Array.isArray(candles) || (!candles.length && time / 1000 - it.time > 7200)) missing++;
        if (result) changes.set(key, result);
      } catch { missing++; }
    }
    publish(s, { missing, ambiguous, unknown: unknown.size });
    if (!changes.size) return items;
    return update(uid, current => {
      const keys = uniqueKeys(current);
      let changed = false;
      const next = current.map(it => {
        const key = identity(it);
        if (it.status !== "bekliyor" || !keys.has(key) || !changes.has(key)) return it;
        changed = true;
        return { ...it, ...changes.get(key) };
      });
      return changed ? next : current;
    });
  }
  function refresh(uid) {
    const s = state(uid);
    if (s.running) return s.running;
    publish(s, { busy: true });
    s.running = resolve(uid).then(() => {
      publish(s, { error: false, readReason: "" });
    }, error => {
      const readReason = reason(error);
      publish(s, { error: true, readReason });
    }).finally(() => {
      s.running = null;
      publish(s, { busy: false });
    });
    return s.running;
  }
  return { load, record, retry, resolve, refresh, subscribe };
}
