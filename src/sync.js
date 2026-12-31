const defaults = {
  tx: { tx: [] },
  coins: { coins: ["BTC", "ETH", "SOL"] },
  settings: { alarms: [], capital: "", riskPct: "1", notifyAll: false, onboarded: false },
};

const symbol = x => typeof x === "string" && !!x.trim();
const positive = x => Number.isFinite(x) && x > 0;
export const usableTrade = t => ["buy", "sell"].includes(t?.type) && symbol(t.coin) && positive(t.amount) && positive(t.price)
  && (t.fee == null || Number.isFinite(t.fee));
export const datedTrade = t => Number.isFinite(t.ts) && Math.abs(t.ts) <= 8640000000000000;

export function accountSession(uid, storage = () => window.sessionStorage) {
  function record(name, value) {
    if (!uid) return;
    const key = "pra:" + name + ":" + uid;
    try {
      if (value === undefined) return JSON.parse(storage().getItem(key));
      if (value === null) storage().removeItem(key);
      else storage().setItem(key, JSON.stringify(value));
    } catch { /* Depolama kullanılamıyorsa bellekte devam et. */ }
  }
  return {
    pending(value) {
      const item = record("trade", value);
      if (!item || !symbol(item.key) || !symbol(item.trade?.id) || !datedTrade(item.trade)) return null;
      const { coin, type, amount, price, fee } = item.trade;
      try {
        const [, date] = JSON.parse(item.key);
        if (typeof date === "string" && usableTrade(item.trade) && Number.isFinite(fee) && fee >= 0
          && item.key === JSON.stringify([{ coin, type, amount, price, fee }, date]))
          return { key: item.key, trade: { coin, type, amount, price, fee, id: item.trade.id, ts: item.trade.ts } };
      } catch { /* bozuk anahtar */ }
      return null;
    },
    drafts(value) {
      const dirty = value && Object.fromEntries(Object.entries(value).filter(([, entry]) => unsaved(entry)));
      const data = record("draft", dirty && !Object.keys(dirty).length ? null : dirty);
      const state = {};
      for (const field of ["capital", "riskPct"]) {
        if (typeof data?.[field]?.value === "string")
          state[field] = { value: data[field].value, status: "Kaydedilmedi", restored: true };
      }
      return state;
    },
  };
}

export const unsaved = entry => !!entry && entry.status !== "";
export const writableDraft = entry => unsaved(entry) && !entry.restored;
export const draftValue = (entry, server) => entry && !entry.restored ? entry.value : String(server);

export async function flushDrafts(drafts, write) {
  await Promise.all(Object.keys(drafts.current).filter(field => writableDraft(drafts.current[field])).map(write));
  return !Object.values(drafts.current).some(unsaved);
}

export function tradeMatch(items, trade) {
  const found = items.filter(item => item?.id === trade.id);
  if (!found.length) return "missing";
  const same = found.length === 1 && Object.keys(found[0]).length === Object.keys(trade).length
    && Object.keys(trade).every(key => Object.hasOwn(found[0], key) && found[0][key] === trade[key]);
  return same ? "same" : "conflict";
}
export const conflictMessage = "Aynı kimlikte farklı kayıt var.";

const sameAlarm = (a, b) => a?.coin === b.coin && a.dir === b.dir && a.level === b.level;

export function pendingAlarm(previous, fields, id) {
  return sameAlarm(previous, fields) ? previous : { ...fields, id, fired: false };
}

export function addAlarm(items, alarm) {
  const found = items.filter(item => item?.id === alarm.id);
  if (!found.length) return [...items, alarm];
  if (found.length === 1 && sameAlarm(found[0], alarm)) return items;
  throw new Error("conflict");
}

export function confirmAlarms(sent, alarms) {
  for (const alarm of alarms) if (alarm.fired === true) sent.delete(alarm.id);
}

export function pendingTrade(previous, fields, date) {
  const key = JSON.stringify([fields, date]);
  if (previous) return previous.key === key ? previous : null;
  const now = Date.now();
  return { key, trade: { ...fields, id: now + "-" + Math.random().toString(36).slice(2, 6),
    ts: date ? new Date(date + "T12:00:00").getTime() : now } };
}

export function canAbandon(previous, rows, busy) {
  return !busy && !!previous && !!rows && tradeMatch(rows, previous.trade) === "missing";
}

export function receiveDrafts(state, previous, data) {
  let drafts = state;
  const versions = {};
  for (const field of ["capital", "riskPct"]) {
    versions[field] = (previous.versions[field] ?? 0) + Number(previous.data[field] !== data[field]);
    if (state[field]?.status === "") drafts = { ...drafts, [field]: undefined };
  }
  return { drafts, server: { data, versions } };
}

export function settleDraft(state, field, entry, ok, changed) {
  if (state[field] !== entry) return state;
  return { ...state, [field]: ok && changed ? undefined : { value: entry.value, status: ok ? "" : "Kaydedilmedi" } };
}

function deletionTarget(items, id) {
  const matches = items.filter(item => item?.id === id);
  if ((!symbol(id) && !Number.isSafeInteger(id)) || matches.length > 1) throw new Error("ambiguous-delete");
  return matches[0];
}

export function removeAlarm(items, id) {
  const target = deletionTarget(items, id);
  if (!target) return items;
  return items.filter(item => item !== target);
}
const unique = (items, key, valid) => Array.isArray(items) && items.every(valid)
  && new Set(items.map(key)).size === items.length;
const records = (items, valid) => unique(items, x => x.id, x => x && symbol(x.coin)
  && (symbol(x.id) || Number.isSafeInteger(x.id)) && valid(x));

function check(kind, data) {
  const items = kind === "settings" ? "alarms" : kind;
  if (!data || typeof data !== "object" || Array.isArray(data)
    || (!(kind === "settings" && !Object.hasOwn(data, items)) && !Array.isArray(data[items]))) {
    throw new Error("invalid");
  }
  return data;
}

function forScreen(kind, data) {
  const field = kind === "settings" ? "alarms" : kind;
  const items = data[field];
  if (!items) return data;
  const visible = items.filter(kind === "coins" ? symbol : x => x !== null && typeof x === "object" && !Array.isArray(x));
  return visible.length === items.length ? data : { ...data, [field]: visible };
}

function checkNew(kind, data) {
  const valid = data && typeof data === "object" && !Array.isArray(data) && (
    kind === "coins" ? unique(data.coins, x => x, symbol) :
    kind === "tx" ? records(data.tx, t => ["buy", "sell"].includes(t.type)
      && positive(t.price) && positive(t.amount) && Number.isFinite(t.ts)
      && (t.fee === undefined || (Number.isFinite(t.fee) && t.fee >= 0))) :
    (data.alarms === undefined || records(data.alarms, a => ["above", "below"].includes(a.dir)
      && positive(a.level) && typeof a.fired === "boolean"))
    && ["capital", "riskPct"].every(k => data[k] === undefined || typeof data[k] === "string" || Number.isFinite(data[k]))
    && ["notifyAll", "onboarded"].every(k => data[k] === undefined || typeof data[k] === "boolean")
  );
  if (!valid) throw new Error("invalid");
  return data;
}

export function connectSync({ kind, ref, listen, transact, arrayUnion, arrayRemove, receive, status, timeout = 15000 }) {
  let active = true, ready = false, creating = false, queue = Promise.resolve();
  const block = message => {
    if (!active) return;
    active = ready = false;
    status(message);
  };
  status("Sunucu doğrulaması bekleniyor.");
  async function run(create, change) {
    if (!active || (!create && !ready)) return false;
    let timer;
    try {
      change?.onStart?.();
      await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("timeout")), timeout);
        }),
        transact(async transaction => {
          if (!active) throw new Error("closed");
          const snap = await transaction.get(ref);
          if (!active) throw new Error("closed");
          if (!snap.exists()) {
            if (!create) throw new Error("invalid");
            transaction.set(ref, defaults[kind]);
            return;
          }
          const data = check(kind, snap.data());
          if (create) return;
          const { add, remove, field, value } = change;
          if (kind === "settings") {
            if (!Object.hasOwn(defaults.settings, field)) throw new Error("invalid");
            const previous = data[field] ?? defaults.settings[field];
            const next = typeof value === "function" ? value(previous) : value;
            if (field === "alarms" && next === previous) return;
            if (field === "alarms") {
              if (!Array.isArray(next)) throw new Error("invalid");
              const old = new Set(data.alarms);
              const changed = next.filter(a => !old.has(a));
              checkNew(kind, { alarms: changed });
              const ids = new Set(changed.map(a => a.id));
              if (next.some(a => old.has(a) && ids.has(a?.id))) throw new Error("invalid");
            } else checkNew(kind, { [field]: next });
            if (next !== data[field]) transaction.update(ref, { [field]: next });
            return;
          }
          if (kind === "tx" && add === undefined) {
            const target = deletionTarget(data.tx, remove);
            if (target) transaction.update(ref, { tx: arrayRemove(target) });
            return;
          }
          if (add === undefined && remove == null) return;
          if (add !== undefined) checkNew(kind, { [kind]: [add] });
          if (kind === "tx" && tradeMatch(data.tx, add) === "conflict") throw new Error("conflict");
          const key = item => kind === "tx" ? item?.id : item;
          const items = data[kind];
          const existing = items.find(item => key(item) === (add === undefined ? remove : key(add)));
          if (add !== undefined && existing === undefined) {
            transaction.update(ref, { [kind]: arrayUnion(add) });
          } else if (add === undefined && existing !== undefined) {
            transaction.update(ref, { [kind]: arrayRemove(existing) });
          }
        }),
      ]);
      if (active && ready) status("");
      return active;
    } catch (error) {
      if (["invalid", "conflict"].includes(error.message) ||
          ["permission-denied", "unauthenticated", "invalid-argument"].includes(error.code))
        change?.onReject?.(error.message === "conflict" ? conflictMessage : "Değişiklik kaydedilemedi.");
      if (error.message === "timeout") block("Kayıt doğrulanamadı. Yeniden yükleyip kontrol edin.");
      else if (error.message === "invalid") block("Belge eksik veya geçersiz. Yazma durduruldu.");
      else if (create) block("İlk kayıt oluşturulamadı. Yeniden yükleyin.");
      else if (active && error.message === "conflict") status(conflictMessage);
      else if (active && error.message === "ambiguous-delete") status("Silinemedi. Kayıt kimliği eksik veya birden fazla.");
      else if (active) status(error.code === "permission-denied" ? "Değişiklik kaydedilemedi." : "Kayıt doğrulanamadı.");
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  const unsubscribe = listen(ref, { includeMetadataChanges: true }, snap => {
    if (!active || snap.metadata.fromCache || snap.metadata.hasPendingWrites) return;
    if (!snap.exists()) {
      if (ready) block("Belge silinmiş. Yazma durduruldu.");
      else if (!creating) {
        creating = true;
        void run(true);
      }
      return;
    }
    let data;
    try { data = check(kind, snap.data()); }
    catch { block("Belge geçersiz. Yazma durduruldu."); return; }
    if (!ready) status("");
    ready = true;
    receive(forScreen(kind, data));
  }, () => block("Sunucu dinlenemiyor. Yazma durduruldu."));

  return {
    writable: () => active && ready,
    save(change) {
      if (!active || !ready) return Promise.resolve(false);
      queue = queue.then(() => run(false, change));
      return queue;
    },
    close() { active = ready = false; unsubscribe(); },
  };
}
