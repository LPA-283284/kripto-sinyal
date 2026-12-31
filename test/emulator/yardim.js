import net from "node:net";
import { XHR } from "./ag.js";
import { createJournal } from "../../src/journal.js";

const PORT = Number(process.env.EMU_PORT);
// Engel yüklü değilse hiçbir test başlamasın.
let engelVar = false;
try { net.connect(1, "127.0.0.1").on("error", () => {}); } catch (e) { engelVar = /Ag kapali/.test(e.message); }
if (!engelVar || !PORT) throw new Error("engel.cjs yüklü değil veya EMU_PORT yok, testler çalıştırılmaz");

const { initializeApp } = await import("firebase/app");
// Yayındaki uygulama tarayıcı yapısını kullanır, varsayılan odur. YAPI=node ise gRPC yapısı.
const node = process.env.YAPI === "node";
if (!node) globalThis.XMLHttpRequest = XHR;
export const F = await import(node ? "firebase/firestore"
  : new URL("./index.esm.js", import.meta.resolve("@firebase/firestore")).href);
F.setLogLevel("silent");
console.warn = () => {};

let sira = 0;
export const bekle = ms => new Promise(r => setTimeout(r, ms));
export const yeniUid = () => `u${Date.now()}-${process.pid}-${++sira}`;
export const sinyal = (base, ek) => ({ base, iv: "1h", verdict: "AL", price: 100, stop: 90, tp1: 110, ...ek });
export const kayit = (base, ek) => ({ ...sinyal(base), id: `eski-${base}`, time: Math.floor(Date.now() / 1000) - 7200,
  regime: "?", conf: "?", rule: "v2", status: "bekliyor", resultPct: null, resolvedAt: null, ...ek });
export const cevap = mumlar => ({ ok: true, status: 200, json: async () => mumlar });
export const TP = [[Date.now(), 0, 111, 95, 103]];

export function depo(ilk = []) {
  const m = new Map(ilk);
  return { m, get length() { return m.size; }, key: i => [...m.keys()][i] ?? null,
    getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); }, removeItem: k => { m.delete(k); } };
}
// Ayrı cihaz = ayrı uygulama, ayrı bağlantı, ayrı önbellek. Bağlama biçimi App.jsx ile aynı.
export function cihaz({ storage = depo(), ...ek } = {}) {
  const db = F.getFirestore(initializeApp({ projectId: "demo-kripto", apiKey: "sahte" }, "c" + ++sira));
  F.connectFirestoreEmulator(db, "127.0.0.1", PORT);
  const ref = uid => F.doc(db, "users", uid, "data", "journal");
  const j = createJournal({ runTransaction: fn => F.runTransaction(db, fn), getDoc: F.getDocFromServer, ref,
    fetch: async () => { throw new Error("sahte fiyat verilmedi"); }, now: Date.now, rule: "v2", storage, ...ek });
  return { db, ref, j, storage };
}
export function izle(j, uid) {
  const g = { son: null, hepsi: [] };
  j.subscribe(uid, v => { g.son = v; g.hepsi.push(v); });
  return g;
}
const okuyucu = cihaz();
// Ağ yeni açıldıysa okuyucunun ilk okuması düşebilir; bu testin okuyucusudur, sınanan kod değil.
export async function sunucu(uid) {
  for (let i = 0; ; i++) {
    try { return (await F.getDocFromServer(okuyucu.ref(uid))).data(); }
    catch (e) { if (i === 20) throw e; await bekle(250); }
  }
}
export const ek = (uid, veri) => F.setDoc(okuyucu.ref(uid), veri);
export const adlar = d => d.items.map(i => i.base).sort();
export async function sure(p) {
  const t = Date.now();
  const r = await p.then(deger => ({ deger }), hata => ({ hata }));
  return { ...r, ms: Date.now() - t };
}
export const icinde = (p, ms) => Promise.race([p.then(() => true), bekle(ms).then(() => false)]);
export async function bosalt(c, uid, tur = 10) {
  for (let i = 1; i <= tur; i++) if ((await c.j.retry(uid)) !== false) return i; // kuyruk boşsa undefined
  return Infinity;
}
