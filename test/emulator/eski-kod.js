// main dalındaki src/App.jsx'ten AYNEN kopya (yayındaki eski kod). Yalnız karşılaştırma testi için.
export function eskiGunluk({ getDoc, setDoc, userJournalDoc, fetch, SIGNAL_RULE_VERSION }) {
const JOURNAL_MAX = 200;
const JOURNAL_DEDUP_HOURS = 12; // aynı coin+yön için 12 saatte bir kayıt

async function loadJournal(uid) {
  try {
    const snap = await getDoc(userJournalDoc(uid));
    if (snap.exists() && Array.isArray(snap.data().items)) return snap.data().items;
  } catch (e) {}
  return [];
}
async function saveJournal(uid, items) {
  try { await setDoc(userJournalDoc(uid), { items: items.slice(-JOURNAL_MAX) }); } catch (e) {}
}
// Yeni sinyali kaydet (aynı coin+yön kısa sürede tekrarlanırsa atla)
async function recordJournalSignal(uid, entry) {
  if (!uid || !entry || !entry.stop || !entry.tp1) return;
  const items = await loadJournal(uid);
  const cutoff = Date.now() / 1000 - JOURNAL_DEDUP_HOURS * 3600;
  const dup = items.some((it) => it.base === entry.base && it.verdict === entry.verdict && it.time > cutoff);
  if (dup) return;
  items.push({
    id: `${entry.base}-${Date.now()}`,
    base: entry.base, iv: entry.iv, verdict: entry.verdict, regime: entry.regime || "?", conf: entry.conf || "?", rule: SIGNAL_RULE_VERSION,
    price: entry.price, stop: entry.stop, tp1: entry.tp1,
    time: Math.floor(Date.now() / 1000),
    status: "bekliyor", resultPct: null, resolvedAt: null,
  });
  await saveJournal(uid, items);
}
// Bekleyen kayıtları değerlendir: giriş anından itibaren 1s mumlarını yürüt,
// stop mu tp1 mi ÖNCE vuruldu? İkisi aynı mumda ise KÖTÜMSER say (STOP).
async function resolveJournal(uid) {
  const items = await loadJournal(uid);
  const pending = items.filter((it) => it.status === "bekliyor");
  if (!pending.length) return items;
  let changed = false;
  for (const it of pending) {
    try {
      const url = `https://api.binance.com/api/v3/klines?symbol=${it.base}USDT&interval=1h&startTime=${(it.time + 1) * 1000}&limit=100`;
      const r = await fetch(url);
      if (!r.ok) continue;
      const j = await r.json();
      if (!Array.isArray(j) || !j.length) {
        // Binance'te yoksa ve 14 gün geçtiyse değerlendirilemez olarak işaretle
        if (Date.now() / 1000 - it.time > 14 * 86400) { it.status = "VERİ YOK"; it.resolvedAt = Math.floor(Date.now() / 1000); changed = true; }
        continue;
      }
      const long = it.verdict === "AL";
      let done = false, count = 0;
      for (const k of j) {
        const high = +k[2], low = +k[3], close = +k[4];
        count++;
        const hitStop = long ? low <= it.stop : high >= it.stop;
        const hitTp = long ? high >= it.tp1 : low <= it.tp1;
        if (hitStop) { // aynı mumda ikisi de vurulursa kötümser: STOP
          it.status = "STOP";
          it.resultPct = ((long ? it.stop - it.price : it.price - it.stop) / it.price) * 100;
          it.resolvedAt = Math.floor(+k[0] / 1000); done = true; changed = true; break;
        }
        if (hitTp) {
          it.status = "TP";
          it.resultPct = ((long ? it.tp1 - it.price : it.price - it.tp1) / it.price) * 100;
          it.resolvedAt = Math.floor(+k[0] / 1000); done = true; changed = true; break;
        }
        if (count >= 72) { // 72 saat: zaman aşımı, kapanışa göre sonuç
          it.status = "ZAMAN";
          it.resultPct = ((long ? close - it.price : it.price - close) / it.price) * 100;
          it.resolvedAt = Math.floor(+k[0] / 1000); done = true; changed = true; break;
        }
      }
      if (!done && j.length < 72 && Date.now() / 1000 - it.time > 4 * 86400) {
        // 4 günden eski ama veri kısa: son kapanışla kapat
        const lastClose = +j[j.length - 1][4];
        it.status = "ZAMAN";
        it.resultPct = ((it.verdict === "AL" ? lastClose - it.price : it.price - lastClose) / it.price) * 100;
        it.resolvedAt = Math.floor(Date.now() / 1000); changed = true;
      }
    } catch (e) {}
  }
  if (changed) await saveJournal(uid, items);
  return items;
}
  return { loadJournal, recordJournalSignal, resolveJournal };
}
