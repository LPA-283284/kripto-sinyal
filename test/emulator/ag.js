// Test ağı anahtarı. engel.cjs'in üstüne kurulur, onu gevşetmez.
// "acik": normal, "red": bağlantı anında reddedilir, "kara": paketler yutulur (cevap da hata da gelmez).
import net from "node:net";
import http from "node:http";
import { EventEmitter } from "node:events";

let kip = "acik";
const olay = new EventEmitter().setMaxListeners(0);
const soketler = new Set();
const asil = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) {
  if (kip !== "acik") this.connecting = true; // bağlanmış sanılmasın
  if (kip === "red") {
    setTimeout(() => this.destroy(Object.assign(new Error("test: ağ kesik"), { code: "ECONNREFUSED" })), 5);
    return this;
  }
  soketler.add(this);
  this.once("close", () => soketler.delete(this));
  return kip === "kara" ? this : asil.apply(this, a);
};

export function ag(yeni) {
  kip = yeni;
  olay.emit("kip");
  for (const s of soketler) s.destroy();
}

// Tarayıcı yapısı XMLHttpRequest ister; Node'da yok. "kara" kipinde istek asılı kalır,
// süre sınırını (varsa) Firebase'in kendisi uygular.
export class XHR {
  constructor() { this.readyState = 0; this.status = 0; this.statusText = ""; this.responseText = ""; this.basliklar = {}; }
  get response() { return this.responseText; }
  open(yontem, url) { this.yontem = yontem; this.url = url; this.durum(1); }
  setRequestHeader(k, v) { this.basliklar[k] = v; }
  durum(n) { this.readyState = n; this.onreadystatechange?.(); }
  bitir() { if (this.bitti) return; this.bitti = true; olay.off("kip", this.kes); this.durum(4); this.onloadend?.(); }
  hata() { if (this.bitti) return; this.status = 0; this.istek?.destroy(); this.bitir(); }
  send(govde) {
    XHR.sayac++;
    this.kes = () => { if (kip === "red") this.hata(); };
    olay.on("kip", this.kes);
    if (kip === "red") { setImmediate(() => this.hata()); return; }
    if (kip === "kara") return;
    this.istek = http.request(this.url, { method: this.yontem, headers: this.basliklar, agent: false }, r => {
      this.status = r.statusCode; this.statusText = r.statusMessage; this.cevap = r.headers;
      this.durum(2);
      r.setEncoding("utf8");
      r.on("data", d => { if (!this.bitti && kip !== "kara") { this.responseText += d; this.durum(3); } });
      r.on("end", () => { if (kip !== "kara") this.bitir(); });
      r.on("error", () => { if (kip !== "kara") this.hata(); });
    });
    this.istek.on("error", () => { if (kip !== "kara") this.hata(); });
    this.istek.end(govde ?? undefined);
  }
  abort() { this.bitti = true; olay.off("kip", this.kes); this.istek?.destroy(); }
  getResponseHeader(k) { return this.cevap?.[k.toLowerCase()] ?? null; }
  getAllResponseHeaders() { return Object.entries(this.cevap ?? {}).map(([k, v]) => `${k}: ${v}`).join("\r\n"); }
}
XHR.sayac = 0;
