import { useState, useEffect, useLayoutEffect, useCallback, useRef, useMemo } from "react";
import { initializeApp } from "firebase/app";
import { getFirestore, doc, getDocFromServer, arrayUnion, arrayRemove, onSnapshot, runTransaction } from "firebase/firestore";
import { connectSync, confirmAlarms, pendingTrade, usableTrade, settleDraft, removeAlarm,
  writableDraft, draftValue, pendingAlarm, addAlarm,
  datedTrade, accountSession, flushDrafts, tradeMatch, conflictMessage, unsaved, receiveDrafts, canAbandon } from "./sync.js";
import { createJournal } from "./journal.js";
import { getAuth, onAuthStateChanged, signInWithEmailAndPassword,
  createUserWithEmailAndPassword, signInWithPopup, GoogleAuthProvider, signOut } from "firebase/auth";

// Firebase yapılandırması (kripto-sinyal projesi)
const firebaseConfig = {
  apiKey: "AIzaSyB1ZubPyFBrBtRVDWjwQpUE8V1kjGFjnT4",
  authDomain: "kripto-sinyal-8a786.firebaseapp.com",
  projectId: "kripto-sinyal-8a786",
  storageBucket: "kripto-sinyal-8a786.firebasestorage.app",
  messagingSenderId: "946567790089",
  appId: "1:946567790089:web:01fcc5fca8fabf4c6fc2d8",
};
const fbApp = initializeApp(firebaseConfig);
const db = getFirestore(fbApp);
const auth = getAuth(fbApp);
const googleProvider = new GoogleAuthProvider();
// Kullanıcıya özel veri yolları: users/{uid}/data/watchlist ve /portfolio
const userWatchDoc = (uid) => doc(db, "users", uid, "data", "watchlist");
const userPortfolioDoc = (uid) => doc(db, "users", uid, "data", "portfolio");
const userJournalDoc = (uid) => doc(db, "users", uid, "data", "journal");
const userSettingsDoc = (uid) => doc(db, "users", uid, "data", "settings");

// Döviz kurları (USD bazlı) — anahtarsız, fail-safe. Gelmezse sadece USD gösterilir.
async function fetchRates() {
  // Önce Frankfurter (ECB, GBP verir ama TRY vermeyebilir), sonra yedek kaynak
  try {
    const r = await fetch("https://api.frankfurter.dev/v1/latest?base=USD&symbols=GBP,TRY");
    if (r.ok) {
      const j = await r.json();
      if (j && j.rates && (j.rates.TRY || j.rates.GBP)) {
        return { USD: 1, TRY: j.rates.TRY || null, GBP: j.rates.GBP || null };
      }
    }
  } catch (e) {}
  // Yedek: anahtarsız saatlik kaynak (TRY dahil)
  try {
    const r = await fetch("https://api.exchangerate.fun/latest?base=USD");
    if (r.ok) {
      const j = await r.json();
      if (j && j.rates) return { USD: 1, TRY: j.rates.TRY || null, GBP: j.rates.GBP || null };
    }
  } catch (e) {}
  return { USD: 1, TRY: null, GBP: null }; // fail-safe: sadece USD
}

const INTERVALS = [
  { v: "15m", label: "15dk" }, { v: "1h", label: "1sa" },
  { v: "4h", label: "4sa" }, { v: "1d", label: "1gün" },
];
const MTF = ["1h", "4h", "1d"];
const TABS = [
  { id: "piyasa", label: "Piyasa", icon: "📊" },
  { id: "portfoy", label: "Portföy", icon: "💼" },
  { id: "araclar", label: "Araçlar", icon: "🛠" },
  { id: "ayarlar", label: "Ayarlar", icon: "⚙" },
];
// Grup içi alt-sekmeler
const SUBTABS = {
  piyasa: [
    { id: "genel", label: "Genel" },
    { id: "izleme", label: "İzleme" },
    { id: "coinler", label: "Tüm Coinler" },
    { id: "haberler", label: "Haberler" },
  ],
  araclar: [
    { id: "tarayici", label: "Risk Tarayıcı" },
    { id: "hesap", label: "Risk Hesap" },
    { id: "kaldirac", label: "Kaldıraç" },
    { id: "gunluk", label: "Performans" },
    { id: "backtest", label: "Backtest" },
    { id: "stratejiler", label: "Stratejiler" },
  ],
  ayarlar: [
    { id: "baglantilar", label: "Bağlantılar" },
  ],
  portfoy: [],
};
const TG_TOKEN_KEY = "kripto_tg_token";
const TG_CHAT_KEY = "kripto_tg_chat";

// Telegram'a mesaj gönder (token cihazda saklanır, koda gömülmez)
async function sendTelegram(text) {
  const token = localStorage.getItem(TG_TOKEN_KEY);
  const chat = localStorage.getItem(TG_CHAT_KEY);
  if (!token || !chat) return false;
  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }),
    });
    return r.ok;
  } catch (e) { return false; }
}

// ── Borsa adaptörleri (OHLC döndürür) ──────────────────────
const BINANCE_IV = { "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d" };
const MEXC_IV    = { "15m": "15m", "1h": "60m", "4h": "4h", "1d": "1d" };
const GATE_IV    = { "15m": "15m", "1h": "1h", "4h": "4h", "1d": "1d" };
const BYBIT_IV   = { "15m": "15", "1h": "60", "4h": "240", "1d": "D" };

async function ohlcBinance(base, iv) {
  const url = `https://api.binance.com/api/v3/klines?symbol=${base}USDT&interval=${BINANCE_IV[iv]}&limit=300`;
  const r = await fetch(url); if (!r.ok) throw new Error("x");
  const j = await r.json();
  if (!Array.isArray(j) || !j.length) throw new Error("empty");
  return j.map((k) => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
}
async function ohlcMexc(base, iv) {
  const url = `https://api.mexc.com/api/v3/klines?symbol=${base}USDT&interval=${MEXC_IV[iv]}&limit=300`;
  const r = await fetch(url); if (!r.ok) throw new Error("x");
  const j = await r.json();
  if (!Array.isArray(j) || !j.length) throw new Error("empty");
  return j.map((k) => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
}
async function ohlcGate(base, iv) {
  const url = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${base}_USDT&interval=${GATE_IV[iv]}&limit=300`;
  const r = await fetch(url); if (!r.ok) throw new Error("x");
  const j = await r.json();
  if (!Array.isArray(j) || !j.length) throw new Error("empty");
  // Gate: [time, volume, close, high, low, open, ...]
  return j.map((k) => ({ time: parseInt(k[0]), open: +k[5], high: +k[3], low: +k[4], close: +k[2], volume: +k[1] }));
}
async function ohlcBybit(base, iv) {
  const url = `https://api.bybit.com/v5/market/kline?category=spot&symbol=${base}USDT&interval=${BYBIT_IV[iv]}&limit=300`;
  const r = await fetch(url); if (!r.ok) throw new Error("x");
  const j = await r.json();
  const list = j && j.result && j.result.list;
  if (!Array.isArray(list) || !list.length) throw new Error("empty");
  // Bybit yeni->eski: [start, open, high, low, close, ...]
  return list.slice().reverse().map((k) => ({ time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }));
}

const EXCHANGES = [
  { id: "Binance", fn: ohlcBinance },
  { id: "MEXC", fn: ohlcMexc },
  { id: "Gate", fn: ohlcGate },
  { id: "Bybit", fn: ohlcBybit },
];
const exchangeCache = {};
async function resolveExchange(base, iv) {
  if (exchangeCache[base]) {
    const ex = EXCHANGES.find((e) => e.id === exchangeCache[base]);
    try { return { ohlc: await ex.fn(base, iv), ex: ex.id }; } catch (e) {}
  }
  for (const ex of EXCHANGES) {
    try { const ohlc = await ex.fn(base, iv); exchangeCache[base] = ex.id; return { ohlc, ex: ex.id }; }
    catch (e) {}
  }
  throw new Error("yok");
}

// ── Göstergeler ────────────────────────────────────────────
// Wilder RSI — piyasa standardı (TradingView/Binance ile eşleşir).
// İlk p barın basit ortalamasıyla başlar, sonra Wilder yumuşatması uygular.
function rsiSeries(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (c.length < p + 1) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) {
    const d = c[i] - c[i - 1];
    if (d >= 0) g += d; else l -= d;
  }
  let avgG = g / p, avgL = l / p;
  out[p] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    avgG = (avgG * (p - 1) + Math.max(d, 0)) / p;
    avgL = (avgL * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = avgL === 0 ? 100 : 100 - 100 / (1 + avgG / avgL);
  }
  return out;
}
function calcRSI(c, p = 14) {
  const s = rsiSeries(c, p);
  return s.length ? s[s.length - 1] : null;
}
function ema(a, p) {
  if (a.length < p) return null;
  const k = 2 / (p + 1);
  let e = a.slice(0, p).reduce((x, y) => x + y, 0) / p;
  for (let i = p; i < a.length; i++) e = a[i] * k + e * (1 - k);
  return e;
}
function emaSeries(a, p) {
  if (a.length < p) return [];
  const k = 2 / (p + 1), out = [];
  let e = a.slice(0, p).reduce((x, y) => x + y, 0) / p;
  out.push(e);
  for (let i = p; i < a.length; i++) { e = a[i] * k + e * (1 - k); out.push(e); }
  return out;
}
function emaFull(a, p) {
  // her index için ema (öncesi null)
  if (a.length < p) return a.map(() => null);
  const k = 2 / (p + 1), out = new Array(p - 1).fill(null);
  let e = a.slice(0, p).reduce((x, y) => x + y, 0) / p;
  out.push(e);
  for (let i = p; i < a.length; i++) { e = a[i] * k + e * (1 - k); out.push(e); }
  return out;
}
function calcMACD(c) {
  if (c.length < 35) return null;
  const e12 = emaSeries(c, 12), e26 = emaSeries(c, 26);
  const off = e12.length - e26.length;
  const macdLine = e26.map((v, i) => e12[i + off] - v);
  const signal = emaSeries(macdLine, 9);
  const last = macdLine[macdLine.length - 1] - signal[signal.length - 1];
  const prev = macdLine[macdLine.length - 2] - signal[signal.length - 2];
  return { hist: last, rising: last > prev, bullish: last > 0 };
}
function macdHistFull(c) {
  // grafik için histogram dizisi (her bara hizalı)
  if (c.length < 35) return c.map(() => null);
  const e12 = emaFull(c, 12), e26 = emaFull(c, 26);
  const macdLine = c.map((_, i) => (e12[i] != null && e26[i] != null) ? e12[i] - e26[i] : null);
  const valid = macdLine.map((v) => v == null ? 0 : v);
  const sig = emaFull(valid.slice(macdLine.findIndex((v) => v != null)), 9);
  // basit: signal'i kabaca hizala
  const out = [];
  let sigArrIdx = 0;
  const firstValid = macdLine.findIndex((v) => v != null);
  for (let i = 0; i < c.length; i++) {
    if (macdLine[i] == null || i < firstValid + 9) { out.push(null); continue; }
    const s = sig[sigArrIdx + ( (i - firstValid) - (sig.length ? 0 : 0) )];
    out.push(null); // aşağıda yeniden hesaplanacak
  }
  // Daha güvenilir: macdLine üzerinden ema9
  const macdVals = macdLine.filter((v) => v != null);
  const signalVals = emaFull(macdVals, 9);
  const res = c.map(() => null);
  let idx = 0;
  for (let i = 0; i < c.length; i++) {
    if (macdLine[i] == null) continue;
    const sv = signalVals[idx];
    if (sv != null) res[i] = macdLine[i] - sv;
    idx++;
  }
  return res;
}
function calcBollinger(c, p = 20) {
  if (c.length < p) return null;
  const slice = c.slice(-p);
  const mean = slice.reduce((a, b) => a + b, 0) / p;
  const sd = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / p);
  const price = c[c.length - 1];
  let pos = "orta";
  if (price > mean + 2 * sd) pos = "üst bant üstü"; else if (price < mean - 2 * sd) pos = "alt bant altı";
  return { pos };
}
function calcVolatility(c, n = 14) {
  if (c.length < n + 1) return null;
  let sum = 0;
  for (let i = c.length - n; i < c.length; i++) sum += Math.abs(c[i] - c[i - 1]);
  return sum / n;
}
// Gerçek ATR (Wilder) — fitilleri ve gap'leri de sayar; stop mesafesi için doğru ölçü budur.
function calcATR(ohlc, p = 14) {
  if (!ohlc || ohlc.length < p + 1 || typeof ohlc[0] !== "object" || ohlc[0].high == null) return null;
  const trs = [];
  for (let i = 1; i < ohlc.length; i++) {
    const h = ohlc[i].high, l = ohlc[i].low, pc = ohlc[i - 1].close;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  let atr = trs.slice(0, p).reduce((a, b) => a + b, 0) / p;
  for (let i = p; i < trs.length; i++) atr = (atr * (p - 1) + trs[i]) / p;
  return atr;
}

// Sinyal kuralı sürümü — kural her değiştiğinde artır ki günlükteki eski/yeni
// kayıtlar karışmasın. v1: eski ±3 eşiği (neredeyse hiç sinyal üretmiyordu).
// v2: ±2 eşiği + EMA200/hacim/anomali/BTC filtreleri + ATR-swing stop.
const SIGNAL_RULE_VERSION = "v2";

// buildSignal — OHLC dizisi (obje) veya sadece kapanış dizisi (sayı) kabul eder.
// ÖNEMLİ: Çağıran taraf AÇIK (kapanmamış) mumu atmış olmalı — yoksa sinyal "repaint" eder.
function buildSignal(input) {
  if (!input || !input.length) return null;
  const isOhlc = typeof input[0] === "object";
  const c = isOhlc ? input.map((d) => d.close) : input;
  const rsi = calcRSI(c), fast = ema(c, 9), slow = ema(c, 21);
  const macd = calcMACD(c), boll = calcBollinger(c);
  if (rsi == null || fast == null || slow == null) return null;
  let score = 0, maxScore = 0;
  const reasons = [];
  maxScore += 2;
  if (rsi < 30) { score += 2; reasons.push(`RSI ${rsi.toFixed(0)} — aşırı satım`); }
  else if (rsi > 70) { score -= 2; reasons.push(`RSI ${rsi.toFixed(0)} — aşırı alım`); }
  else reasons.push(`RSI ${rsi.toFixed(0)} — nötr`);
  maxScore += 1;
  if (fast > slow) { score += 1; reasons.push("EMA9 > EMA21 — yukarı eğilim"); }
  else { score -= 1; reasons.push("EMA9 < EMA21 — aşağı eğilim"); }
  if (macd) {
    maxScore += 1;
    if (macd.bullish && macd.rising) { score += 1; reasons.push("MACD pozitif ve yükseliyor"); }
    else if (!macd.bullish && !macd.rising) { score -= 1; reasons.push("MACD negatif ve düşüyor"); }
    else reasons.push("MACD kararsız");
  }
  if (boll) {
    maxScore += 1;
    if (boll.pos === "alt bant altı") { score += 1; reasons.push("Fiyat alt Bollinger bandının altında"); }
    else if (boll.pos === "üst bant üstü") { score -= 1; reasons.push("Fiyat üst Bollinger bandının üstünde"); }
    else reasons.push(`Bollinger: ${boll.pos}`);
  }
  let verdict, tone;
  // Eşik ±2 (eski ±3 yapısal olarak neredeyse hiç sinyal üretmiyordu: osilatör ile
  // trend göstergeleri birbirini iptal ediyor). Kalite kontrolü artık aşağıdaki
  // filtrelerde: EMA200 trend kapısı, hacim teyidi, anomali filtresi, BTC filtresi.
  // Sonuç: "trend yönünde momentum + washout girişi" — ölçülebilir, tutarlı bir kural.
  if (score >= 2) { verdict = "AL"; tone = "buy"; }
  else if (score <= -2) { verdict = "SAT"; tone = "sell"; }
  else { verdict = "BEKLE"; tone = "hold"; }
  let strength = maxScore ? Math.abs(score) / maxScore : 0;
  const price = c[c.length - 1];

  // ── ANA TREND FİLTRESİ (EMA200, veri kısaysa EMA100) ──
  // "Düşen bıçak" koruması: ana trende KARŞI sinyal üretilmez, BEKLE'ye çevrilir.
  // Aşırı satım "ucuz" demek değildir; düşüş trendinde RSI haftalarca 30 altında kalabilir.
  const trendP = c.length >= 210 ? 200 : c.length >= 110 ? 100 : null;
  let trendState = null;
  if (trendP) {
    const trendEma = ema(c, trendP);
    if (trendEma != null) {
      trendState = price >= trendEma ? "yukarı" : "aşağı";
      if (trendState === "aşağı" && verdict === "AL") {
        verdict = "BEKLE"; tone = "hold"; strength *= 0.5;
        reasons.push(`⛔ Fiyat EMA${trendP} ALTINDA — ana trend aşağı, AL sinyali bastırıldı (düşen bıçak koruması)`);
      } else if (trendState === "yukarı" && verdict === "SAT") {
        verdict = "BEKLE"; tone = "hold"; strength *= 0.5;
        reasons.push(`⛔ Fiyat EMA${trendP} ÜSTÜNDE — ana trend yukarı, SAT sinyali bastırıldı`);
      } else {
        reasons.push(`Ana trend (EMA${trendP}): ${trendState}`);
      }
      // Rejim: yatay/sıkışma — fiyat uzun ortalamanın dibinde geziniyorsa trend sinyalleri zayıftır
      const distPct = Math.abs(price - trendEma) / price * 100;
      if (distPct < 1.5 && verdict !== "BEKLE") {
        strength = Math.max(0, strength - 0.1);
        reasons.push(`Rejim: YATAY/SIKIŞMA (fiyat EMA${trendP}'e %${distPct.toFixed(1)} mesafede) — kırılım netleşmeden temkinli ol`);
      }
    }
  }

  // ── HACİM TEYİDİ — hacimsiz sinyal yarım sinyaldir ──
  let volConfirm = null;
  if (isOhlc && input[input.length - 1].volume != null && input.length >= 21) {
    const lastVol = input[input.length - 1].volume;
    const avgVol = input.slice(-21, -1).reduce((a, d) => a + (d.volume || 0), 0) / 20;
    if (avgVol > 0) {
      const ratio = lastVol / avgVol;
      if (verdict !== "BEKLE") {
        if (ratio >= 1.5) { volConfirm = "güçlü"; strength = Math.min(1, strength + 0.1); reasons.push(`✓ Hacim teyidi var (ortalamanın ${ratio.toFixed(1)}x'i)`); }
        else if (ratio < 0.8) { volConfirm = "yok"; strength = Math.max(0, strength - 0.15); reasons.push(`⚠ Hacim teyidi YOK (ortalamanın ${(ratio * 100).toFixed(0)}%'i) — sinyal zayıf`); }
        else { volConfirm = "normal"; reasons.push("Hacim normal seviyede"); }
      }
    }
  }

  // ── VERİ KALİTESİ + PİYASA REJİMİ KONTROLLERİ ──
  if (isOhlc) {
    const atrQ = calcATR(input);
    const last = input[input.length - 1];
    if (atrQ != null && last.high != null) {
      // Anormal mum: YÖN DUYARLI filtre.
      // Yukarı anormal mum → AL bastırılır (pompayı kovalama = fake pump tuzağı).
      // Aşağı anormal mum → SAT bastırılır (panik dibinde satma tuzağı).
      // Aşağı anormal mum sonrası AL (washout girişi) meşrudur ama uyarıyla ve temkinle.
      const range = last.high - last.low;
      const chg = Math.abs(last.close - last.open) / (last.open || 1) * 100;
      const anomal = range > 4 * atrQ || chg > 12;
      const upCandle = last.close >= last.open;
      if (anomal && upCandle && verdict === "AL") {
        verdict = "BEKLE"; tone = "hold";
        strength = Math.max(0, strength - 0.2);
        reasons.push("⛔ Anormal YUKARI mum — pompayı kovalamak fake pump tuzağıdır, AL bastırıldı");
      } else if (anomal && !upCandle && verdict === "SAT") {
        verdict = "BEKLE"; tone = "hold";
        strength = Math.max(0, strength - 0.2);
        reasons.push("⛔ Anormal AŞAĞI mum — panik dibinde satış tuzaktır, SAT bastırıldı");
      } else if (anomal && !upCandle && verdict === "AL") {
        strength = Math.max(0, strength - 0.1);
        reasons.push("⚠ Sert düşüş mumu sonrası giriş — stop olmadan asla, pozisyonu küçült");
      }
      // Rejim: yüksek volatilite dönemi — aynı sinyal her piyasada çalışmaz
      const atrPct = (atrQ / price) * 100;
      if (atrPct > 5) {
        strength = Math.max(0, strength - 0.1);
        reasons.push(`Rejim: YÜKSEK VOLATİLİTE (ATR fiyatın %${atrPct.toFixed(1)}'i) — güvenilirlik düşer, pozisyon küçült`);
      }
    }
    // Eksik mum kontrolü: veri boşluğu = düşük likidite/borsa sorunu işareti
    if (input.length >= 30 && input[0].time != null) {
      const deltas = [];
      for (let i = Math.max(1, input.length - 50); i < input.length; i++) deltas.push(input[i].time - input[i - 1].time);
      const med = deltas.slice().sort((a, b) => a - b)[Math.floor(deltas.length / 2)];
      const gaps = deltas.filter((d) => d > med * 1.9).length;
      if (gaps >= 2) {
        strength = Math.max(0, strength - 0.1);
        reasons.push(`⚠ Veride ${gaps} mum boşluğu — düşük likidite veya borsa sorunu olabilir`);
      }
    }
  }

  let confidence = "zayıf";
  if (strength >= 0.66) confidence = "güçlü";
  else if (strength >= 0.33) confidence = "orta";

  // ── STOP / HEDEF: ATR + yapısal seviye (swing), RR gerçek hesap ──
  const atr = isOhlc ? calcATR(input) : null;
  const vol = atr != null ? atr : calcVolatility(c); // ATR yoksa eski ölçüye düş
  let stop = null, tp1 = null, tp2 = null, rr = null, rr2 = null;
  // Seviyeler yön oluştuğu sürece (skor ≠ 0) hesaplanır — BEKLE'de bile referans
  // olarak gösterilir; arayüz BEKLE'deyken bunun işlem önerisi olmadığını belirtir.
  if (vol != null && score !== 0) {
    const dir = score > 0 ? 1 : -1;
    let structStop = null;
    if (isOhlc && input.length >= 10) {
      const lastN = input.slice(-10);
      structStop = dir > 0
        ? Math.min(...lastN.map((d) => d.low ?? d.close)) - 0.25 * vol   // son swing dibinin biraz altı
        : Math.max(...lastN.map((d) => d.high ?? d.close)) + 0.25 * vol; // son swing tepesinin biraz üstü
    }
    const atrStop = price - dir * 1.5 * vol;
    // İkisinden GENİŞ olanı seç: stop avcılığından korur; pozisyon boyutu Risk Hesaplayıcı ile küçülür.
    stop = structStop == null ? atrStop : (dir > 0 ? Math.min(atrStop, structStop) : Math.max(atrStop, structStop));
    tp1 = price + dir * 1.5 * vol;
    tp2 = price + dir * 3 * vol;
    const riskDist = Math.abs(price - stop);
    if (riskDist > 0) {
      rr = Math.abs(tp1 - price) / riskDist;   // TP1'e göre GERÇEK risk/ödül
      rr2 = Math.abs(tp2 - price) / riskDist;  // TP2'ye göre
    }
  }
  return { rsi, verdict, tone, reasons, score, confidence, strength, price, stop, tp1, tp2, rr, rr2, dir: Math.sign(score), trendState, volConfirm, atr };
}

// ── Binance Futures TÜREV verileri (public, key gerektirmez, hepsi fail-safe) ──
// Not: Bu uçlar yalnızca Binance vadeli (perpetual) sözleşmesi olan coinler için çalışır.
// Veri yoksa veya hata olursa null döner; spot sistem bundan ETKİLENMEZ.
const FAPI = "https://fapi.binance.com";

async function fetchFundingRate(base) {
  try {
    const r = await fetch(`${FAPI}/fapi/v1/premiumIndex?symbol=${base}USDT`);
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.lastFundingRate == null) return null;
    return { rate: parseFloat(j.lastFundingRate), markPrice: parseFloat(j.markPrice) };
  } catch (e) { return null; }
}

async function fetchOpenInterest(base) {
  try {
    const r = await fetch(`${FAPI}/fapi/v1/openInterest?symbol=${base}USDT`);
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || j.openInterest == null) return null;
    return parseFloat(j.openInterest);
  } catch (e) { return null; }
}

async function fetchOpenInterestHistory(base) {
  // OI değişim yüzdesi için son birkaç 1s'lik kaydı çeker (en güvenli yöntem)
  try {
    const r = await fetch(`${FAPI}/futures/data/openInterestHist?symbol=${base}USDT&period=1h&limit=6`);
    if (!r.ok) return null;
    const j = await r.json();
    if (!Array.isArray(j) || j.length < 2) return null;
    const first = parseFloat(j[0].sumOpenInterest);
    const last = parseFloat(j[j.length - 1].sumOpenInterest);
    if (!first) return null;
    return { changePct: ((last - first) / first) * 100, latest: last };
  } catch (e) { return null; }
}

async function fetchLongShortRatio(base) {
  // Büyük oyuncuların POZİSYON oranı (topLongShortPositionRatio) kullanılır.
  // Retail hesap SAYISI oranı (globalLongShortAccountRatio) zayıf bir sinyaldir:
  // 1000 küçük hesap 1 balinadan az şey söyler.
  try {
    const r = await fetch(`${FAPI}/futures/data/topLongShortPositionRatio?symbol=${base}USDT&period=1h&limit=1`);
    if (!r.ok) return null;
    const j = await r.json();
    if (!Array.isArray(j) || j.length === 0) return null;
    return parseFloat(j[0].longShortRatio);
  } catch (e) { return null; }
}

async function fetchOrderBookImbalance(base) {
  try {
    const r = await fetch(`${FAPI}/fapi/v1/depth?symbol=${base}USDT&limit=50`);
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !Array.isArray(j.bids) || !Array.isArray(j.asks)) return null;
    const bidVol = j.bids.reduce((s, [p, q]) => s + parseFloat(q), 0);
    const askVol = j.asks.reduce((s, [p, q]) => s + parseFloat(q), 0);
    const total = bidVol + askVol;
    if (!total) return null;
    return { bidVol, askVol, bidPct: (bidVol / total) * 100 };
  } catch (e) { return null; }
}

// Tüm türev verisini topla; hiçbiri yoksa null döndür (spot etkilenmez)
async function fetchDerivatives(base) {
  const [funding, oi, oiHist, lsr, ob] = await Promise.all([
    fetchFundingRate(base),
    fetchOpenInterest(base),
    fetchOpenInterestHistory(base),
    fetchLongShortRatio(base),
    fetchOrderBookImbalance(base),
  ]);
  // Hiçbir veri gelmediyse türev yok say
  if (funding == null && oi == null && oiHist == null && lsr == null && ob == null) return null;
  return { funding, oi, oiHist, lsr, ob };
}

// Türev verisini yorumla — yalnızca yardımcı etki; tek başına AL/SAT üretmez
function analyzeDerivatives(data) {
  if (!data) return null;
  const reasons = [];
  let score = 0;

  // Funding Rate: çok pozitif = longlar aşırı ısınmış (geri çekilme riski), negatif = shortlar baskın
  let fundingBias = "nötr";
  if (data.funding && data.funding.rate != null) {
    const fr = data.funding.rate * 100; // yüzde
    if (fr > 0.05) { fundingBias = "aşırı pozitif"; score -= 1; reasons.push(`Funding yüksek (%${fr.toFixed(3)}) — longlar ısınmış, geri çekilme riski`); }
    else if (fr > 0.01) { fundingBias = "pozitif"; reasons.push(`Funding pozitif (%${fr.toFixed(3)}) — long eğilimi`); }
    else if (fr < -0.05) { fundingBias = "aşırı negatif"; score += 1; reasons.push(`Funding çok negatif (%${fr.toFixed(3)}) — shortlar ısınmış, sıkışma olabilir`); }
    else if (fr < -0.01) { fundingBias = "negatif"; reasons.push(`Funding negatif (%${fr.toFixed(3)}) — short eğilimi`); }
    else { reasons.push(`Funding nötr (%${fr.toFixed(3)})`); }
  }

  // Open Interest değişimi: artıyorsa piyasa ilgisi artıyor (yön nötr ama oynaklık ↑)
  let oiBias = "nötr";
  if (data.oiHist && data.oiHist.changePct != null) {
    const c = data.oiHist.changePct;
    if (c > 5) { oiBias = "artıyor"; reasons.push(`Açık pozisyon (OI) artıyor (+%${c.toFixed(1)}) — ilgi ve oynaklık yükseliyor`); }
    else if (c < -5) { oiBias = "azalıyor"; reasons.push(`Açık pozisyon (OI) azalıyor (%${c.toFixed(1)}) — pozisyonlar kapanıyor`); }
    else { reasons.push(`Açık pozisyon (OI) yatay (%${c.toFixed(1)})`); }
  }

  // Long/Short oranı: aşırı uçlar ters sinyal olabilir (kalabalık genelde yanılır)
  let longShortBias = "nötr";
  if (data.lsr != null) {
    if (data.lsr > 2) { longShortBias = "aşırı long"; score -= 1; reasons.push(`Büyük oyuncu Long/Short ${data.lsr.toFixed(2)} — aşırı long, dikkat`); }
    else if (data.lsr > 1.2) { longShortBias = "long ağırlıklı"; reasons.push(`Büyük oyuncu Long/Short ${data.lsr.toFixed(2)} — longlar baskın`); }
    else if (data.lsr < 0.5) { longShortBias = "aşırı short"; score += 1; reasons.push(`Büyük oyuncu Long/Short ${data.lsr.toFixed(2)} — aşırı short`); }
    else if (data.lsr < 0.83) { longShortBias = "short ağırlıklı"; reasons.push(`Büyük oyuncu Long/Short ${data.lsr.toFixed(2)} — shortlar baskın`); }
    else { reasons.push(`Büyük oyuncu Long/Short dengeli (${data.lsr.toFixed(2)})`); }
  }

  // Emir defteri: yalnızca BİLGİ — skora katılmaz. Anlık derinlik spoofing'le
  // (büyük sahte emir koy-kaldır) kolayca manipüle edilir; puanlamaya güvenilmez.
  let orderBookBias = "nötr";
  if (data.ob && data.ob.bidPct != null) {
    const b = data.ob.bidPct;
    if (b > 60) { orderBookBias = "alış baskısı"; reasons.push(`Emir defterinde alış baskısı (%${b.toFixed(0)} bid) — bilgi amaçlı, skora katılmaz`); }
    else if (b < 40) { orderBookBias = "satış baskısı"; reasons.push(`Emir defterinde satış baskısı (%${(100-b).toFixed(0)} ask) — bilgi amaçlı, skora katılmaz`); }
    else { reasons.push(`Emir defteri dengeli (%${b.toFixed(0)} bid)`); }
  }

  // Türev risk seviyesi (oynaklık/ısınma göstergesi)
  let derivativeRisk = "düşük";
  const fr = data.funding ? Math.abs(data.funding.rate * 100) : 0;
  const oiUp = data.oiHist && data.oiHist.changePct > 10;
  const lsExtreme = data.lsr != null && (data.lsr > 2 || data.lsr < 0.5);
  if (fr > 0.1 || lsExtreme || oiUp) derivativeRisk = "yüksek";
  else if (fr > 0.03 || (data.oiHist && Math.abs(data.oiHist.changePct) > 5)) derivativeRisk = "orta";

  return { fundingBias, oiBias, longShortBias, orderBookBias, derivativeScore: score, derivativeRisk, reasons };
}

// ── BTC filtresi için hafif önbellek (5 dk) — altcoin sinyalleri BTC'den bağımsız değildir ──
let _btcCache = { t: 0, verdict: null, trendState: null };
async function getBtcContext() {
  const now = Date.now();
  if (now - _btcCache.t < 5 * 60 * 1000) return _btcCache;
  try {
    const ohlc = await ohlcBinance("BTC", "4h");
    const closed = ohlc.slice(0, -1); // açık mumu at
    const s = buildSignal(closed);
    _btcCache = { t: now, verdict: s ? s.verdict : null, trendState: s ? s.trendState : null };
  } catch (e) { _btcCache = { t: now, verdict: null, trendState: null }; }
  return _btcCache;
}

async function fetchCoin(base, interval) {
  const { ohlc, ex } = await resolveExchange(base, interval);
  _apiOk("borsa");
  const closes = ohlc.map((d) => d.close);
  const price = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  // REPAINT DÜZELTMESİ: son eleman AÇIK (kapanmamış) mumdur; sinyal yalnızca
  // KAPANMIŞ mumlardan üretilir. Fiyat/grafik canlı kalır, sinyal kendini silmez.
  const closedOhlc = ohlc.slice(0, -1);
  const sig = buildSignal(closedOhlc);

  // ── BTC FİLTRESİ: BTC 4s görünümü negatifken altcoin AL sinyali bastırılır ──
  if (sig && base !== "BTC") {
    try {
      const btc = await getBtcContext();
      if (btc.verdict === "SAT" && sig.verdict === "AL") {
        sig.verdict = "BEKLE"; sig.tone = "hold";
        sig.strength = Math.max(0, sig.strength * 0.5);
        sig.confidence = sig.strength >= 0.66 ? "güçlü" : sig.strength >= 0.33 ? "orta" : "zayıf";
        sig.reasons.push("⛔ BTC 4s sinyali SAT — altcoinler BTC düşerken nadiren yükselir, AL bastırıldı");
      } else if (btc.trendState === "aşağı" && sig.verdict === "AL") {
        sig.strength = Math.max(0, sig.strength - 0.1);
        sig.reasons.push("⚠ BTC ana trendi aşağı — altcoin AL sinyaline temkinli yaklaş");
      }
    } catch (e) {}
  }
  let mtf = null;
  try {
    const exObj = EXCHANGES.find((e) => e.id === ex);
    const dirs = await Promise.all(
      MTF.map(async (iv) => {
        try { const o = await exObj.fn(base, iv); const s = buildSignal(o.slice(0, -1)); return s ? s.dir : 0; }
        catch (e) { return 0; }
      })
    );
    const ups = dirs.filter((d) => d > 0).length, downs = dirs.filter((d) => d < 0).length;
    let align = "karışık", atone = "hold";
    if (ups === MTF.length) { align = "hepsi yukarı"; atone = "buy"; }
    else if (downs === MTF.length) { align = "hepsi aşağı"; atone = "sell"; }
    else if (ups > downs) { align = "çoğunluk yukarı"; atone = "buy"; }
    else if (downs > ups) { align = "çoğunluk aşağı"; atone = "sell"; }
    mtf = { align, atone, agree: Math.max(ups, downs), total: MTF.length };
  } catch (e) {}

  // ── Türev verisi (opsiyonel, fail-safe) — yoksa null, spot sistem etkilenmez ──
  let derivative = null, derivAnalysis = null;
  try {
    derivative = await fetchDerivatives(base);
    derivAnalysis = analyzeDerivatives(derivative);
    // Türev skoru yalnızca güveni hafif güçlendirir/zayıflatır; yön DEĞİŞTİRMEZ
    if (sig && derivAnalysis && derivAnalysis.derivativeScore !== 0) {
      // sinyal yönü ile türev skoru aynı yöndeyse güven biraz artar, tersse biraz azalır
      const sameDir = (sig.dir > 0 && derivAnalysis.derivativeScore > 0) || (sig.dir < 0 && derivAnalysis.derivativeScore < 0);
      if (sig.dir !== 0) {
        sig.strength = Math.max(0, Math.min(1, sig.strength + (sameDir ? 0.05 : -0.05) * Math.abs(derivAnalysis.derivativeScore)));
        if (sig.strength >= 0.66) sig.confidence = "güçlü";
        else if (sig.strength >= 0.33) sig.confidence = "orta";
        else sig.confidence = "zayıf";
      }
    }
  } catch (e) { derivative = null; derivAnalysis = null; }
  if (derivative) _apiOk("turev"); else _apiFail("turev");

  return { ohlc, closes, price, change: ((price - prev) / prev) * 100, sig, mtf, ex, derivative, derivAnalysis };
}

// ── DESTEK / DİRENÇ TESPİTİ ─────────────────────────────────
// Yöntem: pivot noktaları (çevresindeki k mumdan yüksek tepe / alçak dip),
// ATR toleransıyla kümeleme, en az 2 dokunuşu olan kümeler seviye sayılır.
// DÜRÜSTLÜK: bunlar kesin çizgiler değil BÖLGELERDİR; fiyat saygı da duyabilir,
// delip geçebilir. Dokunuş sayısı arttıkça bölge daha anlamlıdır.
function findSupportResistance(ohlcWithOpen) {
  if (!ohlcWithOpen || ohlcWithOpen.length < 60) return null;
  const data = ohlcWithOpen.slice(0, -1); // açık mumu at
  const atr = calcATR(data);
  const price = data[data.length - 1].close;
  if (atr == null || !price) return null;
  const k = 3;
  const pivots = [];
  for (let i = k; i < data.length - k; i++) {
    let isH = true, isL = true;
    for (let j = i - k; j <= i + k; j++) {
      if (data[j].high > data[i].high) isH = false;
      if (data[j].low < data[i].low) isL = false;
      if (!isH && !isL) break;
    }
    if (isH) pivots.push(data[i].high);
    if (isL) pivots.push(data[i].low);
  }
  if (pivots.length < 4) return null;
  // Kümeleme: birbirine 0.75 ATR'den yakın pivotlar aynı bölgeye ait
  const tol = atr * 0.75;
  const clusters = [];
  pivots.sort((a, b) => a - b).forEach((p) => {
    const c = clusters.find((c) => Math.abs(c.level - p) <= tol);
    if (c) { c.sum += p; c.touches++; c.level = c.sum / c.touches; }
    else clusters.push({ level: p, sum: p, touches: 1 });
  });
  const valid = clusters.filter((c) => c.touches >= 2);
  const sup = valid.filter((c) => c.level < price).sort((a, b) => b.level - a.level).slice(0, 3);
  const res = valid.filter((c) => c.level > price).sort((a, b) => a.level - b.level).slice(0, 3);
  if (!sup.length && !res.length) return null;

  // ── Fibonacci geri çekilme seviyeleri (son 150 mumdaki büyük salınımdan) ──
  // Not: Fib'in gücü "sihirli oran"dan değil, milyonlarca traderın aynı seviyeye
  // bakmasından gelir (kendi kendini gerçekleştiren kehanet). Asıl değerli olan,
  // bir Fib seviyesinin KANITLI pivot bölgesiyle ÇAKIŞMASIDIR → iki bağımsız neden.
  let fib = null;
  const win = data.slice(-150);
  if (win.length >= 60) {
    let hiIdx = 0, loIdx = 0;
    win.forEach((d, i) => {
      if (d.high > win[hiIdx].high) hiIdx = i;
      if (d.low < win[loIdx].low) loIdx = i;
    });
    const hi = win[hiIdx].high, lo = win[loIdx].low, range = hi - lo;
    if (range > 0) {
      const up = loIdx < hiIdx; // dip önce → yukarı salınım, geri çekilmeler tepeden ölçülür
      const levels = [0.382, 0.5, 0.618].map((r) => {
        const p = up ? hi - range * r : lo + range * r;
        // pivot bölgesiyle çakışma kontrolü
        const hit = valid.find((c) => Math.abs(c.level - p) <= tol);
        if (hit) hit.fibR = r; // bölgeyi "güçlü" olarak işaretle
        return { r, price: p, confluent: !!hit };
      });
      fib = { dir: up ? "yukarı" : "aşağı", levels };
    }
  }
  return { sup, res, price, fib };
}

// ── STRATEJİ KÜTÜPHANESİ ────────────────────────────────────
// Her strateji buildSignal ile aynı arayüzü kullanır: (ohlc) => {verdict, price, stop, tp1...}
// Hepsi Backtest'te seçilip GERÇEK veriyle denenebilir. "Denenmiş" = literatürde onlarca
// yıldır bilinen; ama hiçbir strateji her piyasada çalışmaz — kendi backtestinle doğrula.

function _atrLevels(data, dir, price) {
  const atr = calcATR(data);
  if (atr == null) return null;
  return { stop: price - dir * 1.5 * atr, tp1: price + dir * 1.5 * atr, tp2: price + dir * 3 * atr };
}

// 1) EMA 20/50 Kesişimi (klasik trend takibi) — EMA200 filtresiyle
function stratEmaCross(input) {
  if (!input || input.length < 210 || typeof input[0] !== "object") return null;
  const c = input.map((d) => d.close);
  const price = c[c.length - 1];
  const cPrev = c.slice(0, -1);
  const e20 = ema(c, 20), e50 = ema(c, 50), e200 = ema(c, 200);
  const p20 = ema(cPrev, 20), p50 = ema(cPrev, 50);
  if ([e20, e50, e200, p20, p50].some((v) => v == null)) return null;
  let verdict = "BEKLE", dir = 0;
  if (p20 <= p50 && e20 > e50 && price > e200) { verdict = "AL"; dir = 1; }       // yukarı kesişim + trend yukarı
  else if (p20 >= p50 && e20 < e50 && price < e200) { verdict = "SAT"; dir = -1; } // aşağı kesişim + trend aşağı
  if (dir === 0) return { verdict: "BEKLE", price, stop: null, tp1: null };
  const lv = _atrLevels(input, dir, price);
  return lv ? { verdict, price, dir, ...lv } : { verdict: "BEKLE", price, stop: null, tp1: null };
}

// 2) RSI Geri Çekilme (trend içinde aşırı satımdan dönüş)
function stratRsiPullback(input) {
  if (!input || input.length < 210 || typeof input[0] !== "object") return null;
  const c = input.map((d) => d.close);
  const price = c[c.length - 1];
  const e200 = ema(c, 200);
  const rsiNow = calcRSI(c), rsiPrev = calcRSI(c.slice(0, -1));
  if (e200 == null || rsiNow == null || rsiPrev == null) return null;
  let verdict = "BEKLE", dir = 0;
  if (price > e200 && rsiPrev < 32 && rsiNow >= 32) { verdict = "AL"; dir = 1; }   // yukarı trendde dipten dönüş
  else if (price < e200 && rsiPrev > 68 && rsiNow <= 68) { verdict = "SAT"; dir = -1; }
  if (dir === 0) return { verdict: "BEKLE", price, stop: null, tp1: null };
  const lv = _atrLevels(input, dir, price);
  return lv ? { verdict, price, dir, ...lv } : { verdict: "BEKLE", price, stop: null, tp1: null };
}

// 3) Donchian Kanal Kırılımı (Turtle tarzı) + hacim teyidi
function stratBreakout(input) {
  if (!input || input.length < 60 || typeof input[0] !== "object") return null;
  const price = input[input.length - 1].close;
  const last = input[input.length - 1];
  const win = input.slice(-21, -1); // son mum HARİÇ 20 mum
  const hi = Math.max(...win.map((d) => d.high));
  const lo = Math.min(...win.map((d) => d.low));
  const avgVol = win.reduce((a, d) => a + (d.volume || 0), 0) / win.length;
  const volOk = !avgVol || (last.volume || 0) >= 1.3 * avgVol; // hacim verisi yoksa engelleme
  let verdict = "BEKLE", dir = 0;
  if (last.close > hi && volOk) { verdict = "AL"; dir = 1; }
  else if (last.close < lo && volOk) { verdict = "SAT"; dir = -1; }
  if (dir === 0) return { verdict: "BEKLE", price, stop: null, tp1: null };
  const lv = _atrLevels(input, dir, price);
  return lv ? { verdict, price, dir, ...lv } : { verdict: "BEKLE", price, stop: null, tp1: null };
}

const STRATEGIES = [
  { id: "sistem", name: "Sistem Sinyali", fn: buildSignal,
    desc: "Uygulamanın canlı motoru: momentum + washout girişi, EMA200/hacim/anomali/BTC filtreleriyle.",
    iyi: "Trendli piyasalar", kotu: "Uzun yatay sıkışmalar",
    risk: "Filtreler çoğu tuzağı keser ama yatayda whipsaw (git-gel) kayıpları olur." },
  { id: "emacross", name: "EMA 20/50 Kesişimi", fn: stratEmaCross,
    desc: "En eski trend takip kuralı: kısa ortalama uzunu yukarı keserse AL, aşağı keserse SAT. EMA200 ana trend filtresi ekli.",
    iyi: "Güçlü ve uzun trendler", kotu: "Yatay piyasa (üst üste yanlış kesişim)",
    risk: "Sinyal gecikmelidir: hareketin bir kısmını her zaman kaçırırsın. Yatayda arka arkaya küçük zararlar normaldir." },
  { id: "rsipull", name: "RSI Geri Çekilme", fn: stratRsiPullback,
    desc: "Yukarı trendde (EMA200 üstü) RSI 32 altına inip geri dönünce AL. 'Trendde düzeltmeyi al' klasiği.",
    iyi: "Sağlıklı boğa trendinde düzeltmeler", kotu: "Trend dönüşleri (dip diye alıp trend bitmiş olabilir)",
    risk: "Trend gerçekten bittiyse 'ucuz' aldığın şey daha da ucuzlar. Stop şart." },
  { id: "breakout", name: "Donchian Kırılım (Turtle)", fn: stratBreakout,
    desc: "Fiyat son 20 mumun tepesini hacimle kırarsa AL, dibini kırarsa SAT. 1980'lerin ünlü Turtle deneyinin çekirdeği.",
    iyi: "Sıkışma sonrası patlamalar, yeni zirve dönemleri", kotu: "Sahte kırılımların bol olduğu yatay piyasa",
    risk: "Kırılımların çoğu geri döner (isabet %35-45 normaldir); az sayıda büyük kazanan taşır. Psikolojik olarak zordur." },
];

// ── SİNYAL GÜNLÜĞÜ ──────────────────────────────────────────
// Sistemin dürüstlük ölçüsü: her AL/SAT sinyali kaydedilir, 72 saat içinde
// TP mi STOP mu önce vurdu diye OTOMATİK değerlendirilir. Böylece
// "isabet oranım gerçekte ne?" sorusunun cevabı tahmin değil, veri olur.
const journal = createJournal({
  runTransaction: fn => runTransaction(db, fn), getDoc: getDocFromServer, ref: userJournalDoc,
  fetch: (url, options) => fetch(url, options), now: Date.now, rule: SIGNAL_RULE_VERSION,
  storage: (() => { try { return window.localStorage; } catch { return null; } })(),
});

function JournalWarning({ view, global = false }) {
  const { failed, volatile, writeReason, recordError, saving, writing, uncertain } = view;
  const { error, readReason, missing, ambiguous, unknown } = global ? {} : view;
  if (!failed && !saving && !recordError && !error && !missing && !ambiguous && !unknown) return null;
  return <div role="alert" style={{ color: "#f0b90b", padding: 8 }}>
    {recordError && <div>{recordError}</div>}
    {saving && <div>Sinyal kaydediliyor, sayfayı kapatma.</div>}
    {!!failed && <div>
      {failed > uncertain && <span>{failed - uncertain} sinyal kaydedilemedi. </span>}
      {!!uncertain && <span>{uncertain} sinyalin kaydı doğrulanamadı. </span>}
      {writeReason} {volatile && "Sayfayı kapatma."}{" "}
      <button type="button" disabled={writing} style={{ fontSize: 12 }} onClick={() => journal.retry(view.uid)}>Yeniden dene</button>
    </div>}
    {error && <div>{readReason || "Günlük okunamadı veya güncellenemedi."} Yenile’ye bas.</div>}
    {!!unknown && <div>{unknown} coin Binance'te bulunamadı, değerlendirilemiyor.</div>}
    {!!missing && <div>{missing} kayıt için fiyat verisi alınamadı.</div>}
    {!!ambiguous && <div>{ambiguous} kayıt ayırt edilemediği için değerlendirilmedi.</div>}
  </div>;
}
function journalStats(items) {
  const resolved = items.filter((it) => it.status === "TP" || it.status === "STOP" || it.status === "ZAMAN");
  const tp = resolved.filter((it) => it.status === "TP").length;
  const st = resolved.filter((it) => it.status === "STOP").length;
  const tm = resolved.filter((it) => it.status === "ZAMAN").length;
  const decisive = tp + st;
  const hitRate = decisive ? (tp / decisive) * 100 : null;
  const avgResult = resolved.length ? resolved.reduce((a, it) => a + (it.resultPct || 0), 0) / resolved.length : null;
  // R çarpanı: sonuç / riske atılan mesafe. +1R = "riskin kadar kazandın".
  const rVals = resolved.map((it) => {
    const riskPct = it.price && it.stop ? Math.abs(it.price - it.stop) / it.price * 100 : null;
    return riskPct ? (it.resultPct || 0) / riskPct : null;
  }).filter((v) => v != null);
  const avgR = rVals.length ? rVals.reduce((a, b) => a + b, 0) / rVals.length : null;
  // Max drawdown (kronolojik kümülatif % eğrisi üzerinde)
  const chrono = resolved.slice().sort((a, b) => a.time - b.time);
  let peak = 0, cum = 0, maxDD = 0;
  chrono.forEach((it) => { cum += it.resultPct || 0; peak = Math.max(peak, cum); maxDD = Math.max(maxDD, peak - cum); });
  // Kırılımlar: coin bazlı ve zaman dilimi bazlı başarı
  const groupBy = (keyFn) => {
    const m = {};
    resolved.forEach((it) => {
      const k = keyFn(it);
      if (!m[k]) m[k] = { tp: 0, st: 0, tm: 0, sum: 0, n: 0 };
      m[k][it.status === "TP" ? "tp" : it.status === "STOP" ? "st" : "tm"]++;
      m[k].sum += it.resultPct || 0; m[k].n++;
    });
    return Object.entries(m).map(([k, v]) => ({
      key: k, ...v, hit: (v.tp + v.st) ? (v.tp / (v.tp + v.st)) * 100 : null, avg: v.n ? v.sum / v.n : 0,
    })).sort((a, b) => b.n - a.n);
  };
  return { total: items.length, resolvedCount: resolved.length, tp, st, tm, hitRate, avgResult, avgR, maxDD,
    byCoin: groupBy((it) => it.base), byIv: groupBy((it) => it.iv || "?"),
    byRegime: groupBy((it) => it.regime === "yukarı" ? "Ana trend yukarı" : it.regime === "aşağı" ? "Ana trend aşağı" : "Bilinmiyor"),
    byConf: groupBy((it) => it.conf === "güçlü" ? "Güçlü sinyaller" : it.conf === "orta" ? "Orta sinyaller" : it.conf === "zayıf" ? "Zayıf sinyaller" : "Etiketsiz (eski kayıt)"),
    pending: items.filter((i) => i.status === "bekliyor").length };
}

// ── BACKTEST MOTORU ─────────────────────────────────────────
// Canlıda kullanılan buildSignal kuralının TA KENDİSİNİ geçmiş mumlarda yürütür.
// Kurallar: tek seferde tek pozisyon; giriş sinyal mumunun kapanışı; çıkış stop/TP1
// hangisi önce vurulursa (aynı mumda ikisi de → kötümser STOP); 72 mumda sonuç yoksa
// kapanışla ZAMAN; her işlemden %0.1 toplam ücret düşülür. Kayma (slippage) DAHİL DEĞİLDİR.
const BT_FEE_PCT = 0.1;      // giriş+çıkış toplam ücret varsayımı
const BT_SLIP_PCT = 0.1;     // kayma (slippage) varsayımı — gerçek dolum her zaman biraz kötüdür
const BT_HORIZON = 72;       // mum cinsinden maksimum bekleme
const BT_WARMUP = 220;       // EMA200 için ısınma

async function fetchBacktestData(base, iv) {
  // Backtest için uzun geçmiş: önce Binance (1000 mum), olmazsa diğer borsalar (300 mum)
  try {
    const url = `https://api.binance.com/api/v3/klines?symbol=${base}USDT&interval=${BINANCE_IV[iv]}&limit=1000`;
    const r = await fetch(url);
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j) && j.length > BT_WARMUP + 50)
        return { ohlc: j.map((k) => ({ time: Math.floor(k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] })), src: "Binance (1000 mum)" };
    }
  } catch (e) {}
  const { ohlc, ex } = await resolveExchange(base, iv);
  return { ohlc, src: `${ex} (300 mum — kısa geçmiş, sonuçlar daha az anlamlı)` };
}

function runBacktestOnData(ohlc, sigFn = buildSignal) {
  const data = ohlc.slice(0, -1); // açık mumu at — canlıyla aynı kural
  const trades = [];
  let i = BT_WARMUP;
  let suppressed = 0;
  while (i < data.length - 1) {
    const sig = sigFn(data.slice(0, i + 1));
    if (!sig || sig.verdict === "BEKLE" || sig.stop == null) {
      if (sig && sig.reasons && sig.reasons.some((r) => r.includes("bastırıldı"))) suppressed++;
      i++; continue;
    }
    const long = sig.verdict === "AL";
    const entry = sig.price, stop = sig.stop, tp1 = sig.tp1;
    const riskPct = Math.abs(entry - stop) / entry * 100;
    let status = null, resultPct = null, exitIdx = null;
    for (let k = i + 1; k < Math.min(i + 1 + BT_HORIZON, data.length); k++) {
      const c = data[k];
      const hitStop = long ? c.low <= stop : c.high >= stop;
      const hitTp = long ? c.high >= tp1 : c.low <= tp1;
      if (hitStop) { status = "STOP"; resultPct = ((long ? stop - entry : entry - stop) / entry) * 100; exitIdx = k; break; }
      if (hitTp) { status = "TP"; resultPct = ((long ? tp1 - entry : entry - tp1) / entry) * 100; exitIdx = k; break; }
    }
    if (status == null) {
      const lastIdx = Math.min(i + BT_HORIZON, data.length - 1);
      const close = data[lastIdx].close;
      status = "ZAMAN"; resultPct = ((long ? close - entry : entry - close) / entry) * 100; exitIdx = lastIdx;
    }
    resultPct -= (BT_FEE_PCT + BT_SLIP_PCT); // ücret + kayma
    trades.push({ time: data[i].time, verdict: sig.verdict, entry, stop, tp1, status, resultPct, riskPct, r: riskPct > 0 ? resultPct / riskPct : 0 });
    i = exitIdx + 1; // pozisyon kapanmadan yeni işlem yok (gerçekçi)
  }
  // İstatistikler
  const tp = trades.filter((t) => t.status === "TP").length;
  const st = trades.filter((t) => t.status === "STOP").length;
  const tm = trades.filter((t) => t.status === "ZAMAN").length;
  const decisive = tp + st;
  const hitRate = decisive ? (tp / decisive) * 100 : null;
  const avgResult = trades.length ? trades.reduce((a, t) => a + t.resultPct, 0) / trades.length : null;
  const avgR = trades.length ? trades.reduce((a, t) => a + t.r, 0) / trades.length : null;
  const totalPct = trades.reduce((a, t) => a + t.resultPct, 0);
  // Max drawdown: kümülatif % eğrisinde tepe→dip en büyük düşüş
  let peak = 0, cum = 0, maxDD = 0;
  const curve = trades.map((t) => { cum += t.resultPct; peak = Math.max(peak, cum); maxDD = Math.max(maxDD, peak - cum); return cum; });
  // Likidite göstergesi: son 100 mumun ortalama işlem hacmi (kotasyon para biriminde)
  const volWin = data.slice(-100);
  const avgQuoteVol = volWin.length ? volWin.reduce((a, d) => a + d.close * (d.volume || 0), 0) / volWin.length : null;
  return { trades, tp, st, tm, hitRate, avgResult, avgR, totalPct, maxDD, curve, suppressed, avgQuoteVol,
    from: trades.length ? trades[0].time : null, to: trades.length ? trades[trades.length - 1].time : null };
}

const TONE = { buy: "#00e08a", sell: "#ff4d6d", hold: "#f0c040" };
const CONF_COLOR = { "zayıf": "var(--text3)", "orta": "#f0c040", "güçlü": "#00e08a" };
const EX_COLOR = { Binance: "#f0b90b", MEXC: "#1972f5", Gate: "#e6486a", Bybit: "#f7a600" };
// ── GLOBAL PARA BİRİMİ ──
// App state'i tarafından senkronlanır; fmtPrice/fmtBig her yerde buna göre çevirir.
// Kur yoksa (API erişilemedi) USD'ye düşer — asla yanlış rakam göstermez.
const CUR_SYM = { USD: "$", TRY: "₺", GBP: "£" };
const CUR_ORDER = ["USD", "TRY", "GBP"];
const MONEY = { cur: "USD", rates: { USD: 1, TRY: null, GBP: null } };
// Veri kaynağı sağlık takibi — başlıktaki durum noktaları buradan beslenir
const API_STATUS = { borsa: null, coingecko: null, turev: null };
const _apiOk = (k) => { API_STATUS[k] = { ok: true, t: Date.now() }; };
const _apiFail = (k) => { API_STATUS[k] = { ok: false, t: Date.now() }; };
const curRate = () => (MONEY.cur === "USD" ? 1 : MONEY.rates[MONEY.cur] || null);

const fmtPrice = (p) => {
  if (p == null) return "—";
  const r = curRate();
  const v = r ? p * r : p;
  const sym = r ? CUR_SYM[MONEY.cur] : "$";
  return `${sym}${v.toLocaleString("en-US", { maximumFractionDigits: v < 1 ? 6 : v < 100 ? 3 : 2 })}`;
};

function beep(tone) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.connect(g); g.connect(ctx.destination);
    o.frequency.value = tone === "buy" ? 880 : tone === "sell" ? 330 : 550;
    g.gain.setValueAtTime(0.15, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
    o.start(); o.stop(ctx.currentTime + 0.4);
  } catch (e) {}
}

// Basit düz çizgi fiyat grafiği
// Coin amblemi: birden fazla ikon kaynağını SIRAYLA dener, hepsi başarısızsa
// harf dairesine düşer. (coincap CDN'i artık sık sık çalışmıyor — tek kaynağa güvenilmez.)
// Uygulama logosu — koda gömülü (dosya yoluna bağımlı değil, her ortamda çalışır)
const APP_LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAABLW0lEQVR42u29d5glV3nn/3lPVd3QeaJGM6MsjVACSSAJIYECEggTLHKwScYGzK4NJngdsI3txYuNf8CCDdiLTcZEIQECRBACgUBIBAWU0+TcuW+oqnPe3x+nbt2qe2/39IzEPrte9fP0Mz3dN9St8543fL/f9z0CKI9+/T/7ZQ7mwfLo/fp/2wB+Ha7iUaP6v8gAfh2L/n9b/PnPZrDyv3sNRB7d80t6WdX/XAbQWXD1n+7RFT6I+/a/45792gxARPqsOYoiavUhqvUhorBCEEaEYYQYGfDczN1K/++7lyx9gST/s2QfLv9ZSsYohWd0LlOyN+xct+JAe9930C0TVB3OuUXCnCCS7W7VfHFVFZumJEkbay1xq0G71SRJkgPey/9jDaD3YscnVrBqzTrqwxOElSpOlSSxpGmCTROc086d74+xhd+rqv+vgpYMQBC/SqXN4m84INpd/I4BlN+SsgV03kT9+2j5M0lmWaqKOld4IUWdDkgYNDNmyV5PS0YoIhgjBEGAMQYj4NKE5sIcM9P7mJud+bUawiNnAPkdhyAwrD38SFauWY8JIxoLC8zOztBqNkiTJNsp3Ruq+c/d19FFLrL4+KLJ5MYhhf3dWegez9FZxEHXX7zBIqCu+0LSe7tUUZEeT9ProXTR2N41iuy5IoRhRKVaZWhohKGhYdSlzEzuZv/eXVhrH/lleyReqWiZa9dtZPW6I2jFKdOT+2gszONcijEBIh03LD05goL6m+H/m92Ywu6SktPuX7+ic5bsGfnzctvsrpLQ+wQBHMUlFIoGIT3vqXm4yUNH51073mLR/KdwtZqbSB4ifHhwGBNQqw8zNjpOtVphenIX+3ZvzzzYI+MNHjFTGh0b5/AjN5Gkjv37d9NuNrx7E5Pf9O6NkDwW5lt3OcVWx8sUnqIH+lAifRajqrm36X33vqxCXc+OLYaMQRegi3wGLb839Bhm4d6gpY3lnKNaqzOxcjWhgb07tzA/N/N/jgdYf8QxjK9ez55du5ifm/Ix1xgW3bJZHBcxxchR+rnz+P599/BAKy0kASLdV+/alQ4wRe1PFwq7uOwjtPSBy95Ae5LYkhX0eQakm8mq+ufWh0ZYsXIVjbn97Nm59WEv4sMyACPCMSecikQ1dmzfgk0TjJhipC1ZueS3039QkcKuWmLBpHdvLoElaGERVKU/5+/cVBFUTJZGZsmZZklf4YpKS9yzeKXcZFBcKlQYAxe4z+Vozy/6qxynijEBq9cchmjK9s33lqqP/20GYIzhmBNOpZ069uzagTHSk6BJIWsf7M67N613JxW8Yc/yD9o4pVhLuZTLFx2DGkgR1AZgqhAESGBQG0PagkCJAFGHqDci6SyMan/VUCgdy7/WxVAeVDJjGQiJap/1F29D0TuqOlasWEulYtix+d5CgvjrNoBs1x5zwqk0Wgn79+0mCIJ+Ky+UO+XMu5ylF91cXwgduNOlJ6vOauwSYNC5eeJ/bww2CnFuiNrqY9l43hNZeeYpVA8bQ0ODTk4yd/sdbP3JjUw9eDfYNpFziEu7HiH3DgW3PvBWaikB7fyvu5iFIKOFPKSQV0h+C3XJxNs5y+j4Kuq1iB2b7/El9a/TADpJyVHHnEhCwN7dOwhMUMhftOzSiwmbyIAbRiE57DOXMg6AIiqoGZQzZgut3ecogpoADQOsVgiGj+bEZz2PNb/7HHacsJ49Ao2KT/6HDaw1cPT23TQ+ewW3fO6zzG/dTGAtxllwDum42c7iF1y29LhrHZQYFu1eyYEhKYFEvckqiGjpVvYmTc45xiZWUgmEndseOOjqYNkG0Hnhtes2UB1eya6d2zBFBE8ZkMmVEI8DXMLyqgHty9ylXPplsZ0gIDURmMM54vzf4IjXPp+955zIffPO/72aPb2C/zkE0nmOr1Z53L0P8uBHPsbPv/JVmJwiBEhTxLqyR8ihqG4Z2DHkHBcolHn0PLYU7TsAV+Zh80R5kdvbMZ5OOFi1eh1Ja479e3celBEsywA6rqxeH+awI45n187tqLPL4MbydG/Aeg9I0IoXVKqve6+4UNtLnsb5hTUBNoxAVzB+1BM44TUvofX8C7jXGdqzQB3MXbcj3/0q7p7bob2AnHQS8qxn4J7yRDRICWybx4uw8fqbueVjn+T+718P8y0iBU0TxOExA+1ikaXdrwM/UfkjKOXQd4AUuL+czPxcvrGEVWvWMb13K83GwgDA7GEaAALrjzyBuYUGrcb8AFZPCgve+39ZpBqU3DFo7hfpS7AGYWjacf0qqHh3TxDgZIRoxckc95vPZ/TVz+S+w0aZ2pVCPcRM7YdP/BP66Y/A5O7sEq3/t16DF78Q3vYm9KTjwM2wylQ4u9GGK7/BjR//NJO334tJFGMdWOuxDC2Uf9qbzS+eDC7GBEr+ubQHFmcJPsJzEdXaEKOjI+ze9sCymcUAeMeBWSllbGIVYXWY2enJDNzpzVC7C5gDa7poDtcT7OhnfnoeWyR1NHf3JovzES6ooeFRbLjgxRz7129m6rnncVcrpNU0mFCQr30e/fP/Al//MmgKlQgCg0YRhBUwgtx8M3z5KiRNMY89mUZVuc/NwBmnc8ElT2a8ErBtxxbsXAMxQY7elUxUtMendW9GL1pZDu6FjywHQDYGGIKIkKYJUbVGaAztVnPJcvmgPIAxhsM2HsfM7Cxpu9XzwkvXrdrlRPJd21fWMChJLGb2Xey2s/iKj/MurIKbYOL4cznuda9k7ulP4P6WYGdAhoA7boZ/eQ98/5soqS/9bIIWEb6O4wkD/w6tBTjjNOTtb0IufyqWWYgbPKmyho2/vIdb/+1j3PWdH8H+FqEDtQ6xWqpkpOD7SgmeLlL7L2slBuQYPXctiCJGRkbZv2tL6TMemgFkGcfI6AS10ZXMTO4rI3y9Xq2XY+lxAyqDcotiAkeJ5eunVASXxXkNQ1RHqa44haNf8lIqv3Upm0eHmd3jYMhgdu9EP/ZB+PIn0fl9UI3ApkjG8knPzgMF40sMDQIkjSEUeNZFyJ//LvrYE1GdZpSQC3Wc4Fs/4IZ/+xR7brobWVCMUx8WnIIr5Aa9CfGy47wsGjZKBFJvQqnK8NgEaWuehbnpAy/xcuxu1bojaTbbJO1mAXSRkrvSHi5WStc9CPmQQfxvacdryRMYD+iEEU6qUDma9RddzurXPo/dJ6xn924HGAwJevV/wL9/ALbcjVZDwPrFyTEKV3BihVtgAlCHqkMC4wNkqwmrxuA1z0fe/ELc6lFIZjkmWsFTZoQdn7uS6z5zBcm9+whiA9Z6j+C6paJoAQFV7dm1MpA9LP6qA1+XkdQy/FwsvcOoytBQnck92x5+CIiiCmOr1jM7MzX4Cb1l3wFfXrrlXA5594Cv0vUCrvO7MMSZCrCWFSddyNrffSkLl5zO9mnQee/u5eYfov/6j+hN34dIIRBIk5zV8y9rCnh9qSiHIPTkj7MZeqhIGKBYpNVGTz4S+ZOXY152IdYkkDQ5N9rIpvt3cesnP8svrroOdrYIUoOmGX6gmSHoILh3EUBwIDE0GFXtjyb+QaPjK5if3kMStw/VAPyfRsZXEURDLMxN9xA82ifa6FVbDObFigCQlAvc3O1LF9wxAS6KwI1TX3M6R7z0JZgXXcrmMKK5x8GowezYgn78/fDVz6LtWaiFYFO/6zPSp5hh59BulszmtZuYjP3LPoOIL3cFqAQQx4imcNlZmD9/KXrOY3BumhGpcYkcxsSPbuPb//Zptv/wdpgWAqveEFR96VhAE/s5ATmg/EtykEkWpy8F1Dnqw6Ng28zPTi25zAf0ACvWbKAdp8StRm4AOoAUKV5Ijo8Ji5YBpbiflXLdXMGAZHHeVZGhE9l4yXOYeM1z2XHEWvZvSyEMMbTh6k+iH/9n2HEfWg2yHezKO6f4MQfcaO1g/ibwiZM6H+qMQTuhQwQJxHuVVhNGq8grn4Z523NxG8Zw6TTHhKs4vzHK7Fe/x7c+8QWat+7CtAJIHXRAJFdMFBdL9H1UL0LCcsBtLCUDiCpVatUK0/t3HXoIEBHGV62n0VjAOduFeQc8q5Tg9mroBpR+/ummkN1nHkC8u1dTAbeeladewrrXv5SZcx7D9n0O2gZTA73xu/Cx98ItP4LQgRHUJgUPpP3qHHVQGcq8Q5yjit1yJ8h2qe3HHDrZiAChQUKBRgOOX4d5y28irziPpBpjkphzo6M5fts8d376y/z0S9fClhZBGqBpCraLF0hBVtAN/ZrjQ7KEZ+iDz/OKQFAcIobh4RFmJ3cvWQ0saQBhGDIycRjz83MF3LuTzAjLMMsety/0kq3dhTcQhGgYgZ2gvuFcjnjxC7HPfQrbbEh7LzAEZvt98OkPoN/6EsQzaCXwC5rV45pl86Ja1PV0b3JYAWfBpSUNoKoiQej/VdvH+IsYwPlk1xiIWxCGSCWApA3nn0j4V88jvGATTaYYcRGXmGMZ+emD/OBjn2PL926DfRA4cNYitmAE2hvcJWcidRAolyuVpGQAvQ8eHh2jMbufNIkPzQCiSo36yAoWFuZz7r5Ygw6ANRZHfqQb37sUiuSkjYQRqkPI0Mkc/vQXMvKqZ7Fn1RjT2x1UDCaZR6/8d/jCh9H9W6BaAZciLi2of9STNpVhcAnYpJD0ZTvDVFH1BlCikZ1DhsYgjdGkBZlWgEyeJWGYGRm4NOaU51+MTVLu+tr1mHoFbbdhNEJedDbmrU/FHLuSOJ3myHAtF7XXMXXNT7n241cwf9NWTDOC1OXVQueGSi8jqrp4+NQub5B7WymHkfrQCO3GLEncOjQkMAgjgrCCTeLBqFKOoCzmDaQnHygYQRbnCUMIasBRrDjjBWz8b39E83kXsGU2orVPkLogN14D//Am+Oan0HTOX7VLM1ftBtwj7eYBxUvTrApQ7ctfRQCnqEvLjGSvgQcGkpgT3v4SzIZxdn71J0gUelQyVbjxAfSrtyI4otOPZDZqcptuY/jkY7js4qdSGQ3YsmszOp8QEHrpOV0CiKK3KiT2y00Ui3R8EEY4m+BsemgGEEZVJIhI03igNCtnvXNfVa7fu1xZIb5jPIpnQjSqgFtN9fCLWP/aP6TyB7/FtuFVzG1Rv+t33wv/8pfwsb9H9z4IERlH7wqLLyX5mJSkWV3atV/U4PIdnSeKzv/OGPFNc5nsO/+7gSAySOpY+bTTaS4sMPnd25AoxMUJOIFqhMy2cF+/A/eD+4nWryLatIpt7OSB2jQnnnsOFzzxicyaafbv3A5tIcBkhqA9i94vrhmMKvV6Yh/2TBCCWmyaHLoBmCD0Ui/TS/YMwPONdJ2UFuBbKcR5CaFSQRnF1B/Pmmf/HqN/8gYmTzmR/ZsdLjVIOo9c8UH4wH9Db78egtTfEeey3aEQ1n1VogoS+Pjd4SKiGmLCrlGawMdwBQkredYsxkAQ+etyDhkaxoQhrt0Ca5FqrYtwRiESgLMtNHGseNYTsFj2X/0ztBIglSokFnHqpWbVCN08ib3iFtz9+6g/ZgNuTZ077YMsHBbxxAsv5Ljjj2bH1Daa+6cQG2ZVqfaDhkukW/3km+RbbjkGsGQOUK0PE1SGvMLXSBmIUHoaOjJWrkgGFRA8xSBhiEodOJLxM5/Jqle/gNmTj2bfVgvtAKkBN38NPvc/4b6bIVKv87dpoU7PsqdoOMP0U0QC74LVIWrRsAbO+vygoOdXZ5GohlofPsSYPCSoSwhGJ3CtBhvPOJHK2DD3X3tjF2qtVtCkxYWvfj4bTjuetReezmRjHr3+Prbc/QDXfeIKjFWczbyGKgSggSDtGA4fofKGsxn5r48nGXUkSZNTo2N5/P5V3Pml7/KD//gmem+DoBXgUgtpZuiuG9VEe7yv0lMBlDRjRNUaLm0TtxYO0QBqw5jKkMcAsmQqB5sWgXCLMgm/4zN3H1YgXkF141NY/bKXYZ92DvtmhHQvyCiw5Q74/Hvgxq+h2oRIvAgD2+/CpR8+7ZZMDhWPBxSp1VyilYM/tqtLJNu1UYA2Fzjj/W+mtmaUH7/0r5H6kAdzIoMkCc+49j0snH8STidpY5mQ9Zgv3MA3X/RnSL0Ose36yWzFJPR0LYklOOtwan/yRKqXH0ubFiO2wjnBJlbf3eCHH7+Se67+GewUTAouzZLE7FsKpV8n+evUOCK9KYBSqdZxaYu41VjUAMJla4fU5WCNFhoaclVKx/EIWZwX7+6jCNVRTPVUVj/7BdRedhn76uM07k6hFiJ2Gv3M/4JvfRSZ3YZWjC/TEjege6eQeJrIL7Lash4QyYw1y961q9DT3ItoDrJ3PJVIF8GcTRrMN11PlFNwys6ZfcylO5C0haplMmozkcxAaLqdQoXXRfHJoQhSq2B/sYeF37qK+DnHM/rn52NPrfIddxOHn7iSC//7Kznj4ifxrY98gamfbkdmIyR1/vlFeFi7Yo+877DnUpf7tWwD0B7uOhfLSm/Wn7n7IERNDdxRjJ71HCZe+QIWjjuKLQ85aINUQrjxq3Dl+2HzzRCBRkAaZy+cIrUV/v9pg3yUgXpjJKwjtuXdeV6eZkRPVEfTNqTtAsIoftdXav41kzRn/xBBbUpwxHrctgTihEp9AgkMYgyqCVIb9gsc4IWk1m9ME0JSDfqEsEWeAwR1Do0zkkkg+eI9TH1/K9XfOZXRPzqd2VUNvpRez8mXHMfLHv82fvXl6/j+R6/B3dvAxBEa27xNrVsxdON+xzhKbLPqAY0hXM7SqxakRzqAySsYgmKQKELdGNW1T2HiFa/GXnguO/YJ9lZFRg3s/BVc+T70l18HbXjixiVdHD7bqZos+OSs02vQ8axG0LThd3iuESi4xqSVu/g+utfF3p8aKevPKgF2706I29gqtNoN1Do0bUEUoHGMpJamWhokCP51hIigsQCphSgCW7xXWtAJZvfJ+rhualWYt7T+/qckX7+fkbc+nqGXHM9dPMRDo5s543fO4NXnncYPP3o193zxZsxkBU1slgJ1KpwOqlgGvHQAV7BYrA+XJ0BggFSjCOx03L9Bogqq6xg7+yWMv+V32WdW0rzVQUWQdBq+8BH0e59A5rd5QaaNEeu6nbNSQLicLSCPZekUWvybFggm7z1K4rxCMS2t2D8u8C4dFAkCNI258LW/zbFPPhvz2MNJjHLxfxzP9p/fztff+xEkDBFV2prQIgYSFIsholKCjn2XsEiPgeUFSYALFJe0wIKM1rB3zzDzmm/T/NzdjL39CchZa/ih+znrN63iKe98KRsfczTXvufLmO0Gbdtut7EW0yEtUOfdEK26dFQID+j2O/j3YrxFDqcaj+GnE4xd+Gpqf/IGtt5vYBqkLnDTlfCNf0a3/wIih4YW0sTj7x2XZnz89oSMQjTiFzpt+d1rAk/VqoWw7v/mki5zp+p3dzjkgSLb9n8LjKd1Ww02vObpVEZHeOD9VyCVyHuCwEAjIb3kVG5+9img+3FA9fhTmVgn8D5BowBpG5piiUmBFCcWIcaEDgnCnD+hEqFJQqcLRBAIDYrFSYtwZZUTLj6XNWs3cv2/fQXUIKEh/uYW9v14B8Ovegwjbz6NmXXzXGGv49JXncvT6yHX/OVnMbsjnDo00xuoLlYi6rLEHuGB1cCUQ0CpUu22gakRcHWi4y8jeNPvsOcugbYgsw/Ax94Fv/oaShMqWVmXAzlhl7zJ0EH/P+dreeeTT8maTLt0cdBN6uj0+WXAUFDx4cH4ZFSM8Qut0HjSsbQjD+tSibLnWxDDTGOOGbsPSRoIwnzoaM9NeW4h9OVsg4SExBsADkgRScuy9cIsAi9TV0hajB+7iiOfexYTl5/GwrkbGb8zwfzbVVir/nYEIcwrC++5jdbXNrPirx/P2AuP5tr2DVz84rN47P3nc+sHrse4Sj68on97l2n6A8kCw2Vlf8pAaldzjF38xctRmNe8mqn9w9AA2fVL+F+vg8l70Qoem0+tj/V5nExzN66o37kddx7PZESJQ6Wn9SltZDmD66mNFdozBcJEUauYoIIYsDMNdKyKEQs2xbXbPoNPEmIbkwaCpg6DQAiJpGBTtNVG4oTYtklJEDq6wpA0bmZGHYJ1PgGVbhu6VIRT/+ol1H/3CWwbn+Nu2Y9jC/tv2IKdi5GwiiYWbMZnVCPsgwvse9V12L1nM/6GE7nB/ZLzf+c87rvuVzRvnCl0VHFQyuM+vecS9E3eqOA/iJYNQgtCPxFIqoRnnIc9+hTYpkg8CZ98Kzp1Dxo533unaW9B280dcost7B48wNPZ5Z3H+g9v8qENXRo08xQi5eaCKMDFLZy1zJs2s0kDZx0uaSBh4MOLQBNHE0sLS4uUNikN0tJOsyQoMc4lqCYoCWnROItNMArqFK1E3LeqyY0f+jw7/uka7FybobYyd9d2v+jFnewEjRVRg0jA1J/dRPuHe3AGHlo3zaZnPhatJD4RllJnysDwfUhVwKLaEe3tXcouwgikw+gTzsbtN/5Vv/cpdMfPswy/C+WWfJIqEtXBJajzDJyW/lbxf0t7MnrFL5q6cidCJyPKeX31YcCmHH/xuRz+mOPRM89CXYr5/ZczNbWX27/83YyJhFSFNhawmTkliCaeww9834GmbTRtI2nbb5E0c/EYPyJmQNsajZjG71wFG6rUf/pyks/ciXvGSTTv3e03UC+167Lizgg0HFPvvZ3Dnvhkdgb7OPK8dciqGrrTlVss6Y7R0UL2d6DmkGWEAO2hpOhX+SrI0ArchuPRBphWA/3FV8DYLozbWz12BiXZdubK+1EftXF/lqNa1vTlCY9B06w0M1GBdQTSlPrvP5t9l19Ew+0mECF6ylkE19+EXPHt/HM0aBPTyko8ARIs7S4vaC3UMz7BtFAshBFaiX1MlgEdQZLlR3VD5SuX07pxC/rFuzG/dSrxLXuy0nSA4TjQ1EEY0L5pL8nd0+gpQ8RHRQytH2Vh+2ReHot2AKEyK7CcxpDwgFVgLqPuTQIl1+7hBOpDEE5AAkxvgf0P4gFtV9DgFRWs2eu5lAFTGvK/SdZS3ScuyeJsjkTahMM2HosJQnZuuc+Xdoj3TsCOuf3M2q2YZAFFSaM5VrZnSrB2M21jSTxWIIIQkhH2aCv2r/XBn8FX7oHLj4FmilyzGblv2jeZWFfW7xl8+bvQxrz3SdhVITzje7BmBPvBX6I7suYNt4gPdnjDnmwT3zrJ0CmjzI20CFZFZQIwb0zWEvi0nLGWB4cELqpZF+8iE0+ZusYMxHM+TrsUCapAVr5hCs93EFS7FUGHRTIZVh/WvCjTZYQP2h3dVhlGbezduYnQNObok89EUHZuvR8JqqhtZdl+iFRDoiDEpf5uRUFAFIZoaDx4EwakNQO0URcjYnC0ERujxvjcIoywX7nLL/CmYWQ2QT/4M/95osjv5A5cLkDVIO0Y87oTkdediD3/qzDtYHqO9L/9BKJokTyu0EqvCinYmRaOhNSIx0/6nqWF7qzlY8FLl4EDOk8G6BczVxeA8zmlp9pTRLLdawyq3TYQFcluFkhQAbU+FHQUvB1BuIl8bO1UDRKAzaDisO7L1MyDSBDRaCxgRJAOVZxan0jWIhZCSEgQ0iyAWObSFozUIHYQhlhtg7a8KkgVahbnMgyiw0TWKkiaZiHK6wM1ijLuIrtXRpCaoLMtzKtOIPrwRbR/82r05/uRoQrE1svJXHmiSXHxJCspixNnLAlOAorodj9JdnADHw4MBMmSQq8u6dG5KudVqb50y0q0tNnTrVoYgpTMZ/o3LZWaingvUswHOoYmgjb25o907QSwOOdwatF4FitBVpoCs02SRgNHjGqSE1aptmFyARmpoq02tBo+oMaxl5QPGzAKaYp2tAfqy0QqBqqZ4jfQbm4SGggVnWsT/sGpmHc/ifgV18JXtiL1CtpKu70RvYV8AbsvTRPM+A9BsZrgCsijLCELWY4pHDAEDB7Opn3Ub+n9bE+S1gFtCuM/c4MQKQ1/1CLFa6Ic+TNRFVGLddnrmNCzhmpZvf4ohkeGWLF6LWFgOOL4U2i12+zdsTmvdK0kuXvP0wgS/4Y2u45GCybnkLmmJ6bmAnRyruSVc13+vVMw3yWiCIxvJYsTZDgkePf58NsnYl9+Le4L9yFDFbTt+uQ02ovYCf0AjxctoqRliFm1NEBPl1HLLWoAB+4gO1CxKD0DsrpgtBjpwtVluirLZF0ZbSo20AcBxC2OfcwTmFh1GDd/70okqHj+PjBoEnPCY89hzZGbaC7MYgLDaRc+l9l929m79X5EgywxsjjiDB72b+Jc2+sAUwdBiLzj2/DX34Y/eiKypgZ//n20nXpFUYZOY52/pvf+IlPO+jlDpA6NE4JLNyLvOhuqEfaiK9GfebevLZt5eePLxsyIJZ842ls9lKswdc6joyp9JtTL+Ciw3Lnm4ZL2omXYl16tX29bt1skbexg+x0FQWnHu35hZ4fdUptXHyYIMVG1pE/ofDUaC+za/hBp0vYdXlGV1vxkzhEIeHROm17OnS2AalK+3qmWF6EspGjYRnfPeUxB6BsDK2GAhuINohUjZ68m+OMz0Ccfjv3EPfA3N6MzKVKJ0EYCq+rIiavQG7ZmSjz1ny/omZEkvb2BmYdUh2KxIrmQtDvEqsfhPlI5QL5Le7QAXfffdevqrB+hEhR3erlvHu0XlFJU6/Qajzrfhy+CUyVNEo/5mwx0yTyHcw7B5HN9gyDAlChZENeGuAntlrfldlF7kLnh0ID16h2v9BUIA59MFv1smM0qaiXIY1di3vo45JIj0e/vwF78FeS2KahEyIoaWg0QqcLGUeTUlegD+z362LLobILGqS/1qsYnkn1FVnGFLbqUHlR7tAAsnsQfVBmolNHV0jAoKeLDFDhIV4J6/cW5vB+vS+MKQpDV293MUjKZlkv8IsWtJs2FOY9LJAnURnxFYAVrU1KbYK3vXrKhH0bt3z4r4WwKC01otX09P69ewBlGSDZ5qiMcJTC+aUm1IGvPrqliwDqkbgj/6lz0NSdjr98Cz7kavXmfX9wjx3wyGDuklaILMVKP0H1NmGrDWA0mImRjDSoCDzZgbxMZroBVnyuY3uiqWR5Q8MpSyMZ0cAVwSGxgub+g3N/eDc9aYotKduYKzZZ0E7bOECcpYtTGZLV+1tHTQe8yN33EplM5/MjjqA6NEoYRwyPPZWF6P3fee68vE5MWaZJgkwTbUQelMWnWGJo3gdYExkKYzeLtSA0NHVRCX7nYFAkCz0beN4Vun86bV/PhkhUD7Rhz6gqCT16GWsG97Br0O9t8Wrt+BMar6L4WTDV8hYD4ndtOkSSFtkWnYtjfhopBjhtGnrsOdiboN3YidYNEIdpIy93ypidHKORcqr1aoF7U9JA9gHbp4EHzAHrFaDky1XXhaEYE5c6iZ+530mZobJxNZzyJ2274tpcwdwghmzA0vgpTH2d+YR4TBAS1MSqjCnN7c0mXTZN8/DxikDTApqmvEtJMHPLBn8DVd8EzjvdaxCvvhB1zaKOZtYUDzRg1oJ+5JTNOz+4h6lVBjTbmaRsJ/uPp6GfuJX3L9Uhbvbxt44jfvffM+OcUFMc+lAdZdQRiQQOQIYPubcE1e+D5GwlOOx37779CnGcEdTpDH20n5/GbqJiPiAwS6mhPf8bDJIPK41IHtYNpOcM3AxLGAV0F/uqtH2gwvqa/okBpNxdozs2QJm0QgwnaNOemy7C5c6RpirMWxKGJZP1wmYDSGLhhM3LDZtg4DON1+Myt/i06i1/sdOqIVDqXXwkgTpHfOJLgi7+B/eMbcB+4FalHvubfMIzMW3TPQiZcyfD9aoCMhWhFYE0V1taQk8Z9FTBvoeGQiRA21OChacyLxjnmMy/gvndeBXu83Iz5NA+zgvX337q+cwd6Kfo8rzkUOngAuDRwVGtZM5AlMG5ANWBMT8duMYEMsDaltTA3QNQQYK3DqcM5xVm/yKoKlapfPPxwpE4OkKY+FFhrywBLteLx+iDwJVVgvCBEexG0grpZQCoG2glyzhqCLz0d+1+uw33gVhjxpZ2uH0YWHOxZ8OWhUyQU5OhhOGrYYwNTbZhuInMJus1r9OVpa+GVxyInjKJHBEQXrybZFNO8aBNv//S/IU+seSAqyjqojUVJUSx9zb5S1m7IQSABS+YAOgC2KMUfKWHGhYvoKZm0v5u1O1rN4ayl3WxkdGphGLQ61Flsan2JhxAq3r3bNLNfxalDwgibJj6RMwEu7/ErUKzWQWy9/t+6bKcXYNfeWjbykz7MiWNw5WXYd9wE/34XDFdg3iKrax5H2LOQVQsOGYtgXR3d10ImFzpBFGJFF9owZ2FXAlfvhnMnqP7WY6jWhOmTF1iz6WJe23426WEBZ150GT/77qcxozW0lWRloOsrgWXAwpWm2T9cPUD/C8hg4EjVx7iIfBBT9092IKkkJiAMDJVqlahao1KtYFNDmk3VALBpQhK3SZMkp5Cty/r7jfcAk9vuY3r3FoZWrCOMImbu24yN2x427uUw65EvuYrBrbRrsoaOip/3I4dXkWueifvsfei7fokMV5CWRSPxCd+Dc97DpRYZr8CaGvrArAeGTJDx/anvBM7kblQEjqghosTxTtZefhmPix7LM92TuDa6g28mn+Uplx7L6k8cxb6bt2ZyNtcRCnRD7qAR5ULPnGZ9+GVgH27dOxugM2o9v0bpizTSMYRM36c2Znz1YZx81kXErRYShJz6pMsIg4BbfnQNzYW5zL13DlVKc6IoTeKsfdt3+jTn/Pyi6uhKnI1pTO3t6ga1sLHFwHceRCLpYhCdo2IkYyER35XUTgg2jSHfeCb2ezvgD34E9QhtO8SCrK7D/lYmcsl4gVU19IH5rmDFORgKYKKOOW4Ujh1CL1oJBOiQElw6RnrpOkaDY/lTXsC7zFe4Lv4swV3buSncyhGXnsy+H2z2YUQ6/HA2paRw70tjp0p9Y48AFzA4MdDCcGbKKIR2ysACSRRUsrZrVyCOfOfQ7Owc7WYjf50wCkuDn6212DT1JZ6CWOf774LQG5Z1vvVMbV6xeCMLc/ebdwpJADdu9b/Pkj8RyfUGEgU+O2+0kYsORz7zVPSqh9DX/hCpVyDNjDw0UDPonrib8K0bRnc1/aIHGcW8cQiqgk62cTsayLoaTCbIyzYytGkVC6c6Lj78NTxFH8cr9H2sb7Wp/HIHyS3zNPfvYf+xxxEdMU7ywExuxdqtzUohtjft1+Upwg7RAAZmHUUgSEqJntg2YW2ItJV6WNhpDoWmSRubxpjA71ZnBO1oB7NGEUV8hq+KMZlszKblNnTVTAkshf6CDqTcoZPVo30FVEtxfkERtNlCVlUwf/EEeP1p2L/9Kfru25FahHZQOufQ0SrSsl32bihjBRtJtvgOjhjyFcj9C/46aiHaijExML2f9pNP4e0r3si0a/Hf7XtIH7oV1zycobvqTN+8GdnrmG5uIThzHO6eQcVDwVoYXd83hEugd4aPPFIGMGAYVTdx6tT7Vn3N6rQMWpiAsFon7elSdWlCmiSoc9jiiV25BzEkrQUac/v8oVMmIGm0/OtolsRpF1ZOWo2ufF0KFF5Bou1L1CzOO/ULF1vM2gryG0ejbzoJtYJe/k302h1Qi9CkvJVkKETnkm4qOxrBdFZ2WgfjFZ+vbJ33lYF1EAhmuAJPquFedQIvGnseM6bNB/d9HHfjjzG/Stg3uZ/KqlXIPTG0FOdm0E0TnVoXxXVDsVCCugeP5D+wCSwbCewXgPTwlup6oMJyTd8BL4ploHMOZzP3XnAe+bNNwNy+nbBvOyOr11MZGmdyy52ZDCwouztjWNi7PcveI6/Dk4zqda5rVEGWUBlB1lWRE1bAZesJnnM0VKukH7wD/adfQVM9fx+7fLKIZA2yGhlop3lTrFTEI3xZUiYraujOha7hBYKJItyJULn4eH5701t4oHUvn938XoJtEcHXFnA7mshkTHJ2ALFBp9vQdsjRCdQyPSKZwKUoO6PshLuYwfJYoQMDQYsc2qGU444fspTddCN9cKSqzUbM47H/7DlpmpDEcZ4XGOcyvX0HQesoggyuU/6I9LfCivhkyYjf1W3rEb/Dq3B4DQ6vIYdV4bAh2DiMHDGMHD9BWK8S372H9B9vg6t3wM4mVEOoSMbfF3aa4tlJtV7Hj2QhR/wEMDLmME6hnfj/O4dEgntsjTW/dwHP3vAb3Dj5bX71na8RfHUed/wEbEvg9ga0HRzRRBcs7Mtynuk2jAVZ3uUNQAeEgN7u4GXmgAeTAxRHvgmLngHe069gKjWC0JdrleFx1DmS1nwWObQL4WaKG+eCfLd6QoicDu3Uv3mPf2fhg8zo2gkMh5gLDoPL1qFPGId1dYJaFdew6EKKmYnRqRS9ZRr7r/eR3jKJbFnwLdhR4Ee8pIMUtdmuWhOhIxGycaQrfqmHyLohL0QNBA0UOWIkn5iiaxwb3/BEXrHh9Xxs84fY8ZVrCTYbrHVw3yTULXJODYxDT7PIqgh2eX5EniwwFUFL846pzn2QPn10fwfPI5QEahkC7sP+s/56W+pwQPCjWwgiECGo1FGbkrQWMkFG6k8SVT9IUdV1mPKuSLhwzq4rQmAd9xqJp2WrgvzeCfC6E2D1MNwyCVduh1umsduaMNlG5xJcuxAOIBsZH3rpl3rcve+Mx+KP07GfRLov9h7NZNrGyRQlRgNgZQ32tj1ljKIzhv1X38P/nPxTFj54E8G9Dpf665D1ETqd4vtNPTzMpMIDKVoV3DEx/CyGC4cyqXevzF56BWTd2yMHBoMPnAMUyznVMg7Q23iWK8AL+H8W50WNL2IKXb15eZYpYrwE3eW/75JOAa2ZfTBjugyj+NYtWjHmgnXw7sejQwF85D70cw/BzkYhKTY+9huBKOzu7k5TRpL5zKDbUNJvAdmrJYpYRWPryaaOHj+x3YmeJtMNOuf9RsvS/MIDcMN25OYGtmKyktLBhgjZ79BmhlzOWPTuGObU6w52xzDlkCp+Wkqme1hetq6PQA4w6NUHHpInHc1ChqZ2euOdb3fqmKXTPH9wNiGJm35wojE+KXRpBuOWSSOXWt9nIFmjZwDSSpC/eBz6xlPh/Xeg774NmtmZANWwK0vIQSrtmWDfM3nDaWnMLIs4WtIM8Wxn12gdWjPQSr36eS6FVRVkbzPrF1BoOSQx2Qm1vgKRlRHMW7/4gQegJLHodKYHqIEkisZdr+p194NdlPTBuA83B+icZds5ubtXj6yFyUVkrtWWL7asa3SZYtg3PMTNBeKtdxFW6wytPoL5XQ94N689PFWGrAl+6BLqPGX6+YvQx69GL/0m8ov9ntuvhN7gEmXAzPXS6d+lcJKn05mxFIZM9/nFVorUQrTtJ3DKXAojIdJMfQ4w3UKOGoaVVXQyLktdVSEVGDLoKgMPZucSpArrDOxzXqYuwMYQ3W1Lh1majjEX5eMc+ld4oOpfF8kF+w2lxM92P3SW+TtcaZJVkRrqhAnNp2kXGh+LPHfFeFp2KMRcfQkuUPTMq2AmRuuZ3r4zDLJXaitagtC7Z1d1J4l3ziXoGLUWStp8qqgq2rBeNDrjKWpd8FPAtBnAgp82otsayIY6Ug9gMvavm/hBGawIkGFBt2azja0vFeVIQX+WeG9gFZkAvS/JE2ZFcWK7VYAMSsV12QdGLYsOpphL5CNPBtQYxYnVhVGnmrbRpAnO4trz2FYjF42oyABle3FyeHf3aUW8+HJtDX74DHQ6Ri+4xrNrlQhaNs9B8ro/Pw62IEpVl53D2+EvXPa5XCYz7z6OzmmcHVFmhztIrfdk9bDLJzTaDH/oCOp/uMJXqQ50S8Pz/qsrsCaCtRGs8xS0PphAS2GFEPyeIfj7ANoKcXaza1kesau4YbIwmPdSamlodKmre5luwRwo+19UEN47lMAVkMCew9SkwBfl4tDe42Q0HZxzhOInc7cS5OzVcNOz0J/sRX/zO93BD6kbLGLou3Dpi+la/FsRXyj93PvyAjMxrKtnrKaBuZTh9aNUn7rCU83ZIEqdidGtDWQqgaaFLTHsSbtDNevK8e+b4LFvmkAX0o5GBjnSwA7N2WlTkt7JojJg6RGCygHwwAOWgb0TQrrant5Zfa7b5ao6IGoU0MNOR6aCmBBnLY19O/KW6LzlHN9oQSVE/vxkeOPJ6N/eBh+4E61G/qAm2xOjtfNcHThBI4/ryoDTuqRH/l3IdYzxjtVlfELLIqmD9cPojnlIQ/a84FcecDppFH1gARZsobPJzwnMX9c63zt4ZMBD72wgex3szcLRRIZt7HFIzaCtLi6hvYN/VHtauAZnBQc1I6g/UV5Gz5m6xR+hZAKOwg7KYFTtkDYuM5OO3NuCjFbhZUfDH21CGwqXfQ9+niV7qfZp9bsolCuTIoV6OHfjvexGX8LX0/7WgUI6fY3VEN26gDx2BbRrsL+FtEJ0qoEOBV7xm1hf489bn1pExuMEIwLDoVf83GVp/6jZfbcq6FoD99pyP4Jolkl1XXx3Vrf09HD0UvgPEwqWvhJz0ClX2lctdS/AZ/9S8Cj972aQYQNrq3DyKFyyBi5YDQno++6Fj232hlEJfWm0yAFU+dGsvQdV0x0bXxxyDsXWNMl1nMVJ4VI80LIzVRz8WQF3ziBPWIneD7qn5bGEhkXvWYDREMYD/7nWVNA1ARwW+t09q+iObAh3KL6Tviqw0cCWbFRscS5TaU6eDOgdkEXOKH0YVUDxtOuD0ZmVLsAYqAVQNeiQgfEQGQ9hdQQrQnQiQNZ4vF5XV2A4QmLQuxrw1jvge3t9V24Q+MmjiZYbSzrvlOkOO+GqH6WQnuPoB3fSSV/IID/2vXO0jIT4wY1DgQ9DN08iT1gJKyL07rnsc4tPUOf8DCRpg1QDdEdKcbaCqs/rGBNktUG3W58civTg/P0j7vvgDApV1DJXaxmdQQeaU609DEQ5gVTNkLN2NhzKOl9GzaXozgDqBioNNFaYSWFX2wstyOJlEPo7bvtQ79Liq7VgvLysAyEXj6+REoC1RMtzMT/ontScVz/OOT8UKohgwaJjoV/AH+/DnDaGXLgWd88s7GjTd2R4IP35Sh1YmQHgmzuDoqRXi12+7W6JULtM138QXID22OAiYECpgaR8Tp62sy6dxmClmvYWJiabOuaW+LC5y/Ynex11zNF88mMfZWRstDuosZhzqBbU33Lgj0xhSFb2O2tTKpUK73zn3/H5L3yeIKpgZxMYDmA0Qm+bRSci5Lg6HFGFqRQmE3Q+9e49UM9d1LL5AbXstacczPfw/Gi/xgOLw5QObNNeOvAgewQPig2U3pbwXv1ZaWql9FSbmsmvTD7Vu3coQp5paQa39sa1kp/OmkaNwdqEEzZt4slPeTKtdkwYBAPLQenVzheNVxb/f8e1JknCUL3GhRddxOc//znvZURgIUUjg46EMJOiP5uBWoCsjpDVEawNYVUI6yLk6BBSQecs7PFzkz2p5anm3kFT2mfyrjyxrVStHJwY5CAMQOg/E5yyDk0LSaDrfx6d835doSPXVDLUkMEziA/iK00SWu2Y2bm5rDFUyglsKctfDN2Unt3XZSIVxVpLtVphYWGh7PWM8YRSkiJBZuQth25rdddkVeR1A/cm5S0bZFVF0uVIJJB8PlNvHpMDUgOic3cvyTI1wQecFEr/TL+SWypM7BLtqUl7r86AJnDcxZgNp6O3XoFOb/Uzglya1+7Sk551z8nNsIa+VvIOq2swxkvKgyCgOIWkS1VmodiYwgEY3XBhnSsbuZZdbJpaPzEuDEpQeXe8sXjHZjLlUVGeNmvRn855/WHhzF9UMSNC8NqQYCQk/ucEN2n7vFenOdQg+dFz5THB2bT0Urf5I6oKHpA3F8HoDtyqZHKtsHsBJgQXY874PeTC9+AmtyKb3gCffTI6vzMvc5UlOp99H1f3dE8pB725uVlMEDA+Pu49gEifV+/8fm5ujjS1heGUijoYGR3xotMO+VXK4ZQkSagEhvm5+R70vRDpxLODhdpjQO7UlXIrSuXjK3Bnp5iGUrtYaDyt6RNLejgLxI/d0V7VT89E8oPwoMsbFUvhTWQATSpA0kKTGKr4Of/VCTSeKqDNijvlzcj3/gb95bvRF99G9LKbSafvQYI6KloiGz3t70/kNlEFZu7Gfv31ELczMaivEqy1ICE33/wznnzeeYyNj2c9gmXXbozBJgknPuZE/uztf0kQBjjr39M6x8jwCJ/65Mf5wuc/j5ige5ponrB3qeObb/5Z3tLWKTFyBDO1BH+/jsozx4kXGoTVbFCmcYhoFsMNVhMER7VSoXGSJT2iQbwtZagxjDkpxP0yhSgDyiqCrPBVlW07dH7pEeDFKfIPXxVcGHtaPHFbtay21dYMzG+B4ZOQiWPQlSfCzp8UxryC7LgB3fQKJKxhRo/B3vGv0NyXSbwKxiQUJokZnI3h5NcQPPca7Bcvyrpvg9IJn85afvKTHx/w43z32u9y9jlP5PkvfBGT+ycxgSEIAmZmpviTP/lTpib3L9MhBt0YXVj88JPH4S4Zxr5vL5CQqPU6VBzlfiSLFYukELxO4J8CgkaI2wVus832jb8fZqUQnWlIceh+h9uj+fDrXrdZHqGvj4AkrFAXlxJ86XE9aQPZ8WPYcBnODiEnvQh2/iyjNhOQCP3hWzFP+kf0mOehP3oL7s5/WX4AuvVDuMt/hLn8O+iVl3g2zkT+tTOHakzYK48tud4gqmCTNq1WC1XFZgdDiwlot9tElSpB4OXn6twieIfgXEGeHWbGnVrMR45DL1mBXnAn8T0LJaHUoskrTeSqgODdFXQlxM9twVQmODH+uJmhp4REJxkcQnJLitvT+duB0ZlHJgeQLh6eixryQ5HE06jGwH3fgjPfDO1ROPXlcN83Yct1/nBIC8RzuOte06GOQCqFNL1zbkDhPMD8IwVoMgdXnY95/s3w7GvQr1wKtuVfIzvS1bouY6al296RiFustVnp6DuO89NGM3jVWotRKQhTCqAW3V3pM0/JZhGCfPgE9BmrcOfdAg80kWqmBOrN0jvtZxldLSLovZb08ib5eoaSPzZaJaz84yqz2UDq9EoHrczwdLF4vbwpocugg6UESZZRpp6egMCgu+6A2z7q26baI8gz34vZcD6kFX9mb1ABU0OlgogfEJkTN7YJtuHHtGrnEMeMYXQJmCrEc9grnojWNiDP/Q7muKdliGFhSnhnfH0n9OS/p6Qz1AzV63z7+rt7zF0nwc2Jq957mi2+PG4E+djJ6FPXoOffCg80fVdxUihaMpvWVD3n33bZ78Tv4iDjA0JBIvFQsyjRqOHI947QOtOvQ/JDR/yNFInobxEvHJq5XBh4WXqAJekFLYBAzkIg6E/eh+z5qf9Zj6Xyso8y8qTXI7oOnD+JNH9bMd4JaYI59hnIWW+B8WN9uYgpC09cCkEd2pPolU9GbBUu/QZy4QdAE48xHBBH6Kp6nHNYl/3bkb0NqIG1MIkrP1gszBb/5RvRb56JHjWEXvJL9MFGNjyyo/sr+H9VZMgQ/dcalTfUkGqhhyJDPMX4o2zUKivPjDj+MyM0XmRoO4U5aL89RWe1LLzRMlS3fCJ4WXSwlAYSlpOKQomjmRpUgPYUXPNa5NmfhpFTaE0extBF72TFKZfS+s77aTz4owwTzxI424DHvhY59x+Rma24TW9Av/Y0WNiZXZ7r6g3SBkgNWpO4K8+DiVMIXng9KgHu2teBqZWZySWKsc7iixGMW2yydln1oNnR8SQp8uL18E+nwKtuhS/v7ErW2jaHe3N9hAGxQvjpMThLMOKIzguIX96AMAspodcx1lYajnxdFd4YsWuFw6GY2LDwhhbpj/1JZ3nsV2XRdv1looEHoIO1xKf34kv9IcjnAjr1AFz5YuSCdyEbnkVjO7RHLmT8ZWdQ+8VHmf3+x0gXNvs2bddGTv0j3E/eid7yLszlv0SfdyumvQuVyNu0UzSK0JveDnd+FILsdPDpX2G/cC7m+Tch57fQH74xzwmKY8B7oV91SuosTn38T62fQKollTDd8/mKMT9Jkeethw8+Dn3FLXDVTt8QGnlVsJxeRz6zEak6xKSARQIHksLhjmRikqQG4ZZhzFEG3eq8RkDh8GdUWfmXVabOUmbUUsHAA8rCW1vEVyceZUwKuBuDqPeDg1GXlwRqYeLXkupQfFZuQmRuK1z9Kjj5xcgT3oZNj2Zyxzi1U97ExPGX0rr2fzJ/57dBW+j2HyAnvgpTHUFHj0V++hdo40EwUSbtjtHREzBP/nckrGNv+yCYuvcG03ejX34SPPsnSByjP30bSLSk61NVrHXZWDlAXDZSZgmaymRu/zmHw4dPR3//Nrhqh28pF9BWijlrGP3KcbjPTCHfmoG6z2Uk8Mol8/dVwg8PQcXi7rG4SZ/jjB0Xsu4tVdJXRmytJDiUoCW0P5HSfk+MfdBmU1GLDk4Xx2seKQPQgQzAEkOi8lQ39b34ksJtH4ctP0DO/K+w6VW0pqq0glMYec4HWXna15j73j+T/OCvkPP+Gll/Ce5Hb0Ae+BQ6SJ00/xDuqZ+HJIa7PuJdvqmik7cjXz0P86wf41p70Vv/IaswbM81aiZadsRxTJwkWOswmSq579N3YTgvED13NfrhM+FNv4LPb/WTw8CPnXnsEHrFJvSjk/BnW3vTZF+EPBRTedcQSEj6ommiRDj894eI3hay9yhHi8Tv+h9YFv6uhf1+NhSq4/aLnbOHtuEPkgvQ7g+Ds8sBUpH8zzab+R8hc1vgurfB/V/BnPOn6Nrzmd8ZEqy4nOGXnEP9Fx9i/vp3YN1uX9KZYTo9WvlcXQlwD34Bvv185JIv+Wkjd380M4IhmLwFd8eH0MMuBv5hSSc1PDzM2PgEScYbiHiSSgphr3Q+cie3fNwYesM++MxD/ixhQBOLedwIXH0a7p93wP/YnJ0V3DO60wC3JbR/ww97WHdejdX/VGXyUtijKRGGaKfQek9C++NtmFIfIm3nQAlZ5JSwxbDzRyIEyFI15QGuppOg2MQjfUEIW74Pu34Op/0W8ri3YJPDmZ09nOqZf0N10zNIr/tHknt/ALS6SEcu63aePdx8Bfqd52Ke/mUwNdydH4Kgnr2HIrSXOEjLJ5Rf+9pXqdaqzM7PIwjVWo2H7r+fqan9fjRtQTtQGoae4omYTLCqiUXOGEU/dyp8cA/yPzb7xhBbwGE7g1KNgoHhjQEb31gneW3EQ8MpKZaaDYn/I6X9/8XYO9K82VUT6Qf2C8QTPSoxPUSPoIt9R5WaRrVRRUIVU1FM5L8l+87+L6b7MyZSgqpiKoqpKqamBHX/HY4o4ZhCXWXVmSrP+JTK61Plt1V5tWrlLQta+81/UTPxOIVhJRjxz5dQfboc+NcFlaNeoPx2Qzn6Oeo7NFHO+h/KJVdkW7iiPvia7r/5z4t9ZlHEFB6bfQfZc37vWOWzZ/n3F1E5uq5y09nKHx/n/x6KIuL/JqIYUamKEqJBXfTI3x7S425foRNuTKN4RId1VId/MazR8yOljhKJUhMlNEqQvW8QKCb7ls6/oWJC/2/vt+n+LawOa1Sp61JrbA6U+w1UmA5ie7uzRMtnABelYmp9jR+F6PS96DdfD9e+FMMvIYR4+xDxutcSvOxLBI//HURG/CkkQTWfMexRxxq6+Yuw/euw4dndYlvTAj5afN/SubMEUYSphJhK5L+jkCCKyuLPQYlVdq5APvH05BF0MoF/uL870bPz6BAIFG0rq06vcNzHR4n/NWLzUTFN56jMCvYdCc1nNkmuTPzcARF/7E4+h2CAo1UZXOD1tTxo9xS1Q68CHMYcGCtSGRAKStMqMq66c6U2yTp2A/Ser6Lbf4o87tXwmD/AtVbi4uMwT3w/wQnPwP7oH9GtP/G6wCAb+pwNjCCZgXhflyLGgmt2jWURcssmSel+5ahEX0vZALWoc11X284MvW6g6eFkMf78SG0rtVUBh722hnt9xOaxlCR21IZD3FcTmn8X435ukciLQjQtqKy0b9RPiZTXYggYNCUug01EJBsrdahVQKchZDkaukVJmMXOIshg4CBA2pPoDe9C7v8a8sQ/hcOeh9sDrvIM5JnnIne9H278MNrc6+Fktdk0rrD7OojHBjonipqwr/tIQi8ePfwF57PiZU/CxvOIGsJaFb1nkrv+8tO4JKUwbbVbAtpMpmYLNEisXszaQQojD/dKAmsvqzPyxzX2neaYbVoqFaFyv5K8u0VyRYLEvUne8hI3pSy768MDCpWLiBnQO1H+CoB3LJ4DClGlRpIkA7imggUWDzkoDWlS+k437IOXswQvCGFuF3LvVdC6AznqMRCsgf01ZMMFsOkCmNsKk3d5uxX1/MCRvwlTt0Jzl//0x74cae2C6bv6PUHgO3LcX13M7hfU2Hd4i/0nwd5NMQunrMB+8g7cbCOTj3Wzd7EOOW4I+buT4dv74CeTsCpC3nIU3N5Cfjjp0b9YGTk6ZP1fj5C8ucbOsZQkcFQCRf81JX1jTPqjNJN8Gd8lrAU53CG1+fZM6yjsv6hSwabtJc8PXNIAVJWoUsfarBly0HFVyz6iTAZ3FecKBtsdtLzrVuT+LyEjTWTj6ehcFdoTyAnPRlYcBftvg/YkTN3uD5g+9nJk5k5k3y+Rxnb0cX8EC1tg9sGyERiPuSeXHYNuUNjdgPk2zLdI5pu4T90Js+1uJ5ERP4Nv0wh86DT06r3Ie+6DlSH8xTGw38I/PACxUqkb1r5imMrf1tj3WJiNU6KVQnCTJfnDNunHE2j6Q6UklUIjlWTx/1AyeBmgoepK5aOoQtpuHroHAAijSjanLykYgPYrUpcjLNGlIGrpHjQRRP5olwe+jez5FrJ+HTJ+EjrThKFj4IgL/PFu0/fDvpuguQuRAG3sQWbvQxrb4fgXwvbvIS7u3ijj8XnznMfAiUOwkGQJvx9cJZ+4u2AAXXGd/OXx6N1N+Lu7PX+zpuIPy/znrZAqI+dUWPE3wzSeGzKVOHQMoqZD3xkTv6ONe8ghFUGd6T8r+BDqNunh/0qJeOZlw6hKYAxJ0n54ULBNY6KoThq3+odAD8AHFzfURVa/qGzM9ZtZ90w4hG67BXa8GDnthcjJf4ImY0gaoqe8FQ47H371Adhzc3YvIxSL7L8VVp6QzxbufU9V68e8tVJ/Byw51N0rQxeAuQT52bQH4kKDbm/BF1tU1hpGfrdO8syQ3amfGxCtAb0qIXl/jHvQelIo8DV98dSxQx3sUG7F6QB0PUSdQhhGftM+XC4gSWIq9dFMJWNLV7DsaSS6WOmgZWCj9yQS1x0Jq7d8Enng28gZf4hueB4yuw/qG9DT/xS2fQs2fw3iWf9YlyLTd+dj6fpvokUPq4PJRrFUDMyqZ/IGXLTsa6LN7LzBVDGhMPLMKualFeZXO5I5S3iEYO612D+OSb+fIiFINQNzcsOTfge6nLSvkPEvfiRM936KMZggoNWcO+ggMvBreHQFSWqJW42liaCDevGe+cKLtmtJV1lsU9AYNpyDPO7NUFkPk3ejYmHuAXjoqzB5h59DWBtD27OFkWqFmcDHTcB5G7L5xf4EMB6aQa/bnmnve676tBqyJ0V3J0QnBNReWSU9PaA975C1mTzxkwn2PxJ0QX3XT+oFH2Xp9sG6+95yRAbiL2X0V4mqdSpRyELPwRqHbABRVKE6NMb83MxBnUvblwLocq5mANlULEMlBNvwZwduegEc9WwkbsDCdnBNdO/PYeeN0J4uKZJzt9tpHx8IoUv/kEzjASCpQuV5EVwaYkODi5TgCAPXp6T/EqOdOK+AlZ68Rg7x5g+orpZ4Xuf6h8cmSJrzxHHr4RtA5wGj46toxTFJqzHgAy3yIQ+tpXjpXEGyeO0U0RgdPgxOfBEysQnmtqHJHJLMwe6b0f33ZBpD02Nj2q+F0h71psnGvKCY0wzmhRFsMNgWmI2C7He4T6Todak3qop0y7q+zyz97Wc8/AFPg+wlrNYYGhpmdmrPIdURS3qB+ugKZqcnS4dAHkxIGMgzLTseSv/kCgm8hhBF1p4KRz/Vs4MLO8C10YVdyO7b0eZkD1a6nLJakRWCXBoiTzA+W1qRNXV+I8V92aJzftfjpDwqedB90d75yoMSwcH3cfmGIoxNrKS5MEuyjN1/0EY4MrYSq9Ccn3l4iy8HCSEMrB174qJLIIiQjefA2tMgXoDWPkjnfQva9Pbs5PHFrzVHlA3I6QFyniCrAt/CvR74lUM/m+IecvngSbGDYnyxsVUH3KIBndWyjPs5wIt0X89RHx4nikJmp/YeMpKw9IONYXzFYczPz/ke+b45QQdnDLJkoaA9o1CXmE/cOaPQWQSHDq9C1p8BtTFoT6FpA+IZZHonOj+7xAUocliAeXIIR4nHCFYDLUWvsbgbMgVRZDLKdzn6O+2L4Qcm9Cl1NXUNafBkEIAgqjA+vpKZyV0FddMjaACdB1YqVYbHVjM9tS/Pog+4QxcVkCyW2ByM3GUAPN1hBFceiaw5zlcO8QwiCdqaQScnIRvymL9/TZDTQuQxgZ/TM6YwAfzcotdYtJkNeCgciCF9Zdhi922ASqOEpveIbVSKapwe1HRQkmxYsWotjblJ2q3mw8ISl/VVHxqlUh9hZmpfYWbdUtY96G0G9RvI4kqjJQ1s0A3uoIohsvYoGBv3CmRtgYmh3fBnB4vzC71BkAmgBqxW2GPR71l0ewaBG1/WLeqGe3bn4NNXe8bc933kZZRKA957bMUaXNpifnaaQwmqh5SIjoxOYKIas9P7e4xAD/JtpH/mwAFfp99QpOcVuiebZu5waBhZu9ZP89A2hAnULISpH9c+YtHRjFK+1X9rRiB1uPlSx/XAgRKDW9LyBtIS1rjEYi8K8Q9Y/InVqEuYm5k8qAmhD8sAOk8aGZsgjIaYndmPS9ODzAUPtT5eygvAQKitUPvLyjE4fBjGBCopVBOoWsSk6M4EvS31pI1Iib/om1QykBdZ5PeLO8ADT/5exOAkCBgdX4XamLmZyUPeyw+7FB0aHqU2NMbs7EyXeZJH0gCEwa3pB7h7qgNcquaCChmJ/NSyIBvOPO2ysTRknbcyGHOVAYBRryq645F06bu83GrIzwboeo2wUmN0fIKk1WB+bvrhLN8jg0VUKlVGxlfSasc05ue6ZI4st5QZlOH2c0UDjsdaxEAG1OB9xJQOqHKy419UB1//Yju9NzTkAyYWd8lyoLDfM9+g05tRHx6lXq/TmJum1Wo87AV82AZQnGAxPDpBEFZptRo+G+2QMUsNt1vqdKNFF70X/tR+I+vsHC0fXT3wgJ2+BexBphctTKRcrhYObJYDgVy908yXYlVFqNSGGBoeRm3K3MwUblGi6+AW9BFHI8MoYmh4DExI3G4Rt1pZ00XvbDPtz4AH1sxLBM7eakgHM2blZxXdtZbJFO3hLRZJxjpGlxNHUqTqdDnFzyLn+pbfTMKQarVOpVJFUJqNOeJ265FcrkfeALqGUKFaGyIIIpwqaRL7I96d9Sd/4jhgkKQfXVs0Q17mUCQOiDXoAYCdA2ERi2EfugQm4mt5MYIxAWFUIYoqBEGAswmt5gJJ3P51LNOvzwCKCUwYVQijCoEJM5dqSj36xclW0jnNo/dY2kW4ge7AimIE0MFpourgFALpSd4LiL701/mDNHZFVlsWxUXKDGc+2j2bQ5APtFRLmsQkcZw1s/wa1+fXbQCD3lBM4K1dgj6XLYvc4LJvPrTLL56o8ev9kMsBdMip787sP3VuSQHnfwoDePTr/6wv8+gteNQAHv161AAe/VpOrHzUAP4f/tJHDeDRr0cN4NGv/3Rf/z+Ma/EDechguwAAAABJRU5ErkJggg==";
const APP_FAVICON = "data:image/png;base64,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";

const LOGO_TINT = ["#5b8def","#00e08a","#f0b90b","#e6486a","#a06bff","#f7a600","#1972f5","#ff8a3d"];
const LOGO_SOURCES = [
  (b) => `https://cdn.jsdelivr.net/gh/spothq/cryptocurrency-icons@master/128/color/${b}.png`,
  (b) => `https://raw.githubusercontent.com/spothq/cryptocurrency-icons/master/128/color/${b}.png`,
  (b) => `https://assets.coincap.io/assets/icons/${b}@2x.png`,
];
function CoinLogo({ base, size = 34 }) {
  const [srcIdx, setSrcIdx] = useState(0);
  const tint = LOGO_TINT[(base.charCodeAt(0) + (base.charCodeAt(1) || 0)) % LOGO_TINT.length];
  if (srcIdx >= LOGO_SOURCES.length) {
    return (
      <span style={{ width: size, height: size, borderRadius: "50%", background: tint + "22",
        border: `1px solid ${tint}`, color: tint, display: "inline-flex", alignItems: "center",
        justifyContent: "center", fontSize: size * 0.42, fontWeight: 800, flexShrink: 0 }}>
        {base.slice(0, 1)}
      </span>
    );
  }
  return (
    <img src={LOGO_SOURCES[srcIdx](base.toLowerCase())}
      alt={base} width={size} height={size} onError={() => setSrcIdx((i) => i + 1)}
      style={{ borderRadius: "50%", flexShrink: 0, background: "var(--border1)" }} />
  );
}

function Sparkline({ closes, up, height = 56, margin = "10px 0 4px" }) {
  if (!closes || closes.length < 2) return null;
  const pts = closes.slice(-50);
  const min = Math.min(...pts), max = Math.max(...pts);
  const range = max - min || 1;
  const w = 100, h = 40;
  const path = pts.map((p, i) => {
    const x = (i / (pts.length - 1)) * w;
    const y = h - ((p - min) / range) * h;
    return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const color = up ? "#00e08a" : "#ff4d6d";
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none"
      style={{ width: "100%", height: height, margin: margin, display: "block" }}>
      <path d={path} fill="none" stroke={color} strokeWidth="1" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

// ── Piyasa Genel Görünümü ──────────────────────────────────
async function fetchFearGreed() {
  const r = await fetch("https://api.alternative.me/fng/?limit=1");
  if (!r.ok) throw new Error("x");
  const j = await r.json();
  const d = j.data[0];
  return { value: parseInt(d.value), label: d.value_classification };
}
async function fetchGlobal() {
  const r = await fetch("https://api.coingecko.com/api/v3/global");
  if (!r.ok) throw new Error("x");
  const j = await r.json();
  const d = j.data;
  return {
    btcDom: d.market_cap_percentage.btc,
    ethDom: d.market_cap_percentage.eth,
    totalMcap: d.total_market_cap.usd,
    totalVol: (_apiOk("coingecko"), d.total_volume.usd),
    mcapChange: d.market_cap_change_percentage_24h_usd,
  };
}
async function fetchTrending() {
  const r = await fetch("https://api.coingecko.com/api/v3/search/trending");
  if (!r.ok) throw new Error("x");
  const j = await r.json();
  return j.coins.slice(0, 7).map((c) => c.item.symbol.toUpperCase());
}

const FG_COLOR = (v) => v <= 25 ? "#ff4d6d" : v <= 45 ? "#f0a030" : v <= 55 ? "#f0c040" : v <= 75 ? "#9ed85b" : "#00e08a";
const FG_TR = { "Extreme Fear": "Aşırı Korku", "Fear": "Korku", "Neutral": "Nötr", "Greed": "Açgözlülük", "Extreme Greed": "Aşırı Açgözlülük" };

// Yarım daire gösterge (gauge) — Korku/Açgözlülük için. 0=sol, 100=sağ.
// Renk: sol yeşil (düşük risk) → orta sarı → sağ kırmızı (açgözlülük = riskli)
function Gauge({ value, label }) {
  const v = Math.max(0, Math.min(100, value || 0));
  const cx = 100, cy = 100, r = 78;
  // yarım daire: 180° (sol) → 0° (sağ)
  const polar = (deg) => {
    const rad = (deg * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy - r * Math.sin(rad) };
  };
  const arc = (startDeg, endDeg, color) => {
    const s = polar(startDeg), e = polar(endDeg);
    const large = Math.abs(endDeg - startDeg) > 180 ? 1 : 0;
    const sweep = startDeg > endDeg ? 1 : 0;
    return <path d={`M ${s.x.toFixed(1)} ${s.y.toFixed(1)} A ${r} ${r} 0 ${large} ${sweep} ${e.x.toFixed(1)} ${e.y.toFixed(1)}`}
      stroke={color} strokeWidth="16" fill="none" strokeLinecap="round" />;
  };
  // değer açısı: 0 → 180°(sol), 100 → 0°(sağ)
  const angle = 180 - (v / 100) * 180;
  const needle = polar(angle);
  return (
    <svg viewBox="0 0 200 130" style={{ width: "100%", maxWidth: 220, display: "block", margin: "4px auto 0" }}>
      {/* renk yayları: sol yeşil → sarı → kırmızı */}
      {arc(180, 120, "#00e08a")}
      {arc(120, 60, "#f0c040")}
      {arc(60, 0, "#ff4d6d")}
      {/* ibre */}
      <line x1={cx} y1={cy} x2={needle.x.toFixed(1)} y2={needle.y.toFixed(1)}
        stroke="var(--text0)" strokeWidth="3" strokeLinecap="round" />
      <circle cx={cx} cy={cy} r="6" fill="var(--text0)" />
      {/* değer */}
      <text x={cx} y="86" textAnchor="middle" fontSize="26" fontWeight="800" fill={FG_COLOR(v)} fontFamily="system-ui,sans-serif">{v}</text>
      {label && <text x={cx} y="120" textAnchor="middle" fontSize="12" fontWeight="700" fill={FG_COLOR(v)} fontFamily="system-ui,sans-serif">{label}</text>}
    </svg>
  );
}

const fmtBig = (n) => {
  if (n == null) return "—";
  const r = curRate();
  const v = r ? n * r : n;
  const sym = r ? CUR_SYM[MONEY.cur] : "$";
  if (v >= 1e12) return `${sym}${(v / 1e12).toFixed(2)}T`;
  if (v >= 1e9) return `${sym}${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${sym}${(v / 1e6).toFixed(1)}M`;
  return `${sym}${Math.round(v).toLocaleString("en-US")}`;
};

function MarketOverview() {
  const [fg, setFg] = useState(null);
  const [glob, setGlob] = useState(null);
  const [err, setErr] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [f, g] = await Promise.allSettled([fetchFearGreed(), fetchGlobal()]);
        if (!alive) return;
        if (f.status === "fulfilled") setFg(f.value);
        if (g.status === "fulfilled") setGlob(g.value);
        if (f.status !== "fulfilled" && g.status !== "fulfilled") setErr(true);
      } catch (e) { if (alive) setErr(true); }
    };
    load();
    const id = setInterval(load, 5 * 60 * 1000); // 5 dakikada bir
    return () => { alive = false; clearInterval(id); };
  }, []);

  return (
    <div style={S.card}>
      <div style={S.cardHead}>PİYASA GENEL GÖRÜNÜMÜ</div>
      <div className="mo-grid">
        {/* Fear & Greed */}
        <div className="mo-fear" style={{ ...S.moCell, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", minHeight: 150 }}>
          <div style={S.moKey}>Korku / Açgözlülük</div>
          {fg ? (
            <Gauge value={fg.value} label={FG_TR[fg.label] || fg.label} />
          ) : <div style={S.moLoad}>…</div>}
        </div>

        {/* BTC Dominance */}
        <div className="mo-item" style={{ ...S.moCell, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center", minHeight: 150 }}>
          <div style={S.moKey}>BTC Hakimiyeti</div>
          {glob ? (
            <>
              <div style={{ fontSize: 40, fontWeight: 800, color: "#f0b90b", letterSpacing: -1, lineHeight: 1.1 }}>{glob.btcDom.toFixed(1)}%</div>
              <div style={{ fontSize: 13, color: "var(--text3)", marginTop: 4 }}>ETH: {glob.ethDom.toFixed(1)}%</div>
            </>
          ) : <div style={S.moLoad}>…</div>}
        </div>

        {/* Toplam piyasa değeri */}
        <div className="mo-item" style={{ ...S.moCell, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", textAlign: "center", minHeight: 150 }}>
          <div style={S.moKey}>Toplam Piyasa Değeri</div>
          {glob ? (
            <>
              <div style={{ fontSize: 34, fontWeight: 800, letterSpacing: -1, lineHeight: 1.1 }}>{fmtBig(glob.totalMcap)}</div>
              <div style={{ fontSize: 13, fontWeight: 700, marginTop: 6, color: glob.mcapChange >= 0 ? "#00e08a" : "#ff4d6d" }}>
                {glob.mcapChange >= 0 ? "▲" : "▼"} {Math.abs(glob.mcapChange).toFixed(2)}% <span style={{ color: "var(--text4)", fontWeight: 500 }}>(24s)</span>
              </div>
              {glob.totalVol != null && (
                <div style={{ fontSize: 12, color: "var(--text3)", marginTop: 6 }}>
                  24s Hacim: <span style={{ fontWeight: 700, color: "var(--text1)" }}>{fmtBig(glob.totalVol)}</span>
                </div>
              )}
            </>
          ) : <div style={S.moLoad}>…</div>}
        </div>

      </div>
      {err && <div style={{ ...S.muted, marginTop: 8 }}>Bazı piyasa verileri şu an alınamadı (kaynak geçici sınır koymuş olabilir).</div>}
      <div style={{ ...S.muted, marginTop: 8, fontSize: 10.5 }}>
        Veriler: alternative.me (Korku/Açgözlülük) ve CoinGecko (hakimiyet, piyasa değeri, hacim). 5 dk'da bir güncellenir.
        Korku/Açgözlülük bir duygu göstergesidir, fiyat tahmini değildir.
      </div>
    </div>
  );
}

// Seçili coinin tam detay kartı: grafik, sinyal, seviyeler, türev, AI yorumu.
// Hem Genel hem İzleme sekmesinde kullanılır.
function CoinDetail({ sel, selected, interval, setIntervalSel, cap, setCap, riskP, setRiskP, draftStatus }) {
  // Sermaye + risk% artık App'ten gelir (Firestore'da, cihazlar arası aynı)
  if (!(sel && !sel.error && sel.sig)) return null;
  const srAll = findSupportResistance(sel.ohlc); // S/R bir kez hesaplanır (sentez + merdiven)
  // Tek cümlelik durum özeti — 12 kartı okuma yükünü tek bakışa indirir
  const synth = (() => {
    const g = sel.sig;
    const trendTxt = g.trendState === "yukarı" ? ["Trend yukarı", "#00e08a"]
      : g.trendState === "aşağı" ? ["Trend aşağı", "#ff4d6d"] : ["Trend belirsiz", "var(--text3)"];
    const sigTxt = g.verdict === "BEKLE" ? ["sinyal yok (BEKLE)", "#f0c040"]
      : [`${g.verdict} · güven ${g.confidence}`, g.verdict === "AL" ? "#00e08a" : "#ff4d6d"];
    const parts = [];
    if (srAll && srAll.sup[0]) parts.push(`destek ${(((srAll.sup[0].level - g.price) / g.price) * 100).toFixed(1)}%`);
    if (srAll && srAll.res[0]) parts.push(`direnç +${(((srAll.res[0].level - g.price) / g.price) * 100).toFixed(1)}%`);
    return { trendTxt, sigTxt, srTxt: parts.join(" · ") };
  })();
  return (
    <>
      {/* ÖZET ŞERİDİ — "şimdi durum ne?" tek cümlede */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 10px", alignItems: "center",
        padding: "9px 14px", marginBottom: 10, borderRadius: 12,
        border: "1px solid var(--border2)", background: "var(--bg2)", fontSize: 13, fontWeight: 600 }}>
        <span style={{ color: synth.trendTxt[1] }}>{synth.trendTxt[0]}</span>
        <span style={{ color: "var(--text4)" }}>·</span>
        <span style={{ color: synth.sigTxt[1] }}>{synth.sigTxt[0]}</span>
        {synth.srTxt && (<>
          <span style={{ color: "var(--text4)" }}>·</span>
          <span style={{ color: "var(--text2)", fontWeight: 500 }}>{synth.srTxt}</span>
        </>)}
      </div>
        {sel && !sel.error && sel.sig && (
          <div style={S.card}>
            <div style={S.selHead}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <CoinLogo base={selected} size={34} />
                <div>
                  <span style={{ fontSize: 20, fontWeight: 700 }}>{selected}/USDT</span>
                  {sel.ex && <span style={{ ...S.exTag, color: EX_COLOR[sel.ex] || "var(--text2)", borderColor: EX_COLOR[sel.ex] || "var(--border2)" }}>{sel.ex}</span>}
                </div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: 20, fontWeight: 700, color: sel.change >= 0 ? "#00e08a" : "#ff4d6d" }}>{fmtPrice(sel.price)}</div>
                <div style={{ fontSize: 12, color: sel.change >= 0 ? "#00e08a" : "#ff4d6d" }}>
                  {sel.change >= 0 ? "+" : ""}{sel.change.toFixed(2)}%
                </div>
              </div>
            </div>

            {/* zaman aralığı seçimi */}
            <div style={{ display: "flex", gap: 6, margin: "12px 0" }}>
              {INTERVALS.map((i) => (
                <button key={i.v} className="chip" onClick={() => setIntervalSel(i)}
                  style={{ ...S.chipSm, borderColor: interval.v === i.v ? "#5b8def" : "var(--border2)", color: interval.v === i.v ? "#5b8def" : "var(--text2)" }}>
                  {i.label}
                </button>
              ))}
            </div>

            {/* Sinyal kutusu */}
            <div style={{ ...S.signalBox, borderColor: TONE[sel.sig.tone] }}>
              <div style={S.signalTop}>
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <span style={{ ...S.signalIcon, background: TONE[sel.sig.tone] }}>
                    {sel.sig.verdict === "AL" ? "↗" : sel.sig.verdict === "SAT" ? "↘" : "→"}
                  </span>
                  <div>
                    <div style={{ fontSize: 18, fontWeight: 800, color: TONE[sel.sig.tone] }}>{sel.sig.verdict} SİNYALİ</div>
                    <div style={{ fontSize: 11, color: "var(--text3)" }}>
                      Güven: {sel.sig.confidence.toUpperCase()} (%{Math.round(sel.sig.strength * 100)})
                    </div>
                  </div>
                </div>
                <div style={{ textAlign: "right" }}>
                  <div style={{ fontSize: 10, color: "var(--text3)", letterSpacing: 1 }}>ZAMAN UYUMU</div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: sel.mtf ? TONE[sel.mtf.atone] : "var(--text3)" }}>
                    {sel.mtf ? `${sel.mtf.align} (${sel.mtf.agree}/${sel.mtf.total})` : "—"}
                  </div>
                </div>
              </div>

              {/* Renkli güven çubuğu */}
              <div style={S.barTrack}>
                <div style={{ ...S.barFill, width: `${Math.round(sel.sig.strength * 100)}%`,
                  background: CONF_COLOR[sel.sig.confidence] }} />
              </div>

              {/* Basit fiyat grafiği (sparkline) */}
              <Sparkline closes={sel.closes} up={sel.change >= 0} />

              {sel.sig.stop != null && (
                <div style={S.tpGrid}>
                  <div style={S.tpCell}><div style={S.tpKey}>Giriş</div><div style={S.tpVal}>{fmtPrice(sel.sig.price)}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>Stop-Loss (ATR+swing)</div><div style={{ ...S.tpVal, color: "#ff4d6d" }}>{fmtPrice(sel.sig.stop)}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>Hedef 1</div><div style={{ ...S.tpVal, color: "#00e08a" }}>{fmtPrice(sel.sig.tp1)}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>Hedef 2</div><div style={{ ...S.tpVal, color: "#00e08a" }}>{fmtPrice(sel.sig.tp2)}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>R/Ö (TP1 · TP2)</div><div style={S.tpVal}>
                    {sel.sig.rr != null ? `1:${sel.sig.rr.toFixed(1)}` : "—"}{sel.sig.rr2 != null ? ` · 1:${sel.sig.rr2.toFixed(1)}` : ""}
                  </div></div>
                </div>
              )}
              {sel.sig.stop != null && sel.sig.verdict === "BEKLE" && (
                <div style={{ ...S.signalNote, marginTop: 6 }}>
                  ℹ Yukarıdaki seviyeler REFERANSTIR — şu an aktif sinyal yok (BEKLE). Eğilim {sel.sig.score > 0 ? "hafif yukarı" : "hafif aşağı"} ama
                  koşullar işlem için yeterince net değil. Bu seviyeler "işleme girersem nerede dururum" sorusunun cevabıdır, girme daveti değil.
                </div>
              )}

              <div style={S.reasonsTitle}>Sinyal Nedenleri</div>
              <div style={S.reasonsGrid}>
                {sel.sig.reasons.map((r, i) => (
                  <div key={i} style={S.reasonItem}>
                    <span style={{ color: r.includes("aşırı satım") || r.includes("yukarı") || r.includes("pozitif") || r.includes("alt Bollinger") ? "#00e08a" : "var(--text3)" }}>•</span> {r}
                  </div>
                ))}
              </div>
              {/* Haber riski satırı (opsiyonel — veri yoksa gösterilmez) */}
              {sel.newsRisk && (
                <div style={{ marginTop: 10, fontSize: 12, color: "var(--text2)" }}>
                  Haber riski: <span style={{ fontWeight: 700, color: sel.newsRisk.level === "yüksek" ? "#ff4d6d" : sel.newsRisk.level === "orta" ? "#f0a030" : "#00e08a" }}>
                    {sel.newsRisk.level.toUpperCase()}</span> <span style={{ color: "var(--text4)" }}>· {sel.newsRisk.reason}</span>
                </div>
              )}
            </div>

            {/* ===== POZİSYON HESABI (sinyale gömülü — Araçlar'daki hesaplayıcı da duruyor) ===== */}
            {sel.sig.stop != null && (() => {
              const c = parseFloat(cap) || 0;
              const rp = Math.min(Math.max(parseFloat(riskP) || 0, 0.1), 5);
              const perUnit = Math.abs(sel.sig.price - sel.sig.stop);
              const riskAmt = c * rp / 100;
              const qty = c > 0 && perUnit > 0 ? riskAmt / perUnit : 0;
              const posVal = qty * sel.sig.price;
              return (
                <div style={{ marginTop: 14, padding: "10px 12px", borderRadius: 10, border: "1px solid var(--border2)", background: "var(--bg1)" }}>
                  <div style={{ ...S.cardHead, marginBottom: 8 }}>BU SİNYALDE POZİSYON HESABI</div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                    <input value={cap} onChange={(e) => setCap(e.target.value)} placeholder="Sermayen ($)"
                      inputMode="decimal" style={{ ...S.input, width: 120, marginBottom: 0 }} />
                    <small role="status">{draftStatus("capital")}</small>
                    <span style={{ fontSize: 11.5, color: "var(--text3)" }}>risk %</span>
                    <input value={riskP} onChange={(e) => setRiskP(e.target.value)} placeholder="1"
                      inputMode="decimal" style={{ ...S.input, width: 56, marginBottom: 0 }} />
                    <small role="status">{draftStatus("riskPct")}</small>
                  </div>
                  {c > 0 && qty > 0 ? (
                    <div style={{ marginTop: 8, fontSize: 12.5, lineHeight: 1.6 }}>
                      Stop'a mesafe <b>{fmtPrice(perUnit)}</b> → riske atılan <b>{fmtPrice(riskAmt)}</b> (%{rp}) →
                      alınacak miktar: <b style={{ color: "#5b8def" }}>{qty.toLocaleString("en-US", { maximumFractionDigits: 6 })} {selected}</b>
                      {" "}(≈ <b>{fmtPrice(posVal)}</b> pozisyon)
                      {posVal > c && <span style={{ color: "#f0c040" }}> — pozisyon sermayeden büyük: kaldıraç gerektirir, dikkat!</span>}
                    </div>
                  ) : (
                    <div style={{ ...S.muted, marginTop: 8, fontSize: 11.5 }}>
                      Sermayeni gir → stop bu seviyedeyken sermayenin %{riskP || 1}'inden fazlasını
                      riske atmadan kaç coin alabileceğini söyler.
                    </div>
                  )}
                </div>
              );
            })()}

            {/* ===== DESTEK / DİRENÇ BÖLGELERİ ===== */}
            {(() => {
              const sr = srAll;
              if (!sr) return null;
              const dist = (lvl) => ((lvl - sr.price) / sr.price) * 100;
              const rowStyle = { display: "flex", justifyContent: "space-between", alignItems: "center",
                padding: "5px 10px", borderRadius: 7, fontSize: 12.5, marginTop: 4 };
              return (
                <div style={{ marginTop: 14 }}>
                  <div style={S.cardHead}>DESTEK / DİRENÇ BÖLGELERİ <span style={{ color: "var(--text4)", fontWeight: 400, letterSpacing: 0 }}>(bu zaman diliminde, pivot analizi)</span></div>
                  {sr.res.slice().reverse().map((c, i) => (
                    <div key={"r" + i} style={{ ...rowStyle, background: "rgba(255,77,109,0.07)", border: "1px solid rgba(255,77,109,0.25)" }}>
                      <span style={{ color: "#ff4d6d", fontWeight: 800 }}>D{sr.res.length - i} · Direnç</span>
                      <span style={{ fontWeight: 700 }}>{fmtPrice(c.level)}</span>
                      <span style={{ color: "var(--text3)", fontSize: 11 }}>+{dist(c.level).toFixed(1)}% · {c.touches} dokunuş{c.fibR ? <span style={{ color: "#f0b90b", fontWeight: 800 }}> · ★ Fib {(c.fibR * 100).toFixed(1)}</span> : null}</span>
                    </div>
                  ))}
                  <div style={{ ...rowStyle, background: "var(--bg1)", border: "1px dashed var(--border3)" }}>
                    <span style={{ color: "var(--text2)", fontWeight: 700 }}>Şu an</span>
                    <span style={{ fontWeight: 800 }}>{fmtPrice(sr.price)}</span>
                    <span style={{ color: "var(--text4)", fontSize: 11 }}>son kapanış</span>
                  </div>
                  {sr.sup.map((c, i) => (
                    <div key={"s" + i} style={{ ...rowStyle, background: "rgba(0,224,138,0.07)", border: "1px solid rgba(0,224,138,0.25)" }}>
                      <span style={{ color: "#00e08a", fontWeight: 800 }}>S{i + 1} · Destek</span>
                      <span style={{ fontWeight: 700 }}>{fmtPrice(c.level)}</span>
                      <span style={{ color: "var(--text3)", fontSize: 11 }}>{dist(c.level).toFixed(1)}% · {c.touches} dokunuş{c.fibR ? <span style={{ color: "#f0b90b", fontWeight: 800 }}> · ★ Fib {(c.fibR * 100).toFixed(1)}</span> : null}</span>
                    </div>
                  ))}
                  {sr.fib && (
                    <div style={{ marginTop: 8, fontSize: 11, color: "var(--text3)", lineHeight: 1.6 }}>
                      <span style={{ fontWeight: 800, color: "var(--text2)" }}>Fibonacci</span> (son büyük salınım {sr.fib.dir}):{" "}
                      {sr.fib.levels.map((l, i) => (
                        <span key={i} style={{ color: l.confluent ? "#f0b90b" : "var(--text3)", fontWeight: l.confluent ? 800 : 500 }}>
                          {i > 0 ? " · " : ""}%{(l.r * 100).toFixed(1)} → {fmtPrice(l.price)}{l.confluent ? " ★" : ""}
                        </span>
                      ))}
                    </div>
                  )}
                  <div style={{ ...S.muted, marginTop: 8, fontSize: 10.5 }}>
                    ★ = Fib seviyesi kanıtlı pivot bölgesiyle çakışıyor → iki bağımsız neden, güçlü bölge.
                    Fib'in gücü sihirden değil, kalabalığın aynı seviyeye bakmasından gelir.
                    Bunlar kesin çizgi değil BÖLGEDİR — fiyatın geçmişte en az 2 kez döndüğü yerler.
                    Dokunuş sayısı arttıkça bölge güçlenir; ama her bölge eninde sonunda kırılır. Zaman
                    dilimini değiştirince seviyeler de değişir (1g seviyeleri 15dk'dakilerden önemlidir).
                  </div>
                </div>
              );
            })()}

            {/* ===== TÜREV PİYASA ANALİZİ (opsiyonel — Binance vadeli verisi varsa) ===== */}
            {!sel.derivative && (
              <div style={{ ...S.signalNote, marginTop: 14, padding: "10px 12px", border: "1px solid var(--border2)", borderRadius: 10 }}>
                ⚠ Türev verisine (funding, açık pozisyon, long/short) şu an ulaşılamıyor. Bulunduğun
                ülkeden Binance vadeli uçları engellenmiş olabilir — Birleşik Krallık'ta bu yaygındır ve
                hesabının hangi ülkede açıldığından bağımsızdır; önemli olan tarayıcının eriştiği ağdır.
                Sinyal, spot veriyle çalışmaya devam eder; sadece türev bağlamı eksik kalır.
              </div>
            )}
            {sel.derivative && sel.derivAnalysis && (
              <div style={{ ...S.signalBox, borderColor: "var(--border2)", marginTop: 14 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                  <div style={{ fontSize: 13, fontWeight: 800, color: "var(--text2)", letterSpacing: 0.5 }}>TÜREV PİYASA ANALİZİ</div>
                  <span style={{ ...S.badge,
                    color: sel.derivAnalysis.derivativeRisk === "yüksek" ? "#ff4d6d" : sel.derivAnalysis.derivativeRisk === "orta" ? "#f0a030" : "#00e08a",
                    borderColor: sel.derivAnalysis.derivativeRisk === "yüksek" ? "#ff4d6d" : sel.derivAnalysis.derivativeRisk === "orta" ? "#f0a030" : "#00e08a" }}>
                    Risk: {sel.derivAnalysis.derivativeRisk.toUpperCase()}
                  </span>
                </div>
                <div style={S.tpGrid}>
                  <div style={S.tpCell}><div style={S.tpKey}>Funding</div>
                    <div style={S.tpVal}>{sel.derivative.funding ? (sel.derivative.funding.rate * 100).toFixed(3) + "%" : "—"}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>OI değişimi</div>
                    <div style={{ ...S.tpVal, color: sel.derivative.oiHist ? (sel.derivative.oiHist.changePct >= 0 ? "#00e08a" : "#ff4d6d") : "var(--text0)" }}>
                      {sel.derivative.oiHist ? (sel.derivative.oiHist.changePct >= 0 ? "+" : "") + sel.derivative.oiHist.changePct.toFixed(1) + "%" : "—"}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>Long/Short</div>
                    <div style={S.tpVal}>{sel.derivative.lsr != null ? sel.derivative.lsr.toFixed(2) : "—"}</div></div>
                  <div style={S.tpCell}><div style={S.tpKey}>Bid baskısı</div>
                    <div style={S.tpVal}>{sel.derivative.ob ? sel.derivative.ob.bidPct.toFixed(0) + "%" : "—"}</div></div>
                </div>
                <div style={{ marginTop: 10 }}>
                  {sel.derivAnalysis.reasons.map((r, i) => (
                    <div key={i} style={{ fontSize: 11.5, color: "var(--text2)", padding: "3px 0" }}>· {r}</div>
                  ))}
                </div>
                <div style={{ ...S.signalNote, marginTop: 8 }}>
                  Türev verileri (Binance vadeli piyasa) yardımcı bağlamdır; güveni hafif
                  güçlendirir/zayıflatır ama tek başına AL/SAT üretmez. Yatırım tavsiyesi değildir.
                </div>
              </div>
            )}

            {/* ===== AI YORUMU (opsiyonel — istenince çalışır) ===== */}
            <AISummary base={selected} data={sel} />
          </div>
        )}

    </>
  );
}

// ── TradingView grafik penceresi ────────────────────────────
// Coine tıklanınca tam ekrana yakın, profesyonel grafik açar (TradingView embed).
const TV_PREFIX = { Binance: "BINANCE", MEXC: "MEXC", Gate: "GATEIO", Bybit: "BYBIT" };
const TV_IV = { "15m": "15", "1h": "60", "4h": "240", "1d": "D" };
function ChartModal({ base, ex, interval, onClose }) {
  const theme = typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
  const prefix = TV_PREFIX[ex] || "BINANCE";
  const url = `https://s.tradingview.com/widgetembed/?symbol=${prefix}%3A${base}USDT&interval=${TV_IV[interval] || "240"}` +
    `&theme=${theme}&style=1&locale=tr&hide_side_toolbar=0&allow_symbol_change=0&saveimage=0&withdateranges=1`;
  // ESC ile kapanma + arka plan kaydırmayı kilitle
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);
  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.72)",
      zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 10 }}>
      <div onClick={(e) => e.stopPropagation()} style={{ width: "min(1000px, 96vw)", background: "var(--bg1)",
        border: "1px solid var(--border2)", borderRadius: 14, overflow: "hidden", display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 14px",
          borderBottom: "1px solid var(--border1)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 15 }}>
            <CoinLogo base={base} size={22} /> {base}/USDT
            <span style={{ fontSize: 10, color: "var(--text4)", fontWeight: 500 }}>TradingView</span>
          </div>
          <button className="chip" onClick={onClose} style={{ ...S.filterChip, borderColor: "#ff4d6d", color: "#ff4d6d" }}>✕ Kapat</button>
        </div>
        <iframe title={`${base} grafik`} src={url} style={{ width: "100%", height: "min(62vh, 560px)", border: 0, display: "block" }} />
      </div>
    </div>
  );
}

// ── Tüm Coinler: piyasa değerine göre ilk 100 (CoinGecko) ──
// Satıra tıkla → grafik; + → izleme listesine ekle. 2 dk'da bir yenilenir.
async function fetchTopCoins() {
  // CoinGecko tek sayfada en çok 250 verir → ilk 300 için 2 sayfa çekilir
  const base = "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&sparkline=false&price_change_percentage=24h";
  const [r1, r2] = await Promise.all([
    fetch(`${base}&per_page=250&page=1`),
    fetch(`${base}&per_page=50&page=2`),
  ]);
  if (!r1.ok) throw new Error("coingecko");
  const p1 = await r1.json();
  const p2 = r2.ok ? await r2.json() : []; // 2. sayfa gelmezse ilk 250 ile devam
  return p1.concat(p2);
}
function AllCoins({ onOpenChart, onAddCoin, watch }) {
  const [list, setList] = useState(null);
  const [err, setErr] = useState(false);
  const [q, setQ] = useState("");
  const [addMsg, setAddMsg] = useState("");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try { const j = await fetchTopCoins(); if (alive) { setList(j); setErr(false); } }
      catch (e) { if (alive && !list) setErr(true); }
    };
    load();
    const id = setInterval(load, 2 * 60 * 1000);
    return () => { alive = false; clearInterval(id); };
    // eslint-disable-next-line
  }, []);

  const filtered = list ? list.filter((c) => {
    const t = q.trim().toLowerCase();
    if (!t) return true;
    return c.symbol.toLowerCase().includes(t) || c.name.toLowerCase().includes(t);
  }) : [];

  return (
    <div style={S.card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <div style={S.cardHead}>TÜM COİNLER — PİYASA DEĞERİNE GÖRE İLK 300</div>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ara (BTC, ether...)"
          style={{ ...S.input, width: 170, marginBottom: 0 }} />
      </div>
      {addMsg && <div style={{ ...S.muted, fontSize: 11, marginTop: 6 }}>{addMsg}</div>}

      {err && <div style={{ color: "#ff4d6d", marginTop: 10, fontSize: 12.5 }}>Liste alınamadı (CoinGecko yanıt vermedi). Birazdan tekrar dener.</div>}
      {!list && !err && <div style={{ ...S.muted, marginTop: 10 }}>Yükleniyor…</div>}

      {list && (
        <>
          {/* Sütun başlıkları */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 4px 8px",
            fontSize: 10.5, color: "var(--text4)", letterSpacing: 0.5 }}>
            <div style={{ flex: "0 0 26px", textAlign: "left" }}>#</div>
            <div style={{ flex: "1 1 auto", textAlign: "left" }}>COİN</div>
            <div style={{ flex: "0 0 96px", textAlign: "right" }}>FİYAT</div>
            <div style={{ flex: "0 0 64px", textAlign: "right" }}>24S</div>
            <div className="ac-mcap" style={{ flex: "0 0 92px", textAlign: "right" }}>PİYASA DEĞ.</div>
            <div style={{ flex: "0 0 30px" }}></div>
          </div>
          {filtered.slice(0, 300).map((c) => {
            const sym = c.symbol.toUpperCase();
            const inWatch = watch && watch.includes(sym);
            const chg = c.price_change_percentage_24h;
            return (
              <div key={c.id} className="row" onClick={() => onOpenChart(sym)}
                style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 4px",
                  borderBottom: "1px solid var(--border0)", cursor: "pointer" }}>
                <div style={{ flex: "0 0 26px", fontSize: 11, color: "var(--text4)", textAlign: "left" }}>{c.market_cap_rank}</div>
                <div style={{ flex: "1 1 auto", minWidth: 0, display: "flex", alignItems: "center", gap: 8, overflow: "hidden" }}>
                  <img src={c.image} alt="" width={26} height={26} style={{ borderRadius: "50%", flexShrink: 0 }} />
                  <div style={{ minWidth: 0, textAlign: "left" }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, whiteSpace: "nowrap" }}>{sym}</div>
                    <div style={{ fontSize: 10.5, color: "var(--text4)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{c.name}</div>
                  </div>
                </div>
                <div style={{ flex: "0 0 96px", textAlign: "right", fontSize: 13, fontWeight: 700, whiteSpace: "nowrap" }}>
                  {fmtPrice(c.current_price)}
                </div>
                <div style={{ flex: "0 0 64px", textAlign: "right", fontSize: 12, fontWeight: 700,
                  color: chg == null ? "var(--text4)" : chg >= 0 ? "#00e08a" : "#ff4d6d", whiteSpace: "nowrap" }}>
                  {chg == null ? "—" : `${chg >= 0 ? "+" : ""}${chg.toFixed(1)}%`}
                </div>
                <div className="ac-mcap" style={{ flex: "0 0 92px", textAlign: "right", fontSize: 11.5, color: "var(--text2)", whiteSpace: "nowrap" }}>
                  {fmtBig(c.market_cap)}
                </div>
                <div style={{ flex: "0 0 30px", textAlign: "right" }}>
                  <button className="chip" title={inWatch ? "Zaten izlemede" : "İzlemeye ekle"}
                    onClick={async (e) => {
                      e.stopPropagation();
                      if (inWatch) { setAddMsg(`${sym} zaten izleme listende`); return; }
                      setAddMsg(`${sym} ekleniyor…`);
                      const r = await onAddCoin(sym);
                      setAddMsg(r.ok ? `${r.msg} — İzleme sekmesinde hazır` : r.msg);
                    }}
                    style={{ background: "none", border: "1px solid " + (inWatch ? "var(--border1)" : "var(--border2)"),
                      color: inWatch ? "var(--text4)" : "#00e08a", borderRadius: 6, width: 24, height: 24,
                      fontSize: 13, lineHeight: 1, cursor: inWatch ? "default" : "pointer" }}>
                    {inWatch ? "✓" : "+"}
                  </button>
                </div>
              </div>
            );
          })}
          <div style={{ ...S.muted, marginTop: 10, fontSize: 10.5 }}>
            Kaynak: CoinGecko · satıra tıkla → grafik · + → izleme listesine ekle. Sıralama piyasa
            değerine göredir; üst sıralarda olmak güvenli, alt sıralarda olmak riskli demek DEĞİLDİR —
            her coini kendi verisiyle değerlendir.
          </div>
        </>
      )}
    </div>
  );
}

// ── Fiyat Alarmları: eşik geçilince Telegram + bip. Kontrol, uygulama AÇIKKEN
// yapılır (~30 sn'de bir); 7/24 bildirim için sunucu kurulumu rehberine bak.
function useAlarmForm(watch) {
  const [selectedCoin, setCoin] = useState(watch[0] || "");
  const coin = watch.includes(selectedCoin) ? selectedCoin : watch[0] || "";
  const [saving, setSaving] = useState(false);
  const [dir, setDir] = useState("below");
  const [level, setLevel] = useState("");
  const retry = useRef(null);
  useLayoutEffect(() => { retry.current = null; }, [coin, dir, level]);
  return { coin, setCoin, saving, setSaving, dir, setDir, level, setLevel, retry };
}

function AlarmPanel({ alarms, setAlarms, watch, form }) {
  const { coin, setCoin, saving, setSaving, dir, setDir, level, setLevel, retry } = form;
  const add = async () => {
    const lv = parseFloat(level);
    if (!coin || !lv || lv <= 0) return;
    const alarm = pendingAlarm(retry.current, { coin, dir, level: lv }, String(Date.now()));
    retry.current = alarm;
    setSaving(true);
    try {
      const clear = () => { if (retry.current === alarm) retry.current = null; };
      if (await setAlarms(items => addAlarm(items, alarm), clear) && retry.current === alarm) {
        clear();
        setLevel("");
      }
    } finally { setSaving(false); }
  };
  return (
    <div style={S.card}>
      <div style={S.cardHead}>⏰ FİYAT ALARMLARI</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 6 }}>
        <select value={coin} onChange={(e) => setCoin(e.target.value)} style={{ ...S.input, width: 110, marginBottom: 0 }}>
          {watch.map((w) => <option key={w} value={w}>{w}</option>)}
        </select>
        <select value={dir} onChange={(e) => setDir(e.target.value)} style={{ ...S.input, width: 150, marginBottom: 0 }}>
          <option value="below">altına inerse</option>
          <option value="above">üzerine çıkarsa</option>
        </select>
        <input value={level} onChange={(e) => setLevel(e.target.value)} placeholder="Fiyat ($)"
          inputMode="decimal" style={{ ...S.input, width: 110, marginBottom: 0 }} />
        <button className="chip" disabled={saving || !coin} onClick={add} style={S.addBtn}>+ Alarm kur</button>
      </div>
      {alarms.length > 0 && (
        <div style={{ marginTop: 10 }}>
          {alarms.map((a) => (
            <div key={a.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
              padding: "7px 0", borderBottom: "1px solid var(--border0)", fontSize: 12.5 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 700 }}>
                <CoinLogo base={a.coin} size={18} /> {a.coin}</span>
              <span style={{ color: "var(--text2)" }}>{fmtPrice(a.level)} {a.dir === "above" ? "üzerine ↑" : "altına ↓"}</span>
              <span style={{ color: a.fired ? "#00e08a" : "var(--text3)", fontWeight: 700 }}>
                {a.fired ? "✓ tetiklendi" : "bekliyor"}</span>
              <span style={{ display: "inline-flex", gap: 6 }}>
                {a.fired && (
                  <button className="chip" title="Yeniden kur"
                    onClick={() => setAlarms((arr) => arr.map((x) => a.id != null && x?.id === a.id ? { ...x, fired: false } : x))}
                    style={{ ...S.filterChip, borderColor: "#5b8def", color: "#5b8def", padding: "2px 8px" }}>↻</button>
                )}
                <button className="chip" title="Sil"
                  onClick={() => setAlarms(arr => removeAlarm(arr, a.id))}
                  style={{ ...S.filterChip, borderColor: "#ff4d6d", color: "#ff4d6d", padding: "2px 8px" }}>✕</button>
              </span>
            </div>
          ))}
        </div>
      )}
      <div style={{ ...S.muted, marginTop: 8, fontSize: 10.5 }}>
        Alarm izleme listendeki coinlere kurulur; kontrol uygulama açıkken yapılır (~30 sn'de bir),
        tetiklenince Telegram'a bildirir. Tetiklenen alarm bir kez çalar; ↻ ile yeniden kurulur.
      </div>
    </div>
  );
}

// ── Onboarding: 3 adımda "bu araç nasıl kullanılır" ──
const ONBOARD_STEPS = [
  { baslik: "Bu bir sinyal makinesi değil, karar destek aracı",
    metin: "Hiçbir araç geleceği bilemez — bilen varmış gibi yapanlar seni kandırır. Bu uygulama sana veriyi dürüstçe gösterir: AL ve SAT sinyalleri koşullar netleştiğinde gelir; BEKLE de bir sinyaldir ve çoğu zaman en doğrusudur. Karar her zaman senindir.",
    ipucu: "Piyasa → Genel'de bir coine tıkla; tepedeki tek satırlık özet sana durumu söyler." },
  { baslik: "Stop'suz işlem yok, %1 kuralı esastır",
    metin: "Her sinyalin yanında giriş, stop ve hedef seviyeleri; altında da pozisyon hesabı var: sermayeni bir kez gir, hangi sinyalde kaç coin alman gerektiğini söyler — tek işlemde sermayenin %1'inden fazlasını riske atmadan. Kazandıran sinyal değil, risk yönetimidir.",
    ipucu: "Kaldıraç düşünüyorsan önce Araçlar → Kaldıraç simülatörüne bak. Acımasızca dürüsttür." },
  { baslik: "Önce ölç, sonra güven",
    metin: "Her sinyal otomatik olarak günlüğe kaydedilir ve 72 saat içinde sonucu (hedef mi stop mu) yazılır. Araçlar → Performans'ta sistemin GERÇEK karnesini görürsün; Backtest'te kuralları geçmişte deneyebilirsin. 30-50 çözülmüş kayıt birikmeden hiçbir orana güvenme — buna sistemin kendi karnesi de dahil.",
    ipucu: "İlk 1-2 ay gerçek para koymadan sadece izle. Acele eden piyasaya değil, piyasa acele edene kazandırır." },
];
function OnboardingModal({ onClose }) {
  const [step, setStep] = useState(0);
  const st = ONBOARD_STEPS[step];
  const son = step === ONBOARD_STEPS.length - 1;
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.78)", zIndex: 1200,
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div style={{ width: "min(480px, 94vw)", background: "var(--bg1)", border: "1px solid var(--border2)",
        borderRadius: 16, padding: "22px 20px", textAlign: "left" }}>
        <img src={APP_LOGO} alt="" style={{ width: 44, height: 44, borderRadius: 10, marginBottom: 10 }} />
        <div style={{ fontSize: 11, color: "var(--text4)", letterSpacing: 1 }}>ADIM {step + 1} / {ONBOARD_STEPS.length}</div>
        <div style={{ fontSize: 17, fontWeight: 800, margin: "6px 0 10px", color: "var(--text0)" }}>{st.baslik}</div>
        <div style={{ fontSize: 13, color: "var(--text2)", lineHeight: 1.65 }}>{st.metin}</div>
        <div style={{ marginTop: 12, padding: "8px 11px", borderRadius: 9, fontSize: 12,
          background: "rgba(91,141,239,0.08)", border: "1px solid rgba(91,141,239,0.35)", color: "#5b8def" }}>
          💡 {st.ipucu}
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 16 }}>
          <button className="chip" onClick={onClose}
            style={{ background: "none", border: "none", color: "var(--text4)", fontSize: 12, cursor: "pointer" }}>Atla</button>
          <div style={{ display: "flex", gap: 8 }}>
            {step > 0 && (
              <button className="chip" onClick={() => setStep(step - 1)}
                style={{ ...S.filterChip, borderColor: "var(--border3)", color: "var(--text2)" }}>← Geri</button>
            )}
            <button className="chip" onClick={() => son ? onClose() : setStep(step + 1)}
              style={{ ...S.addBtn, padding: "8px 18px" }}>{son ? "Başla →" : "Devam →"}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

// Trend Coinler — bağımsız kart (sayfanın altında durur). Coin eklerken sekme
// DEĞİŞTİRMEZ: kullanıcı olduğu yerde kalır, mesajla bilgilendirilir.
function TrendCoins({ onAddCoin, watch }) {
  const [trend, setTrend] = useState(null);
  const [addMsg, setAddMsg] = useState("");

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try { const t = await fetchTrending(); if (alive) setTrend(t); } catch (e) {}
    };
    load();
    const id = setInterval(load, 5 * 60 * 1000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  return (
    <div style={S.card}>
      <div style={S.cardHead}>🔥 TREND COİNLER <span style={{ color: "var(--text4)", fontWeight: 400, letterSpacing: 0 }}>(izlemeye eklemek için dokun)</span></div>
      {trend ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 4 }}>
          {trend.map((t) => {
            const already = watch && watch.includes(t);
            return (
              <button key={t} className="chip"
                onClick={async () => {
                  if (already) { setAddMsg(`${t} zaten listende`); return; }
                  setAddMsg(`${t} ekleniyor…`);
                  const r = await onAddCoin(t);
                  setAddMsg(r.ok ? `${r.msg} — İzleme sekmesinde hazır` : r.msg);
                }}
                style={{ ...S.trendChip, cursor: "pointer", opacity: already ? 0.5 : 1,
                  display: "inline-flex", alignItems: "center", gap: 5 }}>
                <CoinLogo base={t} size={15} /> {already ? "✓" : "+"} {t}
              </button>
            );
          })}
        </div>
      ) : <div style={S.moLoad}>…</div>}
      {addMsg && <div style={{ ...S.muted, marginTop: 8, fontSize: 11 }}>{addMsg}</div>}
      <div style={{ ...S.muted, marginTop: 8, fontSize: 10.5 }}>
        DİKKAT: Trend olmak "iyi yatırım" demek DEĞİLDİR — çoğu trend coin pump-dump döngüsündedir.
        Eklemeden önce Araçlar → Risk Tarayıcı'dan geçir.
      </div>
    </div>
  );
}

// ── Coin Risk Tarayıcısı ───────────────────────────────────
// ── HABER sistemi ──────────────────────────────────────────
// ÖNEMLİ: CryptoPanic, CoinDesk/CoinTelegraph RSS ve Binance duyuruları tarayıcıdan
// DOĞRUDAN çekilemez (CORS engeli + bazıları API key ister). Bu yüzden frontend tek
// başına haber verisi ALAMAZ. Sahte/mock haber ÜRETİLMEZ — veri yoksa boş durum gösterilir.
// TODO (gelecek): Bir backend/proxy (ör. Cloudflare Worker / küçük sunucu) kurulup şu
// kaynaklar oradan toplanmalı, sırayla: 1) CryptoPanic API 2) Binance Announcements
// 3) CoinDesk RSS 4) CoinTelegraph RSS. Proxy URL'i NEWS_PROXY'ye yazılınca otomatik çalışır.
const NEWS_PROXY = "https://kripto-haber.gerekligereksiz.workers.dev/"; // Cloudflare Worker haber proxy

// ── AI Yorum (Claude üzerinden, Cloudflare Worker proxy) ──
// 7/24 sunucu karnesi (Cloudflare Worker) — kurulum: SUNUCU-KURULUM.md
// Worker'ını kurunca URL'sini buraya yaz, Performans sekmesinde "Sistem Karnesi" belirir.
const SYSTEM_JOURNAL_URL = ""; // örn: "https://kripto-karne.SENIN-ADIN.workers.dev/"

const AI_PROXY = "https://kripto-ai.gerekligereksiz.workers.dev/";
const AI_PASS_KEY = "kripto_ai_pass"; // gizli parola cihazda saklanır, koda gömülmez

async function fetchAISummary(contextText) {
  const pass = localStorage.getItem(AI_PASS_KEY) || "";
  if (!pass) return { error: "AI parolası girilmemiş (Ayarlar'dan gir)." };
  try {
    const r = await fetch(AI_PROXY, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-App-Password": pass },
      body: JSON.stringify({ context: contextText }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: j.error || "AI servisi yanıt vermedi." };
    return { summary: j.summary || "" };
  } catch (e) {
    return { error: "AI bağlantı hatası." };
  }
}

// Seçili coinin verisini AI'ya gönderilecek metne dönüştür
function buildAIContext(base, d) {
  if (!d || !d.sig) return "";
  const s = d.sig;
  let t = `Coin: ${base}/USDT\nFiyat: ${fmtPrice(d.price)} (24s: ${d.change >= 0 ? "+" : ""}${d.change.toFixed(2)}%)\n`;
  t += `Teknik sinyal: ${s.verdict}, güven %${Math.round(s.strength * 100)} (${s.confidence})\n`;
  t += `Zaman uyumu: ${d.mtf ? d.mtf.align + " (" + d.mtf.agree + "/" + d.mtf.total + ")" : "—"}\n`;
  t += `Göstergeler: ${s.reasons.join("; ")}\n`;
  if (d.derivative && d.derivAnalysis) {
    const dv = d.derivative, da = d.derivAnalysis;
    t += `Türev: funding ${dv.funding ? (dv.funding.rate * 100).toFixed(3) + "%" : "—"}, `;
    t += `OI değişimi ${dv.oiHist ? dv.oiHist.changePct.toFixed(1) + "%" : "—"}, `;
    t += `long/short ${dv.lsr != null ? dv.lsr.toFixed(2) : "—"}, `;
    t += `türev risk: ${da.derivativeRisk}\n`;
  }
  if (d.newsRisk) t += `Haber riski: ${d.newsRisk.level} (${d.newsRisk.reason})\n`;
  return t;
}

const NEWS_NEG = ["hack","exploit","security breach","breach","lawsuit","sec ","investigation","bankruptcy","liquidation","delisting","delist","attack","stolen","scam","rug","halt","ban","fraud"];
const NEWS_POS = ["etf approval","etf","approval","listing","partnership","integration","mainnet","upgrade","burn","adoption","institutional","staking","launch"];
const NEWS_CAT = [
  { k: ["hack","exploit","breach","stolen","attack"], c: "Hack" },
  { k: ["etf"], c: "ETF" },
  { k: ["partnership","integration"], c: "Partnership" },
  { k: ["listing","listed"], c: "Listing" },
  { k: ["delist","delisting"], c: "Delisting" },
  { k: ["sec","regulation","lawsuit","investigation","ban"], c: "Regulation" },
  { k: ["upgrade","mainnet","hard fork","update"], c: "Upgrade" },
];

function categorizeNews(title) {
  const t = (title || "").toLowerCase();
  for (const { k, c } of NEWS_CAT) if (k.some((w) => t.includes(w))) return c;
  return "Genel";
}

// Keyword tabanlı haber risk analizi (AI gerektirmez)
function analyzeNewsRisk(items, coin) {
  if (!items || items.length === 0) return null;
  let neg = 0, pos = 0;
  const affected = new Set();
  items.forEach((it) => {
    const t = (it.title || "").toLowerCase();
    if (NEWS_NEG.some((w) => t.includes(w))) neg++;
    if (NEWS_POS.some((w) => t.includes(w))) pos++;
    if (coin && t.includes(coin.toLowerCase())) affected.add(coin.toUpperCase());
  });
  const total = items.length;
  // skor: 50 nötr; negatif haber düşürür, pozitif yükseltir
  let score = 50 + (pos * 12) - (neg * 18);
  score = Math.max(0, Math.min(100, score));
  let sentiment = "neutral";
  if (score >= 62) sentiment = "positive";
  else if (score <= 38) sentiment = "negative";
  let level = "düşük";
  if (neg >= 2 || score <= 30) level = "yüksek";
  else if (neg === 1 || score <= 45) level = "orta";
  let reason;
  if (neg >= 2) reason = "Birden çok olumsuz/riskli haber başlığı tespit edildi";
  else if (neg === 1) reason = "Bir olumsuz haber başlığı var";
  else if (pos >= 2) reason = "Ağırlıklı olumlu haber akışı";
  else reason = "Belirgin bir risk işareti yok";
  return { level, score, sentiment, affectedCoins: [...affected], reason };
}

// Haber çekme — proxy yoksa boş döner (sahte üretmez, fail-safe)
async function fetchNews(coin) {
  if (!NEWS_PROXY) return { items: [], unavailable: true };
  try {
    const url = `${NEWS_PROXY}?coin=${encodeURIComponent(coin || "")}`;
    const r = await fetch(url);
    if (!r.ok) return { items: [], unavailable: true };
    const j = await r.json();
    const items = Array.isArray(j.items) ? j.items : [];
    return { items, unavailable: false };
  } catch (e) {
    return { items: [], unavailable: true };
  }
}

async function fetchCoinRisk(sym) {
  // önce sembolden coingecko id bul
  const lr = await fetch("https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&symbols=" + sym.toLowerCase());
  if (!lr.ok) throw new Error("x");
  const arr = await lr.json();
  if (!Array.isArray(arr) || arr.length === 0) throw new Error("yok");
  // aynı sembolde birden çok olabilir; en yüksek piyasa değerlisini al
  arr.sort((a, b) => (b.market_cap || 0) - (a.market_cap || 0));
  return arr[0];
}

function analyzeRisk(d) {
  const flags = [];
  const mcap = d.market_cap || 0;
  const vol = d.total_volume || 0;
  const fdv = d.fully_diluted_valuation || 0;
  const rank = d.market_cap_rank || 9999;
  const athChange = d.ath_change_percentage || 0;
  const volToMcap = mcap ? vol / mcap : 0;
  const fdvToMcap = mcap ? fdv / mcap : 0;

  // Piyasa değeri büyüklüğü
  if (mcap < 10e6) flags.push({ t: "yüksek", m: "Çok küçük piyasa değeri (<$10M) — manipülasyona çok açık" });
  else if (mcap < 100e6) flags.push({ t: "orta", m: "Küçük piyasa değeri (<$100M) — yüksek oynaklık beklenir" });
  else if (mcap < 1e9) flags.push({ t: "düşük", m: "Orta piyasa değeri ($100M–$1B) — büyüme potansiyeli + risk dengeli" });
  else flags.push({ t: "iyi", m: "Büyük piyasa değeri (>$1B) — görece daha oturmuş" });

  // Hacim/piyasa değeri oranı (likidite sağlığı)
  if (volToMcap < 0.01) flags.push({ t: "yüksek", m: "Çok düşük işlem hacmi — likidite zayıf, alım-satım zor olabilir" });
  else if (volToMcap > 1) flags.push({ t: "orta", m: "Hacim piyasa değerinden büyük — anormal hareket/pump olabilir" });
  else flags.push({ t: "iyi", m: "Hacim/piyasa değeri oranı sağlıklı görünüyor" });

  // FDV baskısı (gelecekteki arz)
  if (fdvToMcap > 3) flags.push({ t: "yüksek", m: `Yüksek FDV baskısı (${fdvToMcap.toFixed(1)}x) — gelecekte çok coin piyasaya çıkacak, fiyatı baskılayabilir` });
  else if (fdvToMcap > 1.5) flags.push({ t: "orta", m: `Orta FDV baskısı (${fdvToMcap.toFixed(1)}x) — bir miktar arz açılışı bekleniyor` });
  else if (fdv > 0) flags.push({ t: "iyi", m: "FDV baskısı düşük — arzın çoğu zaten dolaşımda" });

  // ATH'den düşüş
  if (athChange < -90) flags.push({ t: "orta", m: `Zirvesinden %${Math.abs(athChange).toFixed(0)} düşmüş — ya büyük fırsat ya da ölmekte olan proje` });
  else if (athChange > -20) flags.push({ t: "orta", m: `Zirvesine yakın (%${Math.abs(athChange).toFixed(0)} altında) — tepeden almaya dikkat` });

  // Sıralama
  if (rank > 500) flags.push({ t: "orta", m: `Piyasa değeri sıralaması düşük (#${rank}) — az bilinen, daha riskli` });

  return flags;
}

const RISK_COLOR = { "yüksek": "#ff4d6d", "orta": "#f0a030", "düşük": "#f0c040", "iyi": "#00e08a" };
const RISK_ICON = { "yüksek": "⚠", "orta": "•", "düşük": "•", "iyi": "✓" };

function NewsTab({ watch }) {
  const [items, setItems] = useState([]);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState({});
  const [coinFilter, setCoinFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [impactFilter, setImpactFilter] = useState("all");
  const [timeFilter, setTimeFilter] = useState("7g");
  const [q, setQ] = useState("");

  const load = async () => {
    setLoading(true);
    const res = await fetchNews(coinFilter);
    setItems(res.items || []);
    setUnavailable(!!res.unavailable);
    setLoading(false);
  };
  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  // filtreler
  const now = Date.now();
  const filtered = items.filter((it) => {
    if (q && !(it.title || "").toLowerCase().includes(q.toLowerCase())) return false;
    if (sourceFilter !== "all" && it.source !== sourceFilter) return false;
    if (impactFilter !== "all" && it.impact !== impactFilter) return false;
    if (timeFilter !== "all" && it.publishedAt) {
      const age = now - new Date(it.publishedAt).getTime();
      const limit = timeFilter === "24s" ? 86400e3 : 7 * 86400e3;
      if (age > limit) return false;
    }
    return true;
  }).sort((a, b) => new Date(b.publishedAt || 0) - new Date(a.publishedAt || 0));

  const sources = ["all", ...Array.from(new Set(items.map((i) => i.source).filter(Boolean)))];

  return (
    <div style={S.card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={S.cardHead}>HABERLER</div>
        <button className="chip" onClick={load} disabled={loading}
          style={{ ...S.chipSm, borderColor: "#5b8def", color: "#5b8def" }}>{loading ? "…" : "⟳ Yenile"}</button>
      </div>

      {/* Filtreler */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ara…"
          style={{ ...S.input, marginBottom: 0, flex: "1 1 140px" }} />
        <input value={coinFilter} onChange={(e) => setCoinFilter(e.target.value)} placeholder="Coin (örn. BTC)"
          style={{ ...S.input, marginBottom: 0, flex: "1 1 110px" }} />
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 }}>
        {[["all","Tümü"],["24s","24 saat"],["7g","7 gün"]].map(([v,l]) => (
          <button key={v} className="chip" onClick={() => setTimeFilter(v)}
            style={{ ...S.filterChip, borderColor: timeFilter === v ? "#5b8def" : "var(--border2)", color: timeFilter === v ? "#5b8def" : "var(--text2)" }}>{l}</button>
        ))}
        {[["all","Tüm etki"],["yüksek","Yüksek"],["orta","Orta"],["düşük","Düşük"]].map(([v,l]) => (
          <button key={v} className="chip" onClick={() => setImpactFilter(v)}
            style={{ ...S.filterChip, borderColor: impactFilter === v ? "#f0a030" : "var(--border2)", color: impactFilter === v ? "#f0a030" : "var(--text2)" }}>{l}</button>
        ))}
      </div>

      {/* İçerik */}
      {unavailable && (
        <div style={{ ...S.muted, textAlign: "center", padding: "24px 12px" }}>
          Haber verisi şu anda alınamıyor.
          <div style={{ fontSize: 10.5, marginTop: 8, color: "var(--text4)" }}>
            (Haber kaynakları tarayıcıdan doğrudan erişime kapalıdır; bu özellik bir proxy/backend
            bağlandığında otomatik çalışacaktır. Sahte haber gösterilmez.)
          </div>
        </div>
      )}
      {!unavailable && filtered.length === 0 && !loading && (
        <div style={{ ...S.muted, textAlign: "center", padding: "20px" }}>Bu filtreye uyan haber yok.</div>
      )}

      {!unavailable && filtered.map((it, i) => {
        const impColor = it.impact === "yüksek" ? "#ff4d6d" : it.impact === "orta" ? "#f0a030" : "#00e08a";
        return (
          <div key={i} style={S.newsCard}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
              <div style={{ fontWeight: 700, fontSize: 13.5, color: "var(--text0)" }}>{it.title}</div>
              {it.impact && <span style={{ ...S.badge, color: impColor, borderColor: impColor, flexShrink: 0, height: "fit-content" }}>{it.impact}</span>}
            </div>
            <div style={{ fontSize: 11, color: "var(--text3)", marginTop: 4, display: "flex", gap: 8, flexWrap: "wrap" }}>
              {it.source && <span>{it.source}</span>}
              {it.category && <span style={{ color: "#5b8def" }}>· {it.category}</span>}
              {it.publishedAt && <span>· {new Date(it.publishedAt).toLocaleString("tr-TR")}</span>}
            </div>
            <button className="chip" onClick={() => setOpen((o) => ({ ...o, [i]: !o[i] }))}
              style={{ ...S.chipSm, marginTop: 8, borderColor: "var(--border2)", color: "var(--text2)", fontSize: 11 }}>
              {open[i] ? "Detayı Kapat" : "Detayı Aç"}
            </button>
            {open[i] && (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontSize: 12.5, color: "var(--text1)", lineHeight: 1.6 }}>{it.summary || "Özet bulunmuyor."}</div>
                {it.url && <a href={it.url} target="_blank" rel="noopener noreferrer"
                  style={{ fontSize: 11.5, color: "#5b8def", marginTop: 6, display: "inline-block" }}>Orijinal kaynağa git →</a>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TelegramSetup() {
  const [token, setToken] = useState(() => localStorage.getItem(TG_TOKEN_KEY) || "");
  const [chat, setChat] = useState(() => localStorage.getItem(TG_CHAT_KEY) || "");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const save = () => {
    if (token.trim()) localStorage.setItem(TG_TOKEN_KEY, token.trim());
    else localStorage.removeItem(TG_TOKEN_KEY);
    if (chat.trim()) localStorage.setItem(TG_CHAT_KEY, chat.trim());
    else localStorage.removeItem(TG_CHAT_KEY);
    setMsg("Kaydedildi (bu cihazda).");
  };

  const test = async () => {
    save();
    setBusy(true); setMsg("Test mesajı gönderiliyor…");
    const ok = await sendTelegram("✅ Profesyonel Risk Asistanı bağlandı. Bildirimler buraya gelecek.");
    setMsg(ok ? "Başarılı! Telegram'ı kontrol et." : "Gönderilemedi — token veya chat ID hatalı olabilir.");
    setBusy(false);
  };

  const connected = !!localStorage.getItem(TG_TOKEN_KEY) && !!localStorage.getItem(TG_CHAT_KEY);

  return (
    <div style={S.card}>
      <div style={S.cardHead}>
        TELEGRAM BİLDİRİMLERİ {connected && <span style={{ color: "#00e08a" }}>● bağlı</span>}
      </div>
      <div style={{ ...S.muted, marginBottom: 12 }}>
        Bir coinin sinyali AL/SAT'a dönünce Telegram'dan haber alırsın. @BotFather'dan bot oluştur,
        token ve chat ID'ni aşağıya gir. Bu bilgiler sadece bu cihazda saklanır, paylaşılmaz.
      </div>
      <div style={{ marginBottom: 10 }}>
        <div style={RS.label}>Bot Token</div>
        <input value={token} onChange={(e) => setToken(e.target.value)} placeholder="123456:AAF..." style={RS.input} />
      </div>
      <div style={{ marginBottom: 12 }}>
        <div style={RS.label}>Chat ID</div>
        <input value={chat} onChange={(e) => setChat(e.target.value)} placeholder="123456789" inputMode="numeric" style={RS.input} />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button className="chip" onClick={save} style={{ ...S.chipSm, borderColor: "#5b8def", color: "#5b8def" }}>Kaydet</button>
        <button className="chip" onClick={test} disabled={busy} style={{ ...S.addBtn, opacity: busy ? 0.6 : 1 }}>
          {busy ? "…" : "Test mesajı gönder"}
        </button>
      </div>
      {msg && <div style={{ ...S.muted, marginTop: 10 }}>{msg}</div>}
    </div>
  );
}

function AISetup() {
  const [pass, setPass] = useState(() => localStorage.getItem(AI_PASS_KEY) || "");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const save = () => {
    if (pass.trim()) localStorage.setItem(AI_PASS_KEY, pass.trim());
    else localStorage.removeItem(AI_PASS_KEY);
    setMsg("Kaydedildi (bu cihazda).");
  };
  const test = async () => {
    save(); setBusy(true); setMsg("Test ediliyor…");
    const res = await fetchAISummary("Coin: TEST/USDT\nTeknik sinyal: BEKLE, güven %40\nBu bir bağlantı testidir.");
    setMsg(res.error ? `Hata: ${res.error}` : "Başarılı! AI bağlantısı çalışıyor.");
    setBusy(false);
  };
  const connected = !!localStorage.getItem(AI_PASS_KEY);

  return (
    <div style={S.card}>
      <div style={S.cardHead}>AI YORUM AYARI {connected && <span style={{ color: "#00e08a" }}>● bağlı</span>}</div>
      <div style={{ ...S.muted, marginBottom: 12 }}>
        Her coinin sinyal kutusunda "AI Yorumu" ile veriyi Türkçe özetletebilirsin. AI tahmin yapmaz,
        sadece mevcut veriyi yorumlar. Aşağıya, sunucunda (Cloudflare) belirlediğin gizli parolayı gir.
        Parola sadece bu cihazda saklanır.
      </div>
      <div style={{ marginBottom: 12 }}>
        <div style={RS.label}>AI Gizli Parola</div>
        <input value={pass} onChange={(e) => setPass(e.target.value)} type="password"
          placeholder="Cloudflare'de belirlediğin parola" style={RS.input} />
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button className="chip" onClick={save} style={{ ...S.chipSm, borderColor: "#5b8def", color: "#5b8def" }}>Kaydet</button>
        <button className="chip" onClick={test} disabled={busy} style={{ ...S.addBtn, opacity: busy ? 0.6 : 1 }}>
          {busy ? "…" : "Test et"}
        </button>
      </div>
      {msg && <div style={{ ...S.muted, marginTop: 10 }}>{msg}</div>}
    </div>
  );
}

// ── PORTFÖY ────────────────────────────────────────────────
async function fetchSpotPrice(base) {
  try {
    const { ohlc } = await resolveExchange(base, "1d");
    return ohlc[ohlc.length - 1].close;
  } catch (e) { return null; }
}

// Bir coinin günlük kapanış geçmişini { gün(YYYY-MM-DD): fiyat } olarak döndürür (fail-safe)
async function fetchDailyHistory(base, days = 365) {
  try {
    const url = `https://api.binance.com/api/v3/klines?symbol=${base}USDT&interval=1d&limit=${Math.min(days, 1000)}`;
    const r = await fetch(url);
    if (!r.ok) return null;
    const j = await r.json();
    if (!Array.isArray(j)) return null;
    const map = {};
    j.forEach((k) => {
      const d = new Date(k[0]).toISOString().slice(0, 10);
      map[d] = +k[4]; // kapanış
    });
    return map;
  } catch (e) { return null; }
}

function fmtCur(amount, cur, rates) {
  if (amount == null) return "—";
  const rate = cur === "USD" ? 1 : (rates && rates[cur]);
  if (!rate) return cur === "USD" ? `$${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "—";
  const v = amount * rate;
  return `${CUR_SYM[cur]}${v.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function Portfolio({ tx: rows, setTx, writable, rates, cur, setCur, retry, session, busy, setBusy, fMsg, setFMsg }) {
  const tx = useMemo(() => rows.filter(usableTrade), [rows]);
  const dated = useMemo(() => tx.filter(datedTrade), [tx]);
  const [prices, setPrices] = useState({});
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState(null); // portföy geçmiş değer serisi
  const [sortKey, setSortKey] = useState("value"); // value | pnl | price
  const [sortDir, setSortDir] = useState(-1);      // -1 azalan, 1 artan
  const clickSort = (k) => {
    if (sortKey === k) setSortDir((d) => -d);       // aynı sütuna tıkla → yön değişir
    else { setSortKey(k); setSortDir(-1); }         // yeni sütun → azalanla başla
  };
  // yeni işlem formu
  const [fCoin, setFCoin] = useState("");
  const [fType, setFType] = useState("buy");
  const [fAmount, setFAmount] = useState("");
  const [fPrice, setFPrice] = useState("");
  const [fFee, setFFee] = useState("");
  const [fDate, setFDate] = useState(() => new Date().toISOString().slice(0, 10)); // varsayılan bugün

  // portföydeki coinlerin fiyatlarını çek
  const loadPrices = async () => {
    const coins = Array.from(new Set(tx.map((t) => t.coin)));
    if (coins.length === 0) return;
    setLoading(true);
    const out = {};
    await Promise.all(coins.map(async (c) => { out[c] = await fetchSpotPrice(c); }));
    setPrices(out);
    setLoading(false);
  };
  useEffect(() => { loadPrices(); /* eslint-disable-next-line */ }, [tx.length]);

  // Portföy geçmiş değer grafiği: işlemler + coinlerin geçmiş fiyatları
  useEffect(() => {
    let alive = true;
    (async () => {
      if (dated.length === 0) { setHistory(null); return; }
      const coins = Array.from(new Set(dated.map((t) => t.coin)));
      // en eski işlem tarihinden bugüne kaç gün
      const firstTs = Math.min(...dated.map((t) => t.ts));
      const daysSpan = Math.min(365, Math.ceil((Date.now() - firstTs) / 86400e3) + 2);
      if (daysSpan < 2) { setHistory(null); return; } // tek gün: grafik anlamsız
      // her coin için geçmiş fiyat haritası
      const hist = {};
      await Promise.all(coins.map(async (c) => { hist[c] = await fetchDailyHistory(c, daysSpan); }));
      if (!alive) return;
      // gün gün portföy değeri
      const series = [];
      const today = new Date();
      for (let i = daysSpan - 1; i >= 0; i--) {
        const d = new Date(today.getTime() - i * 86400e3);
        const dayStr = d.toISOString().slice(0, 10);
        const dayTs = d.getTime();
        // o güne kadarki net miktarlar
        let val = 0, hasPrice = false;
        coins.forEach((c) => {
          let qty = 0;
          dated.forEach((t) => {
            if (t.coin === c && t.ts <= dayTs) qty += t.type === "buy" ? t.amount : -t.amount;
          });
          if (qty > 1e-9 && hist[c]) {
            // o güne en yakın fiyat (o gün yoksa bir önceki)
            let price = hist[c][dayStr];
            if (price == null) {
              const keys = Object.keys(hist[c]).filter((k) => k <= dayStr).sort();
              if (keys.length) price = hist[c][keys[keys.length - 1]];
            }
            if (price != null) { val += qty * price; hasPrice = true; }
          }
        });
        if (hasPrice) series.push({ date: dayStr, value: val });
      }
      if (alive) setHistory(series.length >= 2 ? series : null);
    })();
    return () => { alive = false; };
    // eslint-disable-next-line
  }, [dated]);

  const addTx = async () => {
    if (busy || !writable()) return;
    const coin = fCoin.trim().toUpperCase();
    const amount = parseFloat(fAmount);
    const price = parseFloat(fPrice);
    if (!coin || !amount || amount <= 0 || !price || price <= 0) { setFMsg("Coin, miktar ve fiyat gerekli."); return; }
    const fee = Math.max(0, parseFloat(fFee) || 0);
    const next = pendingTrade(retry.current, { coin, type: fType, amount, price, fee }, fDate);
    if (!next) {
      const old = retry.current.trade;
      setFMsg(`Önceki işlemin sonucu belirsiz: ${old.coin} ${old.amount}. Önce aynı işlemi yeniden dene ya da sayfayı yenile.`);
      return;
    }
    retry.current = next;
    session.pending(retry.current);
    setBusy(true);
    setFMsg("");
    let rejection;
    const ok = await setTx({ add: retry.current.trade, onReject: message => { rejection = message; } });
    setBusy(false);
    if (!ok && !rejection) { setFMsg("Kayıt doğrulanamadı."); return; }
    retry.current = null;
    session.pending(null);
    if (!ok) { setFMsg(rejection); return; }
    setFCoin(""); setFAmount(""); setFPrice(""); setFFee(""); setFMsg(`${coin} ${fType === "buy" ? "alımı" : "satışı"} eklendi${fee ? ` (ücret ${fmtPrice(fee)})` : ""}.`);
  };
  const removeTx = (id) => setTx({ remove: id });

  // pozisyonları hesapla (coin bazında ortalama maliyet + net miktar)
  // + GERÇEKLEŞEN kâr: satış anında (satış fiyatı - o anki ort. maliyet) × miktar.
  // İşlemler tarihe göre sıralanır ki ortalama maliyet doğru akssın.
  const positions = {};
  let realizedTotal = 0, realizedMonth = 0;
  const _now = new Date();
  const monthStart = new Date(_now.getFullYear(), _now.getMonth(), 1).getTime();
  [...tx].sort((a, b) => (datedTrade(a) ? a.ts : 0) - (datedTrade(b) ? b.ts : 0)).forEach((t) => {
    if (!positions[t.coin]) positions[t.coin] = { coin: t.coin, qty: 0, cost: 0 };
    const p = positions[t.coin];
    if (t.type === "buy") { p.qty += t.amount; p.cost += t.amount * t.price + (t.fee || 0); } // ücret maliyete dahil
    else { // satış: ortalama maliyetten düş + gerçekleşen kâr (ücret düşülür)
      const avg = p.qty > 0 ? p.cost / p.qty : 0;
      const gain = t.amount * (t.price - avg) - (t.fee || 0);
      realizedTotal += gain;
      if (datedTrade(t) && t.ts >= monthStart) realizedMonth += gain;
      p.qty -= t.amount; p.cost -= t.amount * avg;
      if (p.qty < 1e-9) { p.qty = 0; p.cost = 0; }
    }
  });
  const hasSells = tx.some((t) => t.type !== "buy");
  const posList = Object.values(positions).filter((p) => p.qty > 1e-9);

  let totalValue = 0, totalCost = 0;
  posList.forEach((p) => {
    const price = prices[p.coin];
    p.avgCost = p.qty > 0 ? p.cost / p.qty : 0;
    p.value = price != null ? p.qty * price : null;
    p.pnl = p.value != null ? p.value - p.cost : null;
    p.pnlPct = p.value != null && p.cost > 0 ? (p.pnl / p.cost) * 100 : null;
    if (p.value != null) { totalValue += p.value; totalCost += p.cost; }
  });
  const totalPnl = totalValue - totalCost;
  const totalPnlPct = totalCost > 0 ? (totalPnl / totalCost) * 100 : 0;
  // Sıralama: seçili sütuna göre (varsayılan: değere göre azalan, CoinStats gibi).
  // Verisi henüz gelmeyenler her durumda en altta kalır.
  const sortVal = (p) =>
    sortKey === "pnl" ? (p.pnl ?? -Infinity)
    : sortKey === "price" ? (prices[p.coin] ?? -Infinity)
    : (p.value ?? -Infinity);
  posList.sort((a, b) => (sortVal(b) - sortVal(a)) * (sortDir === -1 ? 1 : -1));
  const arrow = (k) => (sortKey === k ? (sortDir === -1 ? " ▼" : " ▲") : "");

  return (
    <div style={S.card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div style={S.cardHead}>PORTFÖY</div>
        <div style={{ display: "flex", gap: 6 }}>
          {["USD","TRY","GBP"].map((c) => (
            <button key={c} className="chip" onClick={() => setCur(c)}
              style={{ ...S.filterChip, borderColor: cur === c ? "#5b8def" : "var(--border2)", color: cur === c ? "#5b8def" : "var(--text2)" }}>
              {CUR_SYM[c]} {c}
            </button>
          ))}
          <button className="chip" onClick={loadPrices} disabled={loading}
            style={{ ...S.chipSm, borderColor: "#5b8def", color: "#5b8def" }}>{loading ? "…" : "⟳"}</button>
        </div>
      </div>

      {/* Toplam özet — büyük */}
      <div style={{ textAlign: "center", padding: "10px 0 18px" }}>
        <div style={{ fontSize: 12, color: "var(--text3)", marginBottom: 4 }}>Toplam Değer</div>
        <div style={{ fontSize: 38, fontWeight: 800, letterSpacing: -1, lineHeight: 1.1 }}>{fmtCur(totalValue, cur, rates)}</div>
        {totalCost > 0 && (
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 8 }}
            title={`Yatırılan: ${fmtCur(totalCost, cur, rates)} · Kâr/Zarar: ${totalPnl >= 0 ? "+" : ""}${fmtCur(totalPnl, cur, rates)}`}>
            <span style={{ fontSize: 15, fontWeight: 700, color: totalPnl >= 0 ? "#00e08a" : "#ff4d6d" }}>
              {fmtCur(totalCost, cur, rates)}
            </span>
            <span style={{ fontSize: 12, fontWeight: 800, color: totalPnl >= 0 ? "#00e08a" : "#ff4d6d",
              background: totalPnl >= 0 ? "rgba(0,224,138,0.14)" : "rgba(255,77,109,0.14)", borderRadius: 6, padding: "2px 8px" }}>
              {totalPnl >= 0 ? "▲" : "▼"} {Math.abs(totalPnlPct).toFixed(2)}%
            </span>
          </div>
        )}
        {hasSells && (
          <div style={{ fontSize: 11.5, color: "var(--text3)", marginTop: 8 }}>
            Gerçekleşen: <span style={{ fontWeight: 800, color: realizedTotal >= 0 ? "#00e08a" : "#ff4d6d" }}>
              {realizedTotal >= 0 ? "+" : ""}{fmtCur(realizedTotal, cur, rates)}</span>
            {" "}<span style={{ color: "var(--text4)" }}>(bu ay {realizedMonth >= 0 ? "+" : ""}{fmtCur(realizedMonth, cur, rates)})</span>
            {" · "}Gerçekleşmeyen: <span style={{ fontWeight: 800, color: totalPnl >= 0 ? "#00e08a" : "#ff4d6d" }}>
              {totalPnl >= 0 ? "+" : ""}{fmtCur(totalPnl, cur, rates)}</span>
          </div>
        )}
        {cur !== "USD" && !rates[cur] && <div style={{ ...S.muted, fontSize: 10, marginTop: 4 }}>({cur} kuru alınamadı, USD gösteriliyor)</div>}
      </div>

      {/* Portföy değer grafiği (geçmiş) */}
      {history && history.length >= 2 && (() => {
        const rate = cur === "USD" ? 1 : (rates && rates[cur]) || 1;
        const vals = history.map((h) => h.value * rate);
        const min = Math.min(...vals), max = Math.max(...vals);
        const range = max - min || 1;
        const w = 300, h = 70;
        const path = vals.map((v, i) => {
          const x = (i / (vals.length - 1)) * w;
          const y = h - ((v - min) / range) * h;
          return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
        }).join(" ");
        const up = vals[vals.length - 1] >= vals[0];
        const color = up ? "#00e08a" : "#ff4d6d";
        return (
          <div style={{ marginBottom: 16 }}>
            <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" style={{ width: "100%", height: 70, display: "block" }}>
              <path d={`${path} L ${w},${h} L 0,${h} Z`} fill={color} opacity="0.08" />
              <path d={path} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            </svg>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9.5, color: "var(--text4)", marginTop: 2 }}>
              <span>{history[0].date}</span>
              <span>bugün</span>
            </div>
          </div>
        );
      })()}

      {/* Sütun başlıkları */}
      {posList.length > 0 && (
        <div style={{ display: "flex", alignItems: "center", padding: "0 4px 8px", fontSize: 10.5, color: "var(--text4)", letterSpacing: 0.5, userSelect: "none" }}>
          <div onClick={() => clickSort("value")} title="Değere göre sırala"
            style={{ flex: "1 1 auto", textAlign: "left", cursor: "pointer", color: sortKey === "value" ? "var(--text2)" : "var(--text4)" }}>
            TOPLAM MİKTAR{arrow("value")}</div>
          <div onClick={() => clickSort("pnl")} title="Kâr/zarara göre sırala"
            style={{ flex: "0 0 118px", textAlign: "center", cursor: "pointer", color: sortKey === "pnl" ? "var(--text2)" : "var(--text4)" }}>
            GERÇEKLEŞMEYEN{arrow("pnl")}</div>
          <div onClick={() => clickSort("price")} title="Fiyata göre sırala"
            style={{ flex: "0 0 104px", textAlign: "right", cursor: "pointer", color: sortKey === "price" ? "var(--text2)" : "var(--text4)" }}>
            FİYAT{arrow("price")}</div>
        </div>
      )}

      {/* Pozisyonlar — CoinStats düzeni:
          SOL: [ikon] COIN miktar / altında $değer
          ORTA: gerçekleşmeyen K/Z ($ üstte, % rozeti altta)
          SAĞ: güncel fiyat */}
      {posList.length === 0 && <div style={{ ...S.muted, marginBottom: 12 }}>Henüz pozisyon yok. Aşağıdan işlem ekle.</div>}
      {posList.map((p) => (
        <div key={p.coin} style={S.pfRow} title={`ortalama maliyet: ${fmtCur(p.avgCost, cur, rates)}`}>
          {/* Sol: amblem + "COIN miktar", altında değer */}
          <div style={{ display: "flex", alignItems: "center", gap: 10, flex: "1 1 auto", minWidth: 0, overflow: "hidden" }}>
            <CoinLogo base={p.coin} size={34} />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 14.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                <span style={{ fontWeight: 800 }}>{p.coin}</span>{" "}
                <span style={{ fontWeight: 500, color: "var(--text2)" }}>{p.qty.toLocaleString("en-US", { maximumFractionDigits: 6 })}</span>
              </div>
              <div style={{ fontSize: 12.5, color: "var(--text3)", marginTop: 2, whiteSpace: "nowrap" }}>
                {p.value != null ? fmtCur(p.value, cur, rates) : "—"}
              </div>
            </div>
          </div>
          {/* Orta: gerçekleşmeyen kâr/zarar — $ üstte, % rozeti altta */}
          <div style={{ flex: "0 0 118px", textAlign: "center", whiteSpace: "nowrap" }}>
            {p.pnl != null ? (
              <>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: p.pnl >= 0 ? "#00e08a" : "#ff4d6d" }}>
                  {p.pnl >= 0 ? "+" : "-"}{fmtCur(Math.abs(p.pnl), cur, rates)}
                </div>
                <div style={{ display: "inline-block", fontSize: 11, fontWeight: 800, marginTop: 3,
                  color: p.pnl >= 0 ? "#00e08a" : "#ff4d6d",
                  background: p.pnl >= 0 ? "rgba(0,224,138,0.14)" : "rgba(255,77,109,0.14)",
                  borderRadius: 5, padding: "2px 7px" }}>
                  {p.pnl >= 0 ? "▲" : "▼"} {Math.abs(p.pnlPct).toFixed(2)}%
                </div>
              </>
            ) : <span style={{ color: "var(--text4)" }}>—</span>}
          </div>
          {/* Sağ: güncel fiyat */}
          <div style={{ flex: "0 0 104px", textAlign: "right", fontSize: 13.5, fontWeight: 700, whiteSpace: "nowrap" }}>
            {prices[p.coin] != null ? fmtCur(prices[p.coin], cur, rates) : "—"}
          </div>
        </div>
      ))}

      {/* Yeni işlem ekle */}
      <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--border1)" }}>
        <div style={{ ...S.moKey, marginBottom: 8 }}>İŞLEM EKLE</div>
        <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
        <div style={{ display: "flex", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
          <button className="chip" onClick={() => setFType("buy")}
            style={{ ...S.filterChip, borderColor: fType === "buy" ? "#00e08a" : "var(--border2)", color: fType === "buy" ? "#00e08a" : "var(--text2)" }}>Alım</button>
          <button className="chip" onClick={() => setFType("sell")}
            style={{ ...S.filterChip, borderColor: fType === "sell" ? "#ff4d6d" : "var(--border2)", color: fType === "sell" ? "#ff4d6d" : "var(--text2)" }}>Satım</button>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <input value={fCoin} onChange={(e) => setFCoin(e.target.value)} placeholder="Coin (BTC)"
            style={{ ...S.input, marginBottom: 0, flex: "1 1 70px" }} />
          <input value={fAmount} onChange={(e) => setFAmount(e.target.value)} placeholder="Miktar" inputMode="decimal"
            style={{ ...S.input, marginBottom: 0, flex: "1 1 70px" }} />
          <input value={fPrice} onChange={(e) => setFPrice(e.target.value)} placeholder="Fiyat ($)" inputMode="decimal"
            style={{ ...S.input, marginBottom: 0, flex: "1 1 80px" }} />
          <input value={fFee} onChange={(e) => setFFee(e.target.value)} placeholder="Ücret ($, ops.)" inputMode="decimal"
            style={{ ...S.input, marginBottom: 0, flex: "1 1 80px" }} />
          <input value={fDate} onChange={(e) => setFDate(e.target.value)} type="date"
            style={{ ...S.input, marginBottom: 0, flex: "1 1 120px", colorScheme: "dark" }} />
          <button className="chip" disabled={busy || !writable()} onClick={addTx} style={{ ...S.addBtn }}>{busy ? "Kaydediliyor…" : "+ Ekle"}</button>
        </div>
        </fieldset>
        <div style={{ ...S.muted, marginTop: 6, fontSize: 10 }}>Tarih: coini ne zaman aldığın (geçmiş grafik için önemli). Ücret: borsa komisyonu — alımda maliyete eklenir, satışta kârdan düşülür.</div>
        {fMsg && <div style={{ ...S.muted, marginTop: 8 }}>{fMsg}</div>}
        {!writable() && <div role="alert">İşlem kanalı kapalı. Sayfayı yenile.</div>}
        {canAbandon(retry.current, rows, busy) && <button className="chip" onClick={() => {
          if (!window.confirm("Önceki işlem geç kaydedilmiş olabilir. Bırakılsın mı?")) return;
          retry.current = null;
          session.pending(null);
          setFMsg("");
        }}>Önceki denemeyi bırak</button>}
      </div>

      {/* İşlem geçmişi */}
      {rows.length > 0 && (
        <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--border1)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <div style={S.moKey}>İŞLEM GEÇMİŞİ ({rows.length})</div>
            {tx.length > 0 && (
              <button className="chip" onClick={() => {
                const rows = [["tarih", "coin", "tip", "miktar", "fiyat_usd", "ucret_usd", "toplam_usd"]];
                [...tx].sort((a, b) => (datedTrade(a) ? a.ts : 0) - (datedTrade(b) ? b.ts : 0)).forEach((t) => rows.push([
                  datedTrade(t) ? new Date(t.ts).toISOString().slice(0, 10) : "", t.coin,
                  t.type === "buy" ? "ALIM" : "SATIM",
                  t.amount, t.price, (t.fee || 0).toFixed(2),
                  (t.amount * t.price + (t.type === "buy" ? 1 : -1) * (t.fee || 0)).toFixed(2),
                ]));
                const csv = "\ufeff" + rows.map((r) => r.join(";")).join("\n"); // BOM + ; → Excel TR uyumlu
                const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
                const a = document.createElement("a");
                a.href = url; a.download = `islem-gecmisi-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click(); URL.revokeObjectURL(url);
              }} style={{ ...S.filterChip, borderColor: "#5b8def", color: "#5b8def" }}>⬇ CSV indir</button>
            )}
          </div>
          {rows.slice().reverse().map((t, i) => !usableTrade(t) ? (
            <div key={i}>{typeof t.coin === "string" ? t.coin : ""} eksik kayıt</div>
          ) : (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 0", fontSize: 12, borderBottom: "1px solid var(--border0)" }}>
              <span style={{ ...S.badge, color: t.type === "buy" ? "#00e08a" : "#ff4d6d", borderColor: t.type === "buy" ? "#00e08a" : "#ff4d6d", fontSize: 10 }}>
                {t.type === "buy" ? "AL" : "SAT"}
              </span>
              <span style={{ fontWeight: 700, flex: "0 0 72px", display: "inline-flex", alignItems: "center", gap: 6 }}>
                <CoinLogo base={t.coin} size={18} /> {t.coin}</span>
              <span style={{ flex: 1, color: "var(--text2)" }}>{t.amount.toLocaleString("en-US", { maximumFractionDigits: 6 })} × {fmtPrice(t.price)}{t.fee ? <span style={{ color: "var(--text4)", fontSize: 10 }}> +{fmtPrice(t.fee)} ücret</span> : null}</span>
              <span style={{ fontSize: 10, color: "var(--text4)" }}>{datedTrade(t) ? new Date(t.ts).toLocaleDateString("tr-TR") : "—"}</span>
              <button onClick={() => removeTx(t.id)} style={S.removeBtn} className="chip">✕</button>
            </div>
          ))}
        </div>
      )}

      <div style={{ ...S.muted, marginTop: 12, fontSize: 10.5 }}>
        Fiyatlar borsalardan, kurlar açık kaynaklardan alınır. Kâr/zarar ortalama maliyete göre hesaplanır.
        Portföyün buluta kaydedilir (her cihazda aynı). Bu bir muhasebe/vergi aracı değildir, referans amaçlıdır.
      </div>
    </div>
  );
}

function AISummary({ base, data }) {
  const [summary, setSummary] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const hasPass = !!localStorage.getItem(AI_PASS_KEY);

  // coin değişince önceki özeti temizle
  useEffect(() => { setSummary(""); setError(""); }, [base]);

  const run = async () => {
    setLoading(true); setError(""); setSummary("");
    const ctx = buildAIContext(base, data);
    if (!ctx) { setError("Yorumlanacak veri yok."); setLoading(false); return; }
    const res = await fetchAISummary(ctx);
    if (res.error) setError(res.error);
    else setSummary(res.summary);
    setLoading(false);
  };

  return (
    <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid var(--border1)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: "#a06bff" }}>🤖 AI Yorumu</span>
        <button className="chip" onClick={run} disabled={loading}
          style={{ ...S.chipSm, borderColor: "#a06bff", color: "#a06bff", opacity: loading ? 0.6 : 1 }}>
          {loading ? "Düşünüyor…" : summary ? "Yenile" : "Yorumla"}
        </button>
      </div>
      {!hasPass && (
        <div style={{ ...S.muted, marginTop: 8, fontSize: 11 }}>
          AI yorumu için önce Ayarlar sekmesinden AI parolanı gir.
        </div>
      )}
      {error && <div style={{ ...S.muted, marginTop: 8, color: "#ff4d6d" }}>{error}</div>}
      {summary && (
        <div style={{ marginTop: 10, fontSize: 12.5, color: "var(--text1)", lineHeight: 1.65,
          background: "var(--bg1)", border: "1px solid var(--border1)", borderRadius: 10, padding: "12px 14px",
          fontFamily: "system-ui, sans-serif" }}>
          {summary}
        </div>
      )}
    </div>
  );
}

function RiskScanner() {
  const [q, setQ] = useState("");
  const [data, setData] = useState(null);
  const [flags, setFlags] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const scan = async () => {
    const sym = q.trim().toUpperCase();
    if (!sym) return;
    setLoading(true); setErr(""); setData(null); setFlags(null);
    try {
      const d = await fetchCoinRisk(sym);
      setData(d);
      setFlags(analyzeRisk(d));
    } catch (e) {
      setErr(`"${sym}" CoinGecko'da bulunamadı veya veri alınamadı.`);
    } finally { setLoading(false); }
  };

  // genel risk seviyesi
  let overall = null;
  if (flags) {
    const high = flags.filter((f) => f.t === "yüksek").length;
    const mid = flags.filter((f) => f.t === "orta").length;
    if (high >= 2) overall = { label: "YÜKSEK RİSK", color: "#ff4d6d" };
    else if (high === 1 || mid >= 2) overall = { label: "ORTA-YÜKSEK RİSK", color: "#f0a030" };
    else if (mid === 1) overall = { label: "ORTA RİSK", color: "#f0c040" };
    else overall = { label: "GÖRECE DÜŞÜK RİSK", color: "#00e08a" };
  }

  return (
    <div style={S.card}>
      <div style={S.cardHead}>COIN RİSK TARAYICISI</div>
      <div style={{ display: "flex", gap: 8 }}>
        <input value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && scan()}
          placeholder="Coin sembolü (örn. RENDER, ARB, PEPE)…" style={{ ...S.input, marginBottom: 0, flex: 1 }} />
        <button className="chip" onClick={scan} disabled={loading} style={{ ...S.addBtn, opacity: loading ? 0.6 : 1 }}>
          {loading ? "…" : "Tara"}
        </button>
      </div>
      {err && <div style={{ ...S.muted, marginTop: 8, color: "#ff4d6d" }}>{err}</div>}

      {data && flags && (
        <div style={{ marginTop: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 15 }}>
              <CoinLogo base={data.symbol.toUpperCase()} size={24} /> {data.symbol.toUpperCase()} — {data.name}</span>
            {overall && <span style={{ ...S.badge, color: overall.color, borderColor: overall.color }}>{overall.label}</span>}
          </div>

          <div style={S.riskStats}>
            <div style={S.riskStat}><span style={S.riskStatKey}>Piyasa değeri</span><span style={S.riskStatVal}>{fmtBig(data.market_cap)}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Sıralama</span><span style={S.riskStatVal}>#{data.market_cap_rank || "—"}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>24s hacim</span><span style={S.riskStatVal}>{fmtBig(data.total_volume)}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Zirveden</span><span style={{ ...S.riskStatVal, color: "#ff4d6d" }}>{data.ath_change_percentage ? data.ath_change_percentage.toFixed(0) + "%" : "—"}</span></div>
          </div>

          <div style={{ marginTop: 12 }}>
            {flags.map((f, i) => (
              <div key={i} style={{ fontSize: 12.5, color: "var(--text1)", padding: "5px 0", display: "flex", gap: 8 }}>
                <span style={{ color: RISK_COLOR[f.t], fontWeight: 700, flexShrink: 0 }}>{RISK_ICON[f.t]}</span>
                <span>{f.m}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ ...S.muted, marginTop: 12, fontSize: 10.5 }}>
        Veri: CoinGecko. Bu bir risk *taraması*dır, fiyat tahmini veya tavsiye değildir. "Görece düşük risk"
        bile zarar etmeyeceğin anlamına gelmez. Risk bayrakları tuzaklardan kaçınmana yardımcı olur, kazanç
        garantisi vermez. Asıl karar ve araştırma sende.
      </div>
    </div>
  );
}

function RiskCalc() {
  const [capital, setCapital] = useState("1000");
  const [riskPct, setRiskPct] = useState("2");
  const [entry, setEntry] = useState("");
  const [stop, setStop] = useState("");
  const [target, setTarget] = useState("");
  const cap = parseFloat(capital) || 0, rp = parseFloat(riskPct) || 0;
  const e = parseFloat(entry) || 0, s = parseFloat(stop) || 0, t = parseFloat(target) || 0;
  const riskAmount = cap * (rp / 100);
  const perUnitRisk = e && s ? Math.abs(e - s) : 0;
  const lossPct = e && s ? (Math.abs(e - s) / e) * 100 : 0;
  const positionSize = perUnitRisk ? riskAmount / perUnitRisk : 0;
  const positionValue = positionSize * e;
  const rewardPerUnit = e && t ? Math.abs(t - e) : 0;
  const rr = perUnitRisk && rewardPerUnit ? rewardPerUnit / perUnitRisk : 0;
  const fld = (label, val, set, ph) => (
    <div style={{ flex: "1 1 130px" }}>
      <div style={RS.label}>{label}</div>
      <input value={val} onChange={(ev) => set(ev.target.value)} placeholder={ph} inputMode="decimal" style={RS.input} />
    </div>
  );
  return (
    <div style={S.card}>
      <div style={S.cardHead}>RİSK HESAPLAYICI</div>
      <div style={RS.row}>{fld("Sermaye ($)", capital, setCapital, "1000")}{fld("Risk %", riskPct, setRiskPct, "2")}</div>
      <div style={RS.row}>{fld("Giriş fiyatı", entry, setEntry, "0.00")}{fld("Stop-loss", stop, setStop, "0.00")}{fld("Hedef (ops.)", target, setTarget, "0.00")}</div>
      <div style={RS.results}>
        <div style={RS.resRow}><span style={RS.resKey}>Riske atılan para</span><span style={RS.resVal}>${riskAmount.toFixed(2)}</span></div>
        {perUnitRisk > 0 && (<>
          <div style={RS.resRow}><span style={RS.resKey}>Stop mesafesi</span><span style={RS.resVal}>{lossPct.toFixed(2)}%</span></div>
          <div style={RS.resRow}><span style={RS.resKey}>Alınacak miktar</span><span style={RS.resVal}>{positionSize.toLocaleString("en-US", { maximumFractionDigits: 4 })} birim</span></div>
          <div style={RS.resRow}><span style={RS.resKey}>Pozisyon değeri</span><span style={RS.resVal}>${positionValue.toFixed(2)}</span></div>
        </>)}
        {rr > 0 && (<div style={RS.resRow}><span style={RS.resKey}>Risk / Ödül</span>
          <span style={{ ...RS.resVal, color: rr >= 2 ? "#00e08a" : rr >= 1 ? "#f0c040" : "#ff4d6d" }}>1 : {rr.toFixed(2)}</span></div>)}
      </div>
      <div style={RS.hint}>Tek işlemde sermayenin %1–2'sinden fazlasını riske atma. Risk/Ödül en az 1:2 tercih edilir. Referans amaçlıdır.</div>
    </div>
  );
}

function LeverageSim() {
  const [margin, setMargin] = useState("100");
  const [lev, setLev] = useState(10);
  const [entry, setEntry] = useState("");
  const LEVS = [2, 3, 5, 10, 25, 50, 100];
  const m = parseFloat(margin) || 0;
  const e = parseFloat(entry) || 0;
  const position = m * lev;                 // pozisyon büyüklüğü
  // GERÇEKÇİ likidasyon: teorik 100/lev'den DAHA YAKINDIR.
  // Bakım teminatı (maintenance margin, ~%0.5) + giriş/likidasyon ücretleri (~%0.1) düşülür.
  const MMR = 0.5, FEES = 0.1;              // yüzde puan (küçük pozisyonlar için tipik)
  const theoPct = 100 / lev;                // teorik (iyimser) yüzde
  const liqPct = Math.max(0.1, theoPct - MMR - FEES); // gerçekçi yüzde
  const liqLong = e ? e * (1 - liqPct / 100) : 0;  // long likidasyon fiyatı
  const liqShort = e ? e * (1 + liqPct / 100) : 0; // short likidasyon fiyatı
  // örnek: %5 ters hareket ne kaybettirir
  const lossOn5 = m * lev * 0.05;
  const lossPctOnMargin5 = lev * 5; // teminata oranla
  // Funding maliyeti: pozisyon taşımanın görünmez bedeli (tipik %0.01 / 8 saat varsayımı)
  const fundingDaily = position * 0.0003;   // günde 3 x %0.01
  const funding30d = fundingDaily * 30;
  const funding30dPctOfMargin = m > 0 ? (funding30d / m) * 100 : 0;

  const sevColor = lev >= 25 ? "#ff4d6d" : lev >= 10 ? "#f0a030" : lev >= 5 ? "#f0c040" : "#00e08a";

  return (
    <div style={S.card}>
      <div style={S.cardHead}>KALDIRAÇ RİSK SİMÜLATÖRÜ</div>

      <div style={RS.row}>
        <div style={{ flex: "1 1 130px" }}>
          <div style={RS.label}>Teminat ($)</div>
          <input value={margin} onChange={(ev) => setMargin(ev.target.value)} placeholder="100" inputMode="decimal" style={RS.input} />
        </div>
        <div style={{ flex: "1 1 130px" }}>
          <div style={RS.label}>Giriş fiyatı (ops.)</div>
          <input value={entry} onChange={(ev) => setEntry(ev.target.value)} placeholder="60000" inputMode="decimal" style={RS.input} />
        </div>
      </div>

      <div style={{ ...RS.label, marginBottom: 6 }}>Kaldıraç</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 14 }}>
        {LEVS.map((l) => (
          <button key={l} className="chip" onClick={() => setLev(l)}
            style={{ ...S.filterChip, borderColor: lev === l ? sevColor : "var(--border2)", color: lev === l ? sevColor : "var(--text2)" }}>
            {l}x
          </button>
        ))}
      </div>

      <div style={RS.results}>
        <div style={RS.resRow}><span style={RS.resKey}>Pozisyon büyüklüğü</span><span style={RS.resVal}>${position.toLocaleString("en-US", { maximumFractionDigits: 2 })}</span></div>
        <div style={RS.resRow}>
          <span style={RS.resKey}>Likidasyon ≈ (ters hareket)</span>
          <span style={{ ...RS.resVal, color: sevColor }}>%{liqPct.toFixed(1)} → paran biter</span>
        </div>
        <div style={RS.resRow}>
          <span style={RS.resKey}>Teorik %{theoPct.toFixed(1)} ama gerçekte</span>
          <span style={{ ...RS.resVal, color: sevColor }}>bakım teminatı + ücretlerle DAHA YAKIN</span>
        </div>
        <div style={RS.resRow}>
          <span style={RS.resKey}>Funding maliyeti (tipik, 30 gün)</span>
          <span style={RS.resVal}>≈ ${funding30d.toFixed(2)} (teminatın %{funding30dPctOfMargin.toFixed(1)}'i)</span>
        </div>
        {e > 0 && (<>
          <div style={RS.resRow}><span style={RS.resKey}>Long likidasyon fiyatı</span><span style={{ ...RS.resVal, color: "#ff4d6d" }}>{fmtPrice(liqLong)}</span></div>
          <div style={RS.resRow}><span style={RS.resKey}>Short likidasyon fiyatı</span><span style={{ ...RS.resVal, color: "#ff4d6d" }}>{fmtPrice(liqShort)}</span></div>
        </>)}
        <div style={RS.resRow}>
          <span style={RS.resKey}>%5 ters giderse kaybın</span>
          <span style={{ ...RS.resVal, color: sevColor }}>${lossOn5.toFixed(2)} (teminatın %{lossPctOnMargin5})</span>
        </div>
      </div>

      <div style={{ ...RS.hint, color: sevColor }}>
        {lev >= 25
          ? `⚠ ${lev}x çok tehlikeli: fiyat sadece %${liqPct.toFixed(1)} ters giderse tüm paran sıfırlanır. Kripto bunu bir günde rahat yapar.`
          : lev >= 10
          ? `Dikkat: ${lev}x'te fiyat %${liqPct.toFixed(1)} ters giderse paran biter. Kripto günde %5–10 oynayabilir.`
          : `${lev}x'te fiyat %${liqPct.toFixed(1)} ters giderse likide olursun.`}
      </div>
      <div style={RS.hint}>
        Bu bir öğrenme/gösterim aracıdır, işlem önerisi değildir. Buradaki likidasyon, bakım teminatı
        (%{MMR}) ve ücretler (%{FEES}) düşülerek hesaplanır; yine de yaklaşıktır ve borsaya, pozisyon
        büyüklüğüne göre değişir — gerçek likidasyon her zaman teorik değerden DAHA YAKINDIR. Funding,
        pozisyon taşımanın sürekli maliyetidir ve aşırı ısınmış piyasada çok daha yüksek olabilir.
        Kaldıraçlı işlem, yeni başlayanların en hızlı para kaybettiği yoldur; çoğu kişi uzun vadede kaybeder.
      </div>
    </div>
  );
}

function BacktestPanel() {
  const [coin, setCoin] = useState("BTC");
  const [iv, setIv] = useState("4h");
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState(null);
  const [err, setErr] = useState("");
  const [src, setSrc] = useState("");
  const [strat, setStrat] = useState("sistem");

  const run = async () => {
    const base = coin.trim().toUpperCase();
    if (!base) return;
    setBusy(true); setErr(""); setRes(null);
    try {
      const { ohlc, src: s } = await fetchBacktestData(base, iv);
      setSrc(s);
      // Ağır hesap — arayüzü kilitlememek için bir tık nefes
      await new Promise((r) => setTimeout(r, 30));
      const st = STRATEGIES.find((x) => x.id === strat) || STRATEGIES[0];
      setRes(runBacktestOnData(ohlc, st.fn));
    } catch (e) { setErr(`${base} için veri alınamadı.`); }
    finally { setBusy(false); }
  };

  const fmtT = (t) => new Date(t * 1000).toLocaleDateString("tr-TR", { day: "2-digit", month: "2-digit", year: "2-digit" });
  const colorPct = (v) => (v == null ? "var(--text3)" : v >= 0 ? "#00e08a" : "#ff4d6d");

  return (
    <div style={S.card}>
      <div style={S.cardHead}>BACKTEST — AYNI KURAL, GEÇMİŞ VERİ</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <input value={coin} onChange={(e) => setCoin(e.target.value)} placeholder="Coin (örn. BTC)"
          style={{ ...S.input, width: 120 }} />
        {["15m", "1h", "4h", "1d"].map((v) => (
          <button key={v} className="chip" onClick={() => setIv(v)}
            style={{ ...S.filterChip, borderColor: iv === v ? "#5b8def" : "var(--border2)", color: iv === v ? "#5b8def" : "var(--text2)" }}>{v}</button>
        ))}
        <button className="chip" onClick={run} disabled={busy} style={{ ...S.addBtn, opacity: busy ? 0.6 : 1 }}>
          {busy ? "Hesaplanıyor…" : "Çalıştır"}
        </button>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
        {STRATEGIES.map((st) => (
          <button key={st.id} className="chip" onClick={() => setStrat(st.id)} title={st.desc}
            style={{ ...S.filterChip, borderColor: strat === st.id ? "#f0b90b" : "var(--border2)",
              color: strat === st.id ? "#f0b90b" : "var(--text2)" }}>{st.name}</button>
        ))}
      </div>
      <div style={{ ...S.muted, marginTop: 6, fontSize: 10.5 }}>
        Kapsam: ~1000 mum → 15m ≈ 10 gün · 1h ≈ 41 gün · 4h ≈ 5.5 ay · 1d ≈ 2.7 yıl. En anlamlısı 4h ve 1d'dir.
        Strateji açıklamaları için Araçlar → Stratejiler.
      </div>
      {err && <div style={{ color: "#ff4d6d", marginTop: 8, fontSize: 12.5 }}>{err}</div>}

      {res && (
        <>
          <div style={{ ...S.riskStats, marginTop: 12 }}>
            <div style={S.riskStat}><span style={S.riskStatKey}>İşlem sayısı</span><span style={S.riskStatVal}>{res.trades.length} {res.from ? `(${fmtT(res.from)} → ${fmtT(res.to)})` : ""}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>İsabet (TP / TP+STOP)</span>
              <span style={{ ...S.riskStatVal, color: res.hitRate == null ? "var(--text3)" : res.hitRate >= 50 ? "#00e08a" : "#ff4d6d" }}>
                {res.hitRate == null ? "—" : `%${res.hitRate.toFixed(0)}`} ({res.tp} TP / {res.st} STOP / {res.tm} zaman)</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Toplam sonuç (bileşiksiz, ücret dahil)</span>
              <span style={{ ...S.riskStatVal, color: colorPct(res.totalPct) }}>{res.totalPct >= 0 ? "+" : ""}{res.totalPct.toFixed(1)}%</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Ortalama R (risk çarpanı)</span>
              <span style={{ ...S.riskStatVal, color: colorPct(res.avgR) }}>{res.avgR == null ? "—" : res.avgR.toFixed(2) + "R"}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Maksimum düşüş (drawdown)</span>
              <span style={{ ...S.riskStatVal, color: "#ff4d6d" }}>−{res.maxDD.toFixed(1)} puan</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Trend filtresinin bastırdığı sinyal</span><span style={S.riskStatVal}>{res.suppressed}</span></div>
          </div>
          {res.avgQuoteVol != null && res.avgQuoteVol < 500000 && (
            <div style={{ marginTop: 8, padding: "8px 10px", borderRadius: 8, fontSize: 11.5,
              border: "1px solid rgba(240,192,64,0.4)", background: "rgba(240,192,64,0.08)", color: "#f0c040" }}>
              ⚠ DÜŞÜK LİKİDİTE: mum başına ortalama hacim ~{fmtBig(res.avgQuoteVol)}. Bu coinde gerçek
              dolum fiyatları backtest'tekinden belirgin şekilde kötü olur — sonuçları İYİMSER oku ve
              pozisyonu küçük tut.
            </div>
          )}

          <div style={{ marginTop: 12 }}>
            {res.trades.slice(-20).reverse().map((t, i) => (
              <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, padding: "5px 0",
                borderBottom: "1px solid var(--border1)", fontSize: 12 }}>
                <span style={{ fontWeight: 700, minWidth: 64, display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <CoinLogo base={coin.trim().toUpperCase() || "BTC"} size={16} />
                  <span style={{ color: t.verdict === "AL" ? "#00e08a" : "#ff4d6d" }}>{t.verdict}</span></span>
                <span style={{ color: "var(--text3)" }}>{fmtT(t.time)}</span>
                <span style={{ color: J_COLOR[t.status] }}>{t.status}</span>
                <span style={{ color: colorPct(t.resultPct), fontWeight: 700, minWidth: 70, textAlign: "right" }}>
                  {t.resultPct >= 0 ? "+" : ""}{t.resultPct.toFixed(2)}%</span>
              </div>
            ))}
          </div>

          <div style={{ ...S.muted, marginTop: 12, fontSize: 10.5 }}>
            Kaynak: {src}. DÜRÜSTLÜK NOTU: Geçmiş performans geleceği GARANTİ ETMEZ. Sonuçlara %0.1 ücret + %0.1 kayma
            dahildir (küçük coinlerde gerçek kayma daha yüksektir); test tek pozisyon varsayar ve sınırlı geçmişe bakar; gerçek sonuçlar daha
            kötü olabilir. 30'dan az işlem varsa istatistik anlamlı değildir. İsabet %50 altındaysa ve
            ortalama R negatifse bu kural bu coinde/zaman diliminde ÇALIŞMIYOR demektir — bu da değerli
            bilgidir: seni o işlemlerden korur.
          </div>
        </>
      )}
    </div>
  );
}

const J_COLOR = { TP: "#00e08a", STOP: "#ff4d6d", ZAMAN: "#f0c040", "bekliyor": "var(--text3)", "VERİ YOK": "var(--text4)" };
function SignalJournal({ user, view }) {
  const { items, busy, error } = view;
  const [sysKarne, setSysKarne] = useState(null); // 7/24 sunucu karnesi (varsa)

  useEffect(() => {
    if (!SYSTEM_JOURNAL_URL) return;
    fetch(SYSTEM_JOURNAL_URL).then((r) => r.json()).then(setSysKarne).catch(() => {});
  }, []);

  const refresh = useCallback(() => { if (user) journal.refresh(user.uid); }, [user]);

  useEffect(() => { refresh(); }, [refresh]);

  const stats = items ? journalStats(items) : null;
  const recent = items ? items.slice().reverse().slice(0, 30) : [];
  const fmtT = (t) => new Date(t * 1000).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

  return (
    <div style={S.card}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={S.cardHead}>PERFORMANS PANELİ — CANLI SİNYAL KARNESİ</div>
        <button className="chip" onClick={refresh} disabled={busy} style={{ ...S.addBtn, opacity: busy ? 0.6 : 1 }}>
          {busy ? "…" : "Yenile"}
        </button>
      </div>

      {sysKarne && sysKarne.stats && (
        <div style={{ marginBottom: 12, padding: "10px 12px", borderRadius: 10,
          border: "1px solid rgba(91,141,239,0.4)", background: "rgba(91,141,239,0.06)" }}>
          <div style={{ ...S.cardHead, marginBottom: 6 }}>🖥 SİSTEM KARNESİ — 7/24 SUNUCUDA ÖLÇÜLÜYOR</div>
          <div style={{ fontSize: 12.5 }}>
            {sysKarne.stats.resolved} çözülmüş sinyal · İsabet:{" "}
            <b style={{ color: sysKarne.stats.hitRate >= 50 ? "#00e08a" : "#ff4d6d" }}>
              {sysKarne.stats.hitRate != null ? `%${Math.round(sysKarne.stats.hitRate)}` : "henüz yok"}</b>
            {" "}· TP {sysKarne.stats.tp} / STOP {sysKarne.stats.st} / Zaman {sysKarne.stats.tm}
            {" "}· Bekleyen {sysKarne.stats.pending}
          </div>
          <div style={{ ...S.muted, fontSize: 10.5, marginTop: 4 }}>
            Bu karne tarayıcın kapalıyken de dolar (saat başı, sunucuda) — örneklem yanlılığı yoktur.
            Aşağıdaki kişisel günlük ise senin izleme listenden, uygulama açıkken toplanır.
          </div>
        </div>
      )}
      <JournalWarning view={view} />
      {items === null && !error && <div style={S.muted}>Yükleniyor…</div>}

      {!error && stats && stats.total === 0 && (
        <div style={{ ...S.muted, marginTop: 8 }}>
          Henüz kayıt yok. İzleme listendeki bir coin AL veya SAT sinyaline döndüğünde buraya otomatik
          kaydedilir ve 72 saat içinde hedef mi stop mu önce vuruldu diye değerlendirilir.
        </div>
      )}

      {stats && stats.total > 0 && (
        <>
          <div style={S.riskStats}>
            <div style={S.riskStat}><span style={S.riskStatKey}>İsabet oranı (TP / TP+STOP)</span>
              <span style={{ ...S.riskStatVal, color: stats.hitRate == null ? "var(--text3)" : stats.hitRate >= 50 ? "#00e08a" : "#ff4d6d" }}>
                {stats.hitRate == null ? "henüz yok" : `%${stats.hitRate.toFixed(0)}`}
              </span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Ort. sonuç</span>
              <span style={{ ...S.riskStatVal, color: stats.avgResult == null ? "var(--text3)" : stats.avgResult >= 0 ? "#00e08a" : "#ff4d6d" }}>
                {stats.avgResult == null ? "—" : `${stats.avgResult >= 0 ? "+" : ""}${stats.avgResult.toFixed(2)}%`}
              </span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>TP / STOP / Zaman</span>
              <span style={S.riskStatVal}>{stats.tp} / {stats.st} / {stats.tm}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Ortalama R çarpanı</span>
              <span style={{ ...S.riskStatVal, color: stats.avgR == null ? "var(--text3)" : stats.avgR >= 0 ? "#00e08a" : "#ff4d6d" }}>
                {stats.avgR == null ? "—" : `${stats.avgR.toFixed(2)}R`}</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Maksimum düşüş</span>
              <span style={{ ...S.riskStatVal, color: "#ff4d6d" }}>−{stats.maxDD.toFixed(1)} puan</span></div>
            <div style={S.riskStat}><span style={S.riskStatKey}>Bekleyen</span><span style={S.riskStatVal}>{stats.pending}</span></div>
          </div>

          {(stats.byCoin.length > 0 || stats.byIv.length > 0) && (
            <div style={{ marginTop: 14 }}>
              <div style={{ fontSize: 11, fontWeight: 800, color: "var(--text3)", letterSpacing: 0.5, marginBottom: 6 }}>COİN BAZLI BAŞARI</div>
              {stats.byCoin.slice(0, 8).map((g) => (
                <div key={g.key} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "3px 0", borderBottom: "1px solid var(--border1)" }}>
                  <span style={{ color: "var(--text1)", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <CoinLogo base={g.key} size={16} /> {g.key} <span style={{ color: "var(--text4)" }}>({g.n})</span></span>
                  <span style={{ color: g.hit == null ? "var(--text3)" : g.hit >= 50 ? "#00e08a" : "#ff4d6d" }}>
                    {g.hit == null ? "—" : `%${g.hit.toFixed(0)}`} · ort {g.avg >= 0 ? "+" : ""}{g.avg.toFixed(1)}%</span>
                </div>
              ))}
              <div style={{ fontSize: 11, fontWeight: 800, color: "var(--text3)", letterSpacing: 0.5, margin: "10px 0 6px" }}>GÜVEN BAZLI <span style={{ fontWeight: 400, letterSpacing: 0 }}>(orta sinyaller para ediyor mu? — bu kırılım cevaplayacak)</span></div>
              {stats.byConf.map((g) => (
                <div key={g.key} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "3px 0", borderBottom: "1px solid var(--border1)" }}>
                  <span style={{ color: "var(--text1)", fontWeight: 600 }}>{g.key} <span style={{ color: "var(--text4)" }}>({g.n})</span></span>
                  <span style={{ color: g.hit == null ? "var(--text3)" : g.hit >= 50 ? "#00e08a" : "#ff4d6d" }}>
                    {g.hit == null ? "—" : `%${g.hit.toFixed(0)}`} · ort {g.avg >= 0 ? "+" : ""}{g.avg.toFixed(1)}%</span>
                </div>
              ))}
              <div style={{ fontSize: 11, fontWeight: 800, color: "var(--text3)", letterSpacing: 0.5, margin: "10px 0 6px" }}>REJİM BAZLI <span style={{ fontWeight: 400, letterSpacing: 0 }}>(sinyal anındaki ana trend — sistem hangi piyasada iyi?)</span></div>
              {stats.byRegime.map((g) => (
                <div key={g.key} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "3px 0", borderBottom: "1px solid var(--border1)" }}>
                  <span style={{ color: "var(--text1)", fontWeight: 600 }}>{g.key} <span style={{ color: "var(--text4)" }}>({g.n})</span></span>
                  <span style={{ color: g.hit == null ? "var(--text3)" : g.hit >= 50 ? "#00e08a" : "#ff4d6d" }}>
                    {g.hit == null ? "—" : `%${g.hit.toFixed(0)}`} · ort {g.avg >= 0 ? "+" : ""}{g.avg.toFixed(1)}%</span>
                </div>
              ))}
              <div style={{ fontSize: 11, fontWeight: 800, color: "var(--text3)", letterSpacing: 0.5, margin: "10px 0 6px" }}>ZAMAN DİLİMİ BAZLI</div>
              {stats.byIv.map((g) => (
                <div key={g.key} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, padding: "3px 0", borderBottom: "1px solid var(--border1)" }}>
                  <span style={{ color: "var(--text1)", fontWeight: 600 }}>{g.key} <span style={{ color: "var(--text4)" }}>({g.n})</span></span>
                  <span style={{ color: g.hit == null ? "var(--text3)" : g.hit >= 50 ? "#00e08a" : "#ff4d6d" }}>
                    {g.hit == null ? "—" : `%${g.hit.toFixed(0)}`} · ort {g.avg >= 0 ? "+" : ""}{g.avg.toFixed(1)}%</span>
                </div>
              ))}
            </div>
          )}

          <div style={{ marginTop: 12 }}>
            {recent.map((it, index) => (
              <div key={it.id + "-" + index} style={{ display: "flex", justifyContent: "space-between", gap: 8, padding: "6px 0",
                borderBottom: "1px solid var(--border1)", fontSize: 12.5 }}>
                <span style={{ color: "var(--text1)", fontWeight: 600, minWidth: 86, display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <CoinLogo base={it.base} size={18} /> {it.base}
                  <span style={{ color: it.verdict === "AL" ? "#00e08a" : "#ff4d6d" }}>{it.verdict}</span></span>
                <span style={{ color: "var(--text3)" }}>{fmtT(it.time)} · {it.iv}{it.rule ? ` · ${it.rule}` : ""}</span>
                <span style={{ color: J_COLOR[it.status] || "var(--text2)", fontWeight: 700, minWidth: 90, textAlign: "right" }}>
                  {it.status}{it.resultPct != null ? ` (${it.resultPct >= 0 ? "+" : ""}${it.resultPct.toFixed(1)}%)` : ""}
                </span>
              </div>
            ))}
          </div>
        </>
      )}

      <div style={{ ...S.muted, marginTop: 12, fontSize: 10.5 }}>
        Değerlendirme kuralı: sinyalden itibaren 1 saatlik mumlar taranır; hedef (TP1) mi stop mu ÖNCE
        vurulduğuna bakılır. İkisi aynı mumda vurulursa kötümser sayılır (STOP). 72 saatte hiçbiri
        vurulmazsa "ZAMAN" olarak kapanışa göre yazılır. Bu isabet oranı sistemin GERÇEK karnesidir —
        %50-60 arası bir isabet bile ancak iyi risk yönetimiyle para kazandırır. Oran düşükse sinyallere
        güvenme; oran yüksek görünse bile en az 30-50 çözülmüş kayıt olmadan istatistik anlamlı değildir.
      </div>
    </div>
  );
}

// Strateji kütüphanesi — eğitim kartları. Amaç kural EZBERLETMEK değil,
// her stratejinin NE ZAMAN çalışıp ne zaman battığını öğretmek.
function StrategyLibrary() {
  return (
    <>
      <div style={S.card}>
        <div style={S.cardHead}>STRATEJİLER — DENENMİŞ KURAL SETLERİ</div>
        <div style={{ ...S.muted, fontSize: 12 }}>
          Buradaki stratejiler literatürde onlarca yıldır bilinen, milyonlarca kez test edilmiş kural
          setleridir. Ama dikkat: "denenmiş" demek "her zaman kazanır" demek DEĞİLDİR — her strateji
          belli piyasa koşulunda çalışır, diğerinde kaybeder. Hepsini Backtest sekmesinde kendi
          coinlerinde deneyebilirsin; karar vermeden önce en az 30 işlemlik sonuç biriktir.
        </div>
      </div>
      {STRATEGIES.map((st) => (
        <div key={st.id} style={S.card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <div style={{ fontWeight: 800, fontSize: 15 }}>{st.name}</div>
            <span style={{ fontSize: 10, color: "var(--text4)" }}>Backtest'te seçilebilir</span>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--text2)", marginTop: 6, lineHeight: 1.5 }}>{st.desc}</div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            <div style={{ ...S.riskStat, borderColor: "rgba(0,224,138,0.35)" }}>
              <span style={S.riskStatKey}>İyi çalıştığı yer</span>
              <span style={{ ...S.riskStatVal, fontSize: 12, color: "#00e08a" }}>{st.iyi}</span></div>
            <div style={{ ...S.riskStat, borderColor: "rgba(255,77,109,0.35)" }}>
              <span style={S.riskStatKey}>Battığı yer</span>
              <span style={{ ...S.riskStatVal, fontSize: 12, color: "#ff4d6d" }}>{st.kotu}</span></div>
          </div>
          <div style={{ ...S.muted, marginTop: 8, fontSize: 11.5 }}>⚠ {st.risk}</div>
        </div>
      ))}
      <div style={S.card}>
        <div style={{ fontWeight: 800, fontSize: 15 }}>DCA — Düzenli Alım (bonus)</div>
        <div style={{ fontSize: 12.5, color: "var(--text2)", marginTop: 6, lineHeight: 1.5 }}>
          Sinyal üretmez, o yüzden backtest listesinde yok: her hafta/ay SABİT tutarla alım yaparsın,
          fiyat ne olursa olsun. Zamanlama becerisi gerektirmediği için yeni başlayanların uzun vadede
          en az hata yaptığı yaklaşımdır — sinyal kovalamanın tam tersi.
        </div>
        <div style={{ ...S.muted, marginTop: 8, fontSize: 11.5 }}>
          ⚠ Riski: düşen bir varlıkta DCA, zarara ortalama yapmaktır. Sadece uzun vadede var olacağına
          gerçekten inandığın (ve araştırdığın) varlıklarda mantıklıdır.
        </div>
      </div>
    </>
  );
}

function AuthScreen() {
  const [mode, setMode] = useState("login"); // login | register
  const [email, setEmail] = useState("");
  const [pass, setPass] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const trErr = (code) => {
    if (!code) return "Bir hata oluştu.";
    if (code.includes("invalid-credential") || code.includes("wrong-password") || code.includes("user-not-found")) return "E-posta veya şifre hatalı.";
    if (code.includes("email-already-in-use")) return "Bu e-posta zaten kayıtlı.";
    if (code.includes("weak-password")) return "Şifre en az 6 karakter olmalı.";
    if (code.includes("invalid-email")) return "Geçersiz e-posta.";
    if (code.includes("popup-closed")) return "Google penceresi kapatıldı.";
    return "Hata: " + code;
  };

  const doEmail = async () => {
    setErr(""); setBusy(true);
    try {
      if (mode === "login") await signInWithEmailAndPassword(auth, email.trim(), pass);
      else await createUserWithEmailAndPassword(auth, email.trim(), pass);
    } catch (e) { setErr(trErr(e.code || e.message)); }
    finally { setBusy(false); }
  };
  const doGoogle = async () => {
    setErr(""); setBusy(true);
    try { await signInWithPopup(auth, googleProvider); }
    catch (e) { setErr(trErr(e.code || e.message)); }
    finally { setBusy(false); }
  };

  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center",
      background: "var(--page-grad)", padding: 20, fontFamily: "'SF Mono','Menlo','Consolas',monospace" }}>
      <div style={{ ...S.card, maxWidth: 380, width: "100%" }}>
        <div style={{ textAlign: "center", marginBottom: 20 }}>
          <img src={APP_LOGO} alt="" style={{ width: 72, height: 72, borderRadius: 16 }} />
          <h1 style={{ fontSize: 20, fontWeight: 700, margin: "10px 0 0", color: "var(--text0)" }}>Profesyonel Risk Asistanı</h1>
        </div>

        <div style={{ display: "flex", gap: 6, marginBottom: 16 }}>
          <button className="chip" onClick={() => setMode("login")}
            style={{ ...S.filterChip, flex: 1, borderColor: mode === "login" ? "#5b8def" : "var(--border2)", color: mode === "login" ? "#5b8def" : "var(--text2)" }}>Giriş Yap</button>
          <button className="chip" onClick={() => setMode("register")}
            style={{ ...S.filterChip, flex: 1, borderColor: mode === "register" ? "#5b8def" : "var(--border2)", color: mode === "register" ? "#5b8def" : "var(--text2)" }}>Kayıt Ol</button>
        </div>

        <input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="E-posta" type="email"
          style={{ ...S.input }} />
        <input value={pass} onChange={(e) => setPass(e.target.value)} placeholder="Şifre" type="password"
          onKeyDown={(e) => e.key === "Enter" && doEmail()} style={{ ...S.input }} />

        <button className="chip" onClick={doEmail} disabled={busy}
          style={{ ...S.addBtn, width: "100%", padding: "11px", marginTop: 4, opacity: busy ? 0.6 : 1 }}>
          {busy ? "…" : mode === "login" ? "Giriş Yap" : "Kayıt Ol"}
        </button>

        <div style={{ textAlign: "center", color: "var(--text4)", fontSize: 11, margin: "14px 0" }}>— veya —</div>

        <button className="chip" onClick={doGoogle} disabled={busy}
          style={{ width: "100%", padding: "11px", background: "var(--bg1)", border: "1px solid var(--border2)",
            borderRadius: 8, color: "var(--text0)", fontSize: 13, fontWeight: 600, cursor: "pointer",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
          <span style={{ fontSize: 15 }}>G</span> Google ile devam et
        </button>

        {err && <div style={{ color: "#ff4d6d", fontSize: 12, marginTop: 12, textAlign: "center" }}>{err}</div>}

        <div style={{ ...S.muted, fontSize: 10, marginTop: 16, textAlign: "center", lineHeight: 1.5 }}>
          Verilerin (izleme listesi, portföy) yalnızca senin hesabına bağlıdır ve başkaları göremez.
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState(undefined); // undefined=yükleniyor, null=çıkış, obje=giriş
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => setUser(u || null));
    return () => unsub();
  }, []);

  return <Account key={user?.uid ?? "guest"} user={user} />;
}

function Account({ user }) {
  const [watch, setWatch] = useState([]);
  const alarmForm = useAlarmForm(watch);
  const [interval, setIntervalSel] = useState(INTERVALS[3]); // varsayılan 1gün (grafik için)
  const [rows, setRows] = useState({});
  const [selected, setSelected] = useState("BTC");
  const [search, setSearch] = useState("");
  const [soundOn, setSoundOn] = useState(true);
  const [lastUpdate, setLastUpdate] = useState(null);
  const [adding, setAdding] = useState(false);
  const [addMsg, setAddMsg] = useState("");
  const [sortMode, setSortMode] = useState("default");
  const [filterMode, setFilterMode] = useState("all");
  const [tab, setTab] = useState("piyasa");
  const [chartCoin, setChartCoin] = useState(null); // TradingView penceresi için
  const [cur, setCur] = useState(() => { try { return localStorage.getItem("pra_cur") || "USD"; } catch (e) { return "USD"; } });
  const [prefs, setPrefs] = useState({});
  const [session] = useState(() => accountSession(user?.uid));
  const [initialTrade] = useState(() => session.pending());
  const retry = useRef(initialTrade);
  const [tradeBusy, setTradeBusy] = useState(false);
  const [draft, setDraft] = useState(() => session.drafts());
  const drafts = useRef(draft);
  const serverPrefs = useRef({ data: {}, versions: {} });
  const writes = useRef(new Map());
  const updateDraft = next => {
    drafts.current = next;
    session.drafts(next);
    setDraft(next);
  };
  const [messages, setMessages] = useState({});
  const sync = useRef({});
  const latestAlarms = useRef([]);
  const sent = useRef(new Set());
  const alarms = prefs.alarms ?? [];
  const cap = draftValue(draft.capital, prefs.capital ?? "");
  const riskP = draftValue(draft.riskPct, prefs.riskPct ?? "1");
  const notifyAll = prefs.notifyAll ?? false;
  const [showOnboard, setShowOnboard] = useState(null);
  const save = (kind, change) => sync.current[kind]?.save(change) ?? Promise.resolve(false);
  const setAlarms = (value, onReject) => save("settings", { field: "alarms", value, onReject });
  const setNotifyAll = value => save("settings", { field: "notifyAll", value });
  const timers = useRef({});
  useEffect(() => {
    const pending = timers.current;
    return () => Object.values(pending).forEach(clearTimeout);
  }, []);
  useEffect(() => {
    if (!Object.values(draft).some(unsaved)) return;
    const warn = event => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draft]);
  const writeDraft = field => {
    clearTimeout(timers.current[field]);
    const pending = drafts.current[field];
    if (!writableDraft(pending) || auth.currentUser?.uid !== user.uid) return;
    if (writes.current.has(pending)) return writes.current.get(pending);
    const entry = { value: pending.value, status: "Kaydediliyor" };
    updateDraft({ ...drafts.current, [field]: entry });
    const channel = sync.current.settings;
    let version;
    const task = save("settings", { field, value: entry.value,
      onStart: () => { version = serverPrefs.current.versions[field]; },
    }).then(ok => {
      writes.current.delete(entry);
      if (channel === sync.current.settings && drafts.current[field] === entry)
        updateDraft(settleDraft(drafts.current, field, entry, ok, version !== serverPrefs.current.versions[field]));
    });
    writes.current.set(entry, task);
    return task;
  };
  const edit = (field, value) => {
    clearTimeout(timers.current[field]);
    updateDraft({ ...drafts.current, [field]: { value, status: "Kaydedilmedi" } });
    timers.current[field] = setTimeout(() => writeDraft(field), 500);
  };
  const draftStatus = field => {
    const entry = draft[field];
    if (!entry?.restored) return entry?.status;
    return <>Kaydedilmemiş önceki değer: {entry.value}{" "}
      <button className="chip" onClick={() => edit(field, entry.value)}>Kullan</button>
      <button className="chip" onClick={() => updateDraft({ ...drafts.current, [field]: undefined })}>Sil</button>
    </>;
  };
  const logout = async () => {
    const saved = await flushDrafts(drafts, writeDraft);
    if (auth.currentUser?.uid !== user.uid) return;
    if (saved || window.confirm("Kaydedilmemiş sermaye/risk değişikliği var. Yine de çıkılsın mı?"))
      await signOut(auth);
  };
  const setCap = value => edit("capital", value);
  const setRiskP = value => edit("riskPct", value);
  useEffect(() => { try { localStorage.setItem("pra_cur", cur); } catch (e) {} }, [cur]);

  // Sekme başlığı ve favicon — koddan ayarlanır, index.html'e bağımlı değil
  useEffect(() => {
    document.title = "Profesyonel Risk Asistanı";
    let link = document.querySelector("link[rel='icon']");
    if (!link) { link = document.createElement("link"); link.rel = "icon"; document.head.appendChild(link); }
    link.href = APP_FAVICON;
  }, []);
  const [subtab, setSubtab] = useState("genel");
  // ana sekme değişince ilk alt-sekmeye dön
  useEffect(() => {
    const subs = SUBTABS[tab] || [];
    if (subs.length > 0) setSubtab(subs[0].id);
  }, [tab]);
  const [theme, setTheme] = useState(() => localStorage.getItem("kripto_theme") || "system");

  // Temayı uygula: koyu / açık / sistem
  useEffect(() => {
    const apply = () => {
      let mode = theme;
      if (theme === "system") {
        mode = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
      }
      if (mode === "light") document.documentElement.setAttribute("data-theme", "light");
      else document.documentElement.removeAttribute("data-theme");
    };
    apply();
    localStorage.setItem("kripto_theme", theme);
    // sistem seçiliyse, sistem teması değişince güncelle
    if (theme === "system" && window.matchMedia) {
      const mq = window.matchMedia("(prefers-color-scheme: light)");
      mq.addEventListener("change", apply);
      return () => mq.removeEventListener("change", apply);
    }
  }, [theme]);
  const [tx, setTx] = useState(null);
  const [tradeMessage, setTradeMessage] = useState("");
  useEffect(() => {
    if (!tx || tradeBusy || !retry.current) return;
    const match = tradeMatch(tx, retry.current.trade);
    if (match === "missing") {
      setTradeMessage(prev => prev || "Önceki işlem henüz sunucuda görünmüyor. Aynı işlemle yeniden deneyebilirsin.");
      return;
    }
    retry.current = null;
    session.pending(null);
    setTradeMessage(match === "same" ? "Önceki işlem zaten kaydedilmiş." : conflictMessage);
  }, [tx, tradeBusy, session]);
  const [rates, setRates] = useState({ USD: 1, TRY: null, GBP: null });
  // Global para birimini senkronla — fmtPrice/fmtBig tüm uygulamada buna göre yazar
  MONEY.cur = cur; MONEY.rates = rates;
  const prevVerdicts = useRef({});
  const activeUid = useRef(user?.uid);
  useLayoutEffect(() => {
    activeUid.current = user?.uid;
    prevVerdicts.current = {};
    return () => { activeUid.current = null; };
  }, [user?.uid]);
  const timerRef = useRef(null);

  // Döviz kurlarını çek (bir kez + saatte bir)
  useEffect(() => {
    let alive = true;
    const load = async () => { const r = await fetchRates(); if (alive) setRates(r); };
    load();
    const id = setInterval(load, 60 * 60 * 1000);
    return () => { alive = false; clearInterval(id); };
  }, []);

  useLayoutEffect(() => {
    if (!user) return;
    const connect = (kind, ref, label, receive) => connectSync({
      kind, ref, receive, listen: onSnapshot, arrayUnion, arrayRemove,
      transact: fn => runTransaction(db, fn),
      status: message => setMessages(prev => ({ ...prev, [label]: message })),
    });
    sync.current = {
      tx: connect("tx", userPortfolioDoc(user.uid), "Portföy", data => setTx(data.tx)),
      coins: connect("coins", userWatchDoc(user.uid), "İzleme listesi", data => setWatch(data.coins)),
      settings: connect("settings", userSettingsDoc(user.uid), "Ayarlar", data => {
        const next = receiveDrafts(drafts.current, serverPrefs.current, data);
        serverPrefs.current = next.server;
        if (next.drafts !== drafts.current) updateDraft(next.drafts);
        latestAlarms.current = data.alarms ?? [];
        confirmAlarms(sent.current, latestAlarms.current);
        setPrefs({ onboarded: false, ...data });
      }),
    };
    return () => {
      Object.values(sync.current).forEach(channel => channel.close());
      sync.current = {};
    };
  }, [user]);

  const [journalState, setJournalState] = useState(null);
  const journalView = user && journalState?.uid === user.uid ? journalState : { items: null };
  useEffect(() => {
    if (!user?.uid) return;
    journal.retry(user.uid);
    return journal.subscribe(user.uid, setJournalState);
  }, [user?.uid]);

  const loadNumber = useRef(0), settings = useRef(null);
  useLayoutEffect(() => {
    settings.current = { watch, iv: interval.v, applied: 0 };
    return () => { settings.current = null; };
  }, [watch, interval.v, user?.uid]);
  const loadAll = useCallback(async () => {
    const number = ++loadNumber.current, current = settings.current;
    if (activeUid.current !== user?.uid || current?.watch !== watch || current.iv !== interval.v) return;
    if (user) journal.retry(user.uid, true);
    const results = {};
    await Promise.all(watch.map(async (base) => {
      try { results[base] = await fetchCoin(base, interval.v); } catch (e) { results[base] = { error: true }; }
    }));
    if (activeUid.current !== user?.uid || auth.currentUser?.uid !== user?.uid ||
        settings.current !== current || number < current.applied) return;
    current.applied = number;
    Object.entries(results).forEach(([base, d]) => {
      if (d.sig) {
        const prev = prevVerdicts.current[base];
        if (prev && prev !== d.sig.verdict && d.sig.verdict !== "BEKLE") {
          if (soundOn) beep(d.sig.tone);
          // BİLDİRİM KAPISI: Telegram yalnızca kaliteli sinyalde çalar —
          // güven "güçlü" + hacim teyidi eksik değil + bilinen haber riski yüksek değil.
          // (Günlüğe HER sinyal kaydedilir; kapı sadece bildirimi filtreler.)
          const notifyOk = notifyAll ? true : (
            d.sig.confidence === "güçlü"
            && d.sig.volConfirm !== "yok"
            && (!d.newsRisk || d.newsRisk.level !== "yüksek"));
          if (notifyOk) {
          // Telegram bildirimi (token/chat varsa) — türev ve haber bilgisiyle genişletilmiş
          const conf = Math.round(d.sig.strength * 100);
          let extra = "";
          if (d.derivative && d.derivAnalysis) {
            const fr = d.derivative.funding ? (d.derivative.funding.rate * 100).toFixed(3) + "%" : "—";
            const oi = d.derivative.oiHist ? (d.derivative.oiHist.changePct >= 0 ? "+" : "") + d.derivative.oiHist.changePct.toFixed(1) + "%" : "—";
            const ls = d.derivative.lsr != null ? d.derivative.lsr.toFixed(2) : "—";
            extra += `\n— Türev —\nFunding: ${fr}\nOI değişimi: ${oi}\nLong/Short: ${ls}\nTürev risk: ${d.derivAnalysis.derivativeRisk}`;
          }
          if (d.newsRisk) extra += `\nHaber riski: ${d.newsRisk.level}`;
          sendTelegram(`🔔 ${base}/USDT → ${d.sig.verdict}\nGüven: %${conf}\nFiyat: ${fmtPrice(d.price)}\nZaman uyumu: ${d.mtf ? d.mtf.align : "—"}${extra}\n\n(Bu bir bilgilendirmedir, yatırım tavsiyesi değildir.)`);
          }
          // Sinyal günlüğüne kaydet — sistemin isabet oranı böyle ölçülür
          if (user && (d.sig.verdict === "AL" || d.sig.verdict === "SAT")) {
            journal.record(user.uid, {
              base, iv: interval.v, verdict: d.sig.verdict,
              price: d.sig.price, stop: d.sig.stop, tp1: d.sig.tp1,
              regime: d.sig.trendState || "?", // rejim karnesi için (boğa/ayı ayrımı)
              conf: d.sig.confidence || "?",   // güven karnesi için: güçlü/orta sinyaller ayrı ölçülür
            });
          }
        }
        prevVerdicts.current[base] = d.sig.verdict;
        // ── FİYAT ALARMLARI: eşik geçildiyse bir kez tetikle ──
        const fired = new Map();
        latestAlarms.current.forEach(a => {
            if (a.coin !== base || a.fired) return;
            const hit = a.dir === "above" ? d.price >= a.level : d.price <= a.level;
            if (!hit || sent.current.has(a.id)) return;
            sent.current.add(a.id);
            fired.set(a.id, Date.now());
            sendTelegram(`⏰ ALARM: ${base} ${fmtPrice(a.level)} ${a.dir === "above" ? "ÜZERİNE ÇIKTI" : "ALTINA İNDİ"}\nŞu an: ${fmtPrice(d.price)}\n\n(Fiyat alarmı — yatırım tavsiyesi değildir.)`);
            if (soundOn) beep("hold");
        });
        if (fired.size) {
          setAlarms(list => list.map(a => a?.id != null && fired.has(a.id) && !a.fired
            ? { ...a, fired: true, firedAt: fired.get(a.id) } : a));
        }
      }
    });
    setRows(results);
    setLastUpdate(new Date());
  }, [watch, interval, soundOn, user, notifyAll]);

  useEffect(() => {
    loadAll();
    timerRef.current = setInterval(loadAll, 30000);
    return () => clearInterval(timerRef.current);
  }, [loadAll]);

  const remove = async (base) => {
    if (!await save("coins", { remove: base })) return;
    if (selected === base) setSelected((prev) => watch.find((x) => x !== base) || "");
  };

  const tryAdd = async () => {
    const base = search.trim().toUpperCase();
    if (!base) return;
    if (watch.includes(base)) { setAddMsg(`${base} zaten listede.`); return; }
    setAdding(true); setAddMsg("Borsalarda aranıyor…");
    try {
      const r = await resolveExchange(base, interval.v);
      if (!await save("coins", { add: base })) { setAddMsg("Kayıt doğrulanamadı."); return; }
      setSelected(base);
      setAddMsg(`${base} eklendi (${r.ex}).`); setSearch("");
    } catch (e) { setAddMsg(`"${base}" hiçbir borsada bulunamadı.`); }
    finally { setAdding(false); }
  };

  // Trend coin gibi yerlerden doğrudan sembol ekleme; sonucu döndürür
  const addSymbol = async (sym) => {
    const base = (sym || "").trim().toUpperCase();
    if (!base) return { ok: false, msg: "" };
    if (watch.includes(base)) return { ok: false, msg: `${base} zaten listede` };
    try {
      const r = await resolveExchange(base, interval.v);
      if (!await save("coins", { add: base })) return { ok: false, msg: "Kayıt doğrulanamadı." };
      // Not: setSelected ÇAĞRILMAZ — kullanıcı olduğu ekranda kalır; coin verisi
      // arka planda yüklenir ve İzleme sekmesinde hazır olur (boş ekran sorunu çözümü).
      return { ok: true, msg: `${base} eklendi (${r.ex})`, ex: r.ex };
    } catch (e) {
      return { ok: false, msg: `${base} borsalarda bulunamadı` };
    }
  };

  const buildDisplayList = () => {
    let list = watch.map((base) => ({ base, d: rows[base] }));
    if (filterMode === "buy") list = list.filter((x) => x.d?.sig?.verdict === "AL");
    else if (filterMode === "sell") list = list.filter((x) => x.d?.sig?.verdict === "SAT");
    else if (filterMode === "strong") list = list.filter((x) => x.d?.sig?.confidence === "güçlü");
    if (sortMode === "strong") list.sort((a, b) => (b.d?.sig?.strength || 0) - (a.d?.sig?.strength || 0));
    else if (sortMode === "alpha") list.sort((a, b) => a.base.localeCompare(b.base));
    return list;
  };
  const displayList = buildDisplayList();
  const baseSel = rows[selected];

  // Seçili coin için haber riski (hafif; sadece seçili coin değişince çeker)
  const [selNewsRisk, setSelNewsRisk] = useState(null);
  useEffect(() => {
    let alive = true;
    setSelNewsRisk(null);
    if (!selected) return;
    (async () => {
      try {
        const res = await fetchNews(selected);
        if (!alive || res.unavailable || !res.items.length) return;
        const risk = analyzeNewsRisk(res.items, selected);
        if (alive) setSelNewsRisk(risk);
      } catch (e) {}
    })();
    return () => { alive = false; };
  }, [selected]);

  // sel'e haber riskini ekle (varsa)
  const sel = baseSel ? { ...baseSel, newsRisk: selNewsRisk } : baseSel;

  // Giriş kontrolü
  if (user === undefined) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center",
        background: "var(--page-grad)", color: "var(--text2)", fontFamily: "system-ui" }}>
        Yükleniyor…
      </div>
    );
  }
  if (user === null) {
    return <AuthScreen />;
  }

  return (
    <div style={S.page}>
      <style>{`
        *{box-sizing:border-box}
        /* KOYU TEMA (varsayılan) */
        :root{
          --bg0:#080a0e; --bg1:#0b0e13; --bg2:#11151d; --bg3:#161b24;
          --border0:#15191f; --border1:#1a1e27; --border2:#23262f; --border3:#3a3f4b;
          --text0:#e7eaf0; --text1:#c9cfd9; --text2:#9098a6; --text3:#7a8190; --text4:#5a606e;
          --page-grad: radial-gradient(circle at 50% 0%, #11151d 0%, #080a0e 55%);
        }
        /* AÇIK TEMA */
        [data-theme="light"]{
          --bg0:#f4f6fa; --bg1:#ffffff; --bg2:#ffffff; --bg3:#eef1f6;
          --border0:#e4e8ef; --border1:#dde2ea; --border2:#cdd4df; --border3:#b3bcca;
          --text0:#151a22; --text1:#2b3240; --text2:#59616f; --text3:#79818f; --text4:#9aa2b0;
          --page-grad: radial-gradient(circle at 50% 0%, #ffffff 0%, #f4f6fa 55%);
        }
        html,body,#root{margin:0;padding:0;width:100%;min-height:100%;background:var(--bg0);color:var(--text0);}
        @keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
        .live-dot{width:7px;height:7px;border-radius:50%;background:#00e08a;animation:pulse 1.6s infinite}
        /* Piyasa genel görünümü — responsive grid */
        .mo-grid{display:grid;gap:12px;grid-template-columns:1fr 1fr;}
        .mo-fear{grid-column:1 / -1;}          /* telefon: korku üstte tam genişlik */
        .mo-full{grid-column:1 / -1;}          /* trend coinler tam genişlik */
        @media(min-width:720px){
          .mo-grid{grid-template-columns:1.4fr 1fr 1fr;}  /* geniş: üçü yan yana */
          .mo-fear{grid-column:auto;}
        }
        .chip{transition:all .15s ease;cursor:pointer;font-family:inherit}
        .chip:hover{border-color:var(--border3)}
        .row{transition:background .15s ease}
        .row:hover{background:#12161f}
        input{font-family:inherit}
        input:focus{outline:none;border-color:#5b8def}
        .strip{cursor:pointer;transition:border-color .15s}
        .strip:hover{border-color:var(--border3)}
        @media(max-width:520px){.ac-mcap{display:none}}
        .strip-scroll{display:flex;gap:10px;overflow-x:auto;padding-bottom:6px;}
        .strip-scroll::-webkit-scrollbar{height:5px}
        .strip-scroll::-webkit-scrollbar-thumb{background:var(--border2);border-radius:3px}
        .detail-grid{display:grid;gap:12px;grid-template-columns:1fr;}
        @media(min-width:760px){.detail-grid{grid-template-columns:1fr 1fr;}}
        @media(min-width:1100px){.detail-grid{grid-template-columns:1fr 1fr 1fr;}}

        /* Sekmeli responsive yerleşim */
        .shell{max-width:760px;}
        @media(min-width:900px){
          .shell{max-width:1140px;}
        }
        .layout{display:flex;flex-direction:column;gap:0;}
        .sidenav{display:none;}
        .bottomnav{
          position:fixed;left:0;right:0;bottom:0;z-index:50;
          display:flex;justify-content:space-around;align-items:center;
          background:var(--bg1);border-top:1px solid var(--border1);
          padding:6px 4px;backdrop-filter:blur(10px);
        }
        .navbtn{
          flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;
          background:none;border:none;cursor:pointer;font-family:inherit;
          padding:6px 2px;color:var(--text3);font-size:10px;font-weight:600;
        }
        .navbtn .ico{font-size:18px;line-height:1;}
        .content{padding-bottom:76px;} /* alt menü için boşluk */

        @media(min-width:900px){
          .layout{flex-direction:row;gap:20px;align-items:flex-start;}
          .bottomnav{display:none;}
          .content{padding-bottom:0;flex:1;min-width:0;}
          .sidenav{
            display:flex;flex-direction:column;gap:4px;
            width:190px;flex-shrink:0;position:sticky;top:20px;
            background:linear-gradient(180deg,var(--bg2),var(--bg1));
            border:1px solid var(--border1);border-radius:14px;padding:10px;
          }
          .sidebtn{
            display:flex;align-items:center;gap:10px;cursor:pointer;
            background:none;border:none;font-family:inherit;text-align:left;
            padding:11px 12px;border-radius:9px;color:var(--text2);font-size:13.5px;font-weight:600;
            transition:all .15s;
          }
          .sidebtn:hover{background:var(--bg3);}
          .sidebtn .ico{font-size:16px;}
        }
      `}</style>

      <div className="shell" style={S.shell}>
        <header style={S.header}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <img src={APP_LOGO} alt="" style={{ width: 36, height: 36, borderRadius: 9 }} />
            <h1 style={S.title}>Profesyonel Risk Asistanı</h1>
          </div>
          <div style={S.liveBox}>
            <button className="chip" onClick={() => loadAll()} style={{ ...S.chipSm, borderColor: "#5b8def", color: "#5b8def" }}>⟳</button>
            <button className="chip" title="Para birimi (USD/TRY/GBP)"
              onClick={() => setCur((c) => CUR_ORDER[(CUR_ORDER.indexOf(c) + 1) % CUR_ORDER.length])}
              style={{ ...S.chipSm, borderColor: "#f0b90b", color: "#f0b90b", fontWeight: 800 }}>
              {CUR_SYM[cur]}
            </button>
            <button className="chip" title="Tema değiştir"
              onClick={() => setTheme((t) => t === "dark" ? "light" : t === "light" ? "system" : "dark")}
              style={{ ...S.chipSm, borderColor: "var(--border2)", color: "var(--text2)" }}>
              {theme === "dark" ? "🌙" : theme === "light" ? "☀️" : "🖥"}
            </button>
            <span title={["borsa", "coingecko", "turev"].map((k) => {
              const st = API_STATUS[k];
              const ad = k === "borsa" ? "Borsa verisi" : k === "coingecko" ? "CoinGecko" : "Türev verisi";
              return `${ad}: ${!st ? "henüz denenmedi" : st.ok ? "çalışıyor ✓" : "ulaşılamıyor ✗"}`;
            }).join("\n")}
              style={{ display: "inline-flex", gap: 3, alignItems: "center", cursor: "help", padding: "0 2px" }}>
              {["borsa", "coingecko", "turev"].map((k) => {
                const st = API_STATUS[k];
                const c = !st ? "var(--text4)" : st.ok ? "#00e08a" : "#ff4d6d";
                return <span key={k} style={{ width: 5, height: 5, borderRadius: "50%", background: c }} />;
              })}
            </span>
            <span className="live-dot" />
          </div>
        </header>
        {Object.entries(messages).map(([label, message]) => message &&
          <div role="alert" key={label}>{label} — {message}</div>)}
        {Object.entries(draft).map(([field, entry]) => unsaved(entry) && <div key={field} role="status">
          {field === "capital" ? "Sermaye" : "Risk"} — {draftStatus(field)}
        </div>)}
        {!(tab === "araclar" && subtab === "gunluk") && <JournalWarning view={journalView} global />}

        {chartCoin && (
          <ChartModal base={chartCoin} ex={rows[chartCoin] ? rows[chartCoin].ex : null}
            interval={interval.v} onClose={() => setChartCoin(null)} />
        )}
        {(showOnboard ?? (prefs.onboarded === false)) && user && (
          <OnboardingModal onClose={() => {
            setShowOnboard(false);
            if (!prefs.onboarded) save("settings", { field: "onboarded", value: true });
          }} />
        )}

        <div className="layout">
          {/* Sol menü (geniş ekran) */}
          <nav className="sidenav">
            {TABS.map((t) => (
              <button key={t.id} className="sidebtn" onClick={() => setTab(t.id)}
                style={tab === t.id ? { background: "var(--bg3)", color: "#5b8def" } : {}}>
                <span className="ico">{t.icon}</span>{t.label}
              </button>
            ))}
          </nav>

          <div className="content">
          {/* Alt-sekme çubuğu (grubun alt-sekmesi varsa) */}
          {(SUBTABS[tab] || []).length > 1 && (
            <div style={{ display: "flex", gap: 6, marginBottom: 14, flexWrap: "wrap" }}>
              {SUBTABS[tab].map((st) => (
                <button key={st.id} className="chip" onClick={() => setSubtab(st.id)}
                  style={{ ...S.filterChip, padding: "7px 14px", fontSize: 12.5,
                    borderColor: subtab === st.id ? "#5b8def" : "var(--border2)",
                    color: subtab === st.id ? "#5b8def" : "var(--text2)",
                    background: subtab === st.id ? "rgba(91,141,239,0.08)" : "transparent" }}>
                  {st.label}
                </button>
              ))}
            </div>
          )}

          {/* ===== PİYASA GRUBU ===== */}
          {tab === "piyasa" && subtab === "genel" && (<>
        {/* Piyasa genel görünümü */}
        <MarketOverview />

        {/* Üst coin şeritleri */}
        <div className="strip-scroll" style={{ marginBottom: 16 }}>
          {watch.map((base) => {
            const d = rows[base];
            const up = d && !d.error && d.change >= 0;
            return (
              <div key={base} className="strip" onClick={() => setSelected(base)}
                style={{ ...S.strip, borderColor: selected === base ? "#5b8def" : "var(--border1)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 3 }}>
                  <CoinLogo base={base} size={18} />
                  <span style={{ fontSize: 12, color: "var(--text2)", fontWeight: 700 }}>{base}/USDT</span>
                </div>
                <div style={{ fontSize: 16, fontWeight: 700, margin: "3px 0" }}>{d?.error ? "—" : fmtPrice(d?.price)}</div>
                <div style={{ fontSize: 12, fontWeight: 700, color: !d || d.error ? "var(--text4)" : up ? "#00e08a" : "#ff4d6d" }}>
                  {d && !d.error ? `${up ? "+" : ""}${d.change.toFixed(2)}%` : ""}
                </div>
              </div>
            );
          })}
        </div>

        {/* Seçili coin: grafik + sinyal kutusu (ortak bileşen) */}
        <CoinDetail sel={sel} selected={selected} interval={interval} setIntervalSel={setIntervalSel} cap={cap} setCap={setCap} riskP={riskP} setRiskP={setRiskP} draftStatus={draftStatus} />

        {/* Trend coinler — en altta, keşif amaçlı */}
        <TrendCoins onAddCoin={addSymbol} watch={watch} />
          </>)}

          {/* ===== İZLEME SEKMESİ ===== */}
          {tab === "piyasa" && subtab === "izleme" && (<>
        {/* İzleme listesi */}
        <div style={S.card}>
          <div style={S.cardHead}>İZLEME LİSTESİ ({watch.length})</div>
          <div style={S.filterBar}>
            <span style={S.filterLabel}>Sırala:</span>
            {[["default","Varsayılan"],["strong","En güçlü"],["alpha","A-Z"]].map(([v,l]) => (
              <button key={v} className="chip" onClick={() => setSortMode(v)}
                style={{ ...S.filterChip, borderColor: sortMode === v ? "#5b8def" : "var(--border2)", color: sortMode === v ? "#5b8def" : "var(--text2)" }}>{l}</button>
            ))}
          </div>
          <div style={S.filterBar}>
            <span style={S.filterLabel}>Filtre:</span>
            {[["all","Hepsi"],["buy","AL"],["sell","SAT"],["strong","Güçlü"]].map(([v,l]) => {
              const col = v === "buy" ? "#00e08a" : v === "sell" ? "#ff4d6d" : "#f0c040";
              return (<button key={v} className="chip" onClick={() => setFilterMode(v)}
                style={{ ...S.filterChip, borderColor: filterMode === v ? col : "var(--border2)", color: filterMode === v ? col : "var(--text2)" }}>{l}</button>);
            })}
          </div>
          {watch.length === 0 && <div style={S.muted}>Aşağıdan coin ekle.</div>}
          {watch.length > 0 && displayList.length === 0 && <div style={S.muted}>Bu filtreye uyan coin yok.</div>}
          {displayList.map(({ base, d }) => (
            <div key={base} className="row" style={S.lrow} onClick={() => { setSelected(base); setChartCoin(base); }}>
              <div style={{ flex: "0 0 84px", fontWeight: 700, color: selected === base ? "#5b8def" : "var(--text0)", display: "flex", alignItems: "center", gap: 7 }}>
                <CoinLogo base={base} size={20} />{base}
              </div>
              <div style={{ flex: 1, color: "var(--text1)" }}>{d?.error ? "—" : fmtPrice(d?.price)}</div>
              <div style={{ flex: "0 0 60px", textAlign: "right", color: !d || d.error ? "var(--text4)" : d.change >= 0 ? "#00e08a" : "#ff4d6d" }}>
                {d && !d.error ? `${d.change >= 0 ? "+" : ""}${d.change.toFixed(2)}%` : ""}
              </div>
              <div style={{ flex: "0 0 54px", textAlign: "right" }}>
                {d?.sig && <span style={{ ...S.badge, color: TONE[d.sig.tone], borderColor: TONE[d.sig.tone] }}>{d.sig.verdict}</span>}
              </div>
              <button onClick={(e) => { e.stopPropagation(); remove(base); }} style={S.removeBtn} className="chip">✕</button>
            </div>
          ))}
        </div>

        {/* Coin ekle */}
        <div style={S.card}>
          <div style={S.cardHead}>COIN ARA VE EKLE (Binance · MEXC · Gate · Bybit)</div>
          <div style={{ display: "flex", gap: 8 }}>
            <input value={search} onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && tryAdd()}
              placeholder="Coin sembolü yaz (örn. WIF, PEPE)…" style={{ ...S.input, marginBottom: 0, flex: 1 }} />
            <button className="chip" onClick={tryAdd} disabled={adding} style={{ ...S.addBtn, opacity: adding ? 0.6 : 1 }}>
              {adding ? "…" : "+ Ekle"}
            </button>
          </div>
          {addMsg && <div style={{ ...S.muted, marginTop: 8 }}>{addMsg}</div>}
        </div>
        <AlarmPanel alarms={alarms} setAlarms={setAlarms} watch={watch} form={alarmForm} />
          </>)}

          {/* ===== PORTFÖY SEKMESİ ===== */}
          {tab === "portfoy" && tx && (
            <Portfolio tx={tx} setTx={change => save("tx", change)} rates={rates} cur={cur} setCur={setCur}
              writable={() => sync.current.tx?.writable()} fMsg={tradeMessage} setFMsg={setTradeMessage}
              retry={retry} session={session} busy={tradeBusy} setBusy={setTradeBusy} />
          )}

          {/* ===== HABERLER SEKMESİ ===== */}
          {tab === "piyasa" && subtab === "coinler" && (<>
        <AllCoins onOpenChart={(c) => setChartCoin(c)} onAddCoin={addSymbol} watch={watch} />
          </>)}

          {tab === "piyasa" && subtab === "haberler" && (<>
        <NewsTab watch={watch} />
          </>)}

          {/* ===== ARAÇLAR SEKMESİ ===== */}
          {tab === "araclar" && subtab === "tarayici" && (<>
        <RiskScanner />
          </>)}
          {tab === "araclar" && subtab === "hesap" && (<>
        <RiskCalc />
          </>)}
          {tab === "araclar" && subtab === "gunluk" && (<>
        <SignalJournal user={user} view={journalView} />
          </>)}
          {tab === "araclar" && subtab === "backtest" && (<>
        <BacktestPanel />
          </>)}
          {tab === "araclar" && subtab === "stratejiler" && (<>
        <StrategyLibrary />
          </>)}
          {tab === "araclar" && subtab === "kaldirac" && (<>
        <LeverageSim />
          </>)}

          {/* ===== AYARLAR SEKMESİ ===== */}
          {tab === "ayarlar" && (<>
        {/* Hesap ve bildirim tercihleri */}
        <div style={S.card}>
          <div style={S.cardHead}>HESAP VE BİLDİRİM</div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--border1)" }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>Sesli uyarı</div>
              <div style={{ fontSize: 11, color: "var(--text3)", marginTop: 2 }}>Sinyal değiştiğinde tarayıcıda kısa bip sesi çalar</div>
            </div>
            <button className="chip" onClick={() => setSoundOn((v) => !v)}
              style={{ ...S.filterChip, borderColor: soundOn ? "#00e08a" : "var(--border2)", color: soundOn ? "#00e08a" : "var(--text3)", minWidth: 64 }}>
              {soundOn ? "Açık" : "Kapalı"}
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid var(--border1)" }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>Telegram bildirim modu</div>
              <div style={{ fontSize: 11, color: "var(--text3)", marginTop: 2 }}>
                Kaliteli: sadece güçlü + hacim teyitli sinyaller (önerilen). Tümü: her AL/SAT geçişi — daha çok mesaj, daha çok gürültü.
              </div>
            </div>
            <button className="chip" onClick={() => setNotifyAll(!notifyAll)}
              style={{ ...S.filterChip, borderColor: notifyAll ? "#f0c040" : "#00e08a", color: notifyAll ? "#f0c040" : "#00e08a", minWidth: 74 }}>
              {notifyAll ? "Tümü" : "Kaliteli"}
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0 2px" }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>Oturum</div>
              <div style={{ fontSize: 11, color: "var(--text3)", marginTop: 2 }}>{user && user.email ? user.email : "Giriş yapıldı"}</div>
            </div>
            <button className="chip" onClick={logout}
              style={{ ...S.filterChip, borderColor: "#ff4d6d", color: "#ff4d6d" }}>
              ⎋ Çıkış yap
            </button>
          </div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0 2px", borderTop: "1px solid var(--border1)", marginTop: 8 }}>
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 600 }}>Tanıtım turu</div>
              <div style={{ fontSize: 11, color: "var(--text3)", marginTop: 2 }}>Uygulamanın nasıl kullanılacağını 3 adımda anlatır</div>
            </div>
            <button className="chip" onClick={() => setShowOnboard(true)}
              style={{ ...S.filterChip, borderColor: "#5b8def", color: "#5b8def" }}>Tekrar göster</button>
          </div>
        </div>

        <TelegramSetup />

        <AISetup />

        <div style={S.disclaimer}>
          Bu araç teknik göstergeleri (RSI, EMA, MACD, Bollinger) birleştirir; güven skoru, zaman
          uyumu, stop-loss ve hedefler oynaklığa dayalı hesaplardır — geleceğin garantisi değildir.
          Veriler Binance, MEXC, Gate.io ve Bybit'in halka açık fiyatlarındandır. Sinyaller yanılabilir,
          bu bir yatırım tavsiyesi değildir. Küçük/düşük hacimli coinlerde göstergeler güvenilmezdir.
          Kararı ve işlemi sen kendi hesabında verirsin; risk yönetimi belirleyicidir.
        </div>
          </>)}
          </div>{/* content */}
        </div>{/* layout */}

        {/* Alt menü (telefon) */}
        <nav className="bottomnav">
          {TABS.map((t) => (
            <button key={t.id} className="navbtn" onClick={() => setTab(t.id)}
              style={tab === t.id ? { color: "#5b8def" } : {}}>
              <span className="ico">{t.icon}</span>{t.label}
            </button>
          ))}
        </nav>
      </div>
    </div>
  );
}

const S = {
  page: { minHeight: "100vh", width: "100%", background: "radial-gradient(circle at 50% 0%, var(--bg2) 0%, var(--bg0) 55%)",
    color: "var(--text0)", fontFamily: "'SF Mono','Menlo','Consolas',monospace", padding: "20px 16px", boxSizing: "border-box" },
  shell: { margin: "0 auto", width: "100%" },
  header: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 },
  kicker: { fontSize: 9, letterSpacing: 2, color: "#5b8def", marginBottom: 2 },
  title: { fontSize: 20, fontWeight: 700, margin: 0, letterSpacing: -0.5, color: "var(--text0)" },
  liveBox: { display: "flex", alignItems: "center", gap: 8 },
  chipSm: { background: "var(--bg2)", border: "1px solid var(--border2)", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 600 },
  strip: { minWidth: 130, background: "linear-gradient(180deg,var(--bg2),var(--bg1))", border: "1px solid var(--border1)",
    borderRadius: 12, padding: "12px 14px", flexShrink: 0 },
  card: { background: "linear-gradient(180deg,var(--bg2),var(--bg1))", border: "1px solid var(--border1)", borderRadius: 16, padding: 16, marginBottom: 14 },
  cardHead: { fontSize: 10, letterSpacing: 1.5, color: "var(--text3)", marginBottom: 10 },
  moGrid: { display: "flex", flexWrap: "wrap", gap: 12 },
  moCell: { flex: "1 1 140px", background: "var(--bg1)", border: "1px solid var(--border1)", borderRadius: 10, padding: "12px 14px" },
  moKey: { fontSize: 10.5, color: "var(--text3)", marginBottom: 6, letterSpacing: 0.3 },
  moBarTrack: { height: 5, background: "var(--border1)", borderRadius: 3, marginTop: 7, overflow: "hidden" },
  moBarFill: { height: "100%", borderRadius: 3, transition: "width .4s ease" },
  moLoad: { fontSize: 18, color: "var(--border3)" },
  trendChip: { fontSize: 11.5, fontWeight: 700, color: "#f0a030", background: "rgba(240,160,48,0.1)",
    border: "1px solid rgba(240,160,48,0.3)", borderRadius: 6, padding: "3px 9px" },
  riskStats: { display: "flex", flexWrap: "wrap", gap: 8 },
  riskStat: { flex: "1 1 100px", background: "var(--bg1)", border: "1px solid var(--border1)", borderRadius: 8, padding: "8px 11px" },
  riskStatKey: { display: "block", fontSize: 10, color: "var(--text3)", marginBottom: 3 },
  riskStatVal: { fontSize: 14, fontWeight: 700 },
  selHead: { display: "flex", justifyContent: "space-between", alignItems: "flex-start" },
  exTag: { fontSize: 9.5, fontWeight: 700, border: "1px solid", borderRadius: 5, padding: "1px 6px", marginLeft: 8, letterSpacing: 0.5 },
  chartLabel: { fontSize: 10, marginBottom: 4 },
  subLabel: { fontSize: 10, color: "var(--text3)", margin: "10px 0 2px", letterSpacing: 1 },
  signalBox: { border: "2px solid", borderRadius: 14, padding: 16, marginTop: 16, background: "var(--bg1)" },
  signalTop: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 14 },
  barTrack: { height: 8, background: "var(--border1)", borderRadius: 4, overflow: "hidden", marginBottom: 4 },
  barFill: { height: "100%", borderRadius: 4, transition: "width .4s ease" },
  signalIcon: { width: 40, height: 40, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: 20, color: "var(--bg1)", fontWeight: 900 },
  tpGrid: { display: "flex", flexWrap: "wrap", gap: 8, padding: "12px 0", borderTop: "1px solid var(--border1)", borderBottom: "1px solid var(--border1)" },
  tpCell: { flex: "1 1 80px", textAlign: "center" },
  tpKey: { fontSize: 9.5, color: "var(--text3)", marginBottom: 3, letterSpacing: 0.5 },
  tpVal: { fontSize: 13, fontWeight: 700 },
  reasonsTitle: { fontSize: 11, color: "var(--text2)", margin: "14px 0 8px", fontWeight: 700 },
  reasonsGrid: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 14px" },
  reasonItem: { fontSize: 12, color: "var(--text1)" },
  signalNote: { fontSize: 10.5, color: "var(--text4)", marginTop: 12, lineHeight: 1.5, fontFamily: "system-ui,sans-serif" },
  newsCard: { background: "var(--bg1)", border: "1px solid var(--border1)", borderRadius: 10, padding: "12px 14px", marginBottom: 10 },
  pfRow: { display: "flex", alignItems: "center", gap: 10, padding: "10px 8px", borderBottom: "1px solid var(--border0)" },
  filterBar: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 8 },
  filterLabel: { fontSize: 11, color: "var(--text4)", minWidth: 42 },
  filterChip: { background: "var(--bg2)", border: "1px solid var(--border2)", borderRadius: 7, padding: "4px 11px", fontSize: 11.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" },
  lrow: { display: "flex", alignItems: "center", padding: "11px 8px", borderRadius: 8, fontSize: 14, gap: 4, cursor: "pointer" },
  badge: { fontSize: 11, fontWeight: 800, letterSpacing: 1, border: "1px solid", borderRadius: 6, padding: "2px 8px" },
  removeBtn: { flex: "0 0 auto", background: "rgba(255,77,109,0.10)", border: "1px solid #ff4d6d", color: "#ff4d6d",
    borderRadius: 7, padding: "5px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer", marginLeft: 8 },
  addBtn: { background: "rgba(0,224,138,0.12)", border: "1px solid #00e08a", color: "#00e08a", borderRadius: 8,
    padding: "0 16px", fontSize: 13, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" },
  input: { width: "100%", boxSizing: "border-box", background: "var(--bg1)", border: "1px solid var(--border2)", borderRadius: 8,
    padding: "10px 12px", color: "var(--text0)", fontSize: 13, marginBottom: 12 },
  muted: { color: "var(--text3)", fontSize: 12.5, lineHeight: 1.5 },
  disclaimer: { marginTop: 14, fontSize: 11, lineHeight: 1.6, color: "var(--text4)", fontFamily: "system-ui,sans-serif" },
};
const RS = {
  row: { display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 12 },
  label: { fontSize: 11, color: "var(--text3)", marginBottom: 4 },
  input: { width: "100%", boxSizing: "border-box", background: "var(--bg1)", border: "1px solid var(--border2)", borderRadius: 8, padding: "9px 11px", color: "var(--text0)", fontSize: 14 },
  results: { background: "var(--bg1)", borderRadius: 10, padding: "8px 14px", marginTop: 4 },
  resRow: { display: "flex", justifyContent: "space-between", padding: "7px 0", borderBottom: "1px solid var(--border0)", fontSize: 13.5 },
  resKey: { color: "var(--text2)" }, resVal: { fontWeight: 700, color: "var(--text0)" },
  hint: { fontSize: 11, lineHeight: 1.6, color: "var(--text4)", marginTop: 12, fontFamily: "system-ui,sans-serif" },
};
