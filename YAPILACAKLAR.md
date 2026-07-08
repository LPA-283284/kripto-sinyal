# PROFESYONEL RİSK ASİSTANI — YOL HARİTASI
(Bu dosyayı GitHub deposunun ana dizinine koy. Claude'a döndüğünde bu dosyayı
ve güncel kripto-sinyal-pro.jsx'i yapıştır — kaldığı yerden devam eder.)

## DURUM (04.07.2026 itibarıyla)
Tamamlananlar: sinyal motoru v2 (filtreli) · backtest (ücret+kayma) ·
sinyal günlüğü + 7/24 sunucu karnesi (worker kuruldu) · 4 strateji + kütüphane ·
destek/direnç + Fibonacci çakışması · fiyat alarmları · pozisyon hesabı (sinyale
gömülü) · CoinStats tarzı portföy (ücret/fee dahil, gerçekleşen kâr, CSV) ·
onboarding · sentez şeridi · durum göstergesi · kural sürümü damgası ·
güven/rejim/coin/dilim bazlı karne kırılımları · global para birimi (USD/TRY/GBP) ·
Telegram bildirim modu (Kaliteli/Tümü)

## 60 GÜNLÜK KANIT DÖNEMİ (şimdi → ~Eylül)
- [ ] Haftada bir Performans sekmesine bak — DOKUNMA, sadece izle
- [ ] Karar eşiği: 30-50 çözülmüş kayıt + %50+ isabet + pozitif ort. R
      görülmeden GERÇEK PARA YOK
- [ ] ~Eylül: Performans → GÜVEN BAZLI kırılıma bak.
      Orta sinyaller para ediyorsa → görünür "sinyal eşiği" anahtarı eklenir.
      Etmiyorsa → anahtar hiç yapılmaz, tartışma veriyle kapanır.

## SIRADAKİ ÖZELLİKLER (kanıt döneminden sonra, öncelik sırasıyla)
1. Portföy dağılım grafiği (hangi coin %kaç — risk yoğunlaşması)
2. Portföy grafiğinde 24S/1H/1A/Tümü zaman seçici
3. CSV İÇE aktarma (dışa aktarma var) + işlem düzenleme/not alanı
4. Çoklu portföy (uzun vade / deneme ayrımı)
5. 100+ çözülmüş kayıttan SONRA: dinamik sinyal ağırlıkları
   (daha erken yapılırsa overfitting — kesin bekle)

## AYRI PROJE FİKRİ
- Hisse senedi versiyonu (motor %70 taşınır; iş = veri kaynağı + piyasa
  saatleri; borsa seçimi: ABD kolay / Londra orta / BIST zor)

## BİLİNÇLİ YAPILMAYACAKLAR
- Borsa API bağlantısı / otomatik işlem (güvenlik + kontrol riski)
- Earn / swap / kart / NFT (amaç değil)
- Koruma filtrelerini kapatan "ham mod" (emniyet kemeri anahtara konmaz)
- Gösterge eklemeye devam (gösterge enflasyonu — mevcut set sınırda)

## TEKNİK NOTLAR
- Kural sürümü: v2 (kural değişirse artır — karneler karışmasın)
- Worker: kripto-karne (Cloudflare, cron 0 * * * *, KV: KARNE→karne-kv)
- Firestore kuralı: users/{uid}/data/{docId} — yeni doküman eklersen
  bu desene uyduğu sürece kural değişikliği gerekmez
- Tasarım değişikliği: TASARIM-BRIEF.md + TASARIM-KATMANI.js paketiyle,
  mantığa dokundurtmadan
