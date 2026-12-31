# Firestore emülatörü testleri (T-0052)
Varsayılan `npm test` bunları çalıştırmaz. Emülatörü yalnız koordinatör başlatır (AGENTS.md madde 5), proje adı `demo-kripto`.
`firebase` kurulu, `"type": "module"` olan bir klasörde (`src/journal.js` iki üst klasörde olmalı):

    EMU_PORT=8285 node --require ./test/emulator/engel.cjs --test test/emulator/*.test.js

`engel.cjs` 127.0.0.1:EMU_PORT dışındaki her bağlantıyı reddeder; yüklü değilse testler başlamaz.
Testler yayındaki gibi Firebase'in tarayıcı yapısını kullanır; `YAPI=node` ile gRPC yapısı da denenir. `ag.js` ağı keser.
`eski-kod.js`, main dalındaki eski günlük kodunun aynen kopyasıdır; yalnız önce/sonra karşılaştırması içindir.
