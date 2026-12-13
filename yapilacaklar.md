# YAPILACAKLAR — AoH3 Cloud Emulator

Bu dosya, projeyi **kendi bilgisayarında** çalıştırmak ve gerçek Age of History 3 APK'sıyla doğrulamak için yapman gerekenleri sırayla anlatır.

---

## 0. Dürüst durum özeti (önce bunu oku)

| Parça | Durum |
|---|---|
| Web arayüzü (Faz 1) | Yazıldı, gerçek tarayıcıda (Chromium) test edildi |
| Node.js sunucu, oturum, kimlik doğrulama, limitler (Faz 2) | Yazıldı, 55 otomatik test geçiyor |
| APK yükleme + doğrulama + uyumluluk raporu (Faz 3) | Yazıldı, otomatik testli (ZIP okuma, aapt2 ayrıştırma, kötü niyetli isim koruması) |
| Android Emulator + ADB entegrasyonu (Faz 4) | Yazıldı; **sahte** `adb`/`emulator`/`avdmanager` betikleriyle komut sırası, hata eşleme ve temizlik test edildi |
| Ekran akışı (Faz 5) ve fare/dokunma/klavye (Faz 6) | Yazıldı; sahte araçlarla uçtan uca (tarayıcı → sunucu → "adb") test edildi |
| **Gerçek Android + gerçek AoH3** (Faz 7) | **HİÇ ÇALIŞTIRILMADI.** Geliştirme ortamında KVM, Android SDK ve ağ yoktu. |

**Yani:** kod tam, ama "gerçekten oynanıyor" demek için aşağıdaki adımları **senin** makinende çalıştırman gerekiyor. İlk denemede küçük ayarlar (ARM çevirisi, ekran yönü, hız) gerekebilir; bunlar için 5. bölümdeki tabloya bak.

Ayrıca: gerçek Express paketi geliştirme ortamında kurulamadığı için sunucu, Express'in yerine geçen geçici bir taklitle çalıştırıldı. `npm install` sonrası `npm test` ve `npm start` ile ilk kontrol sende yapılacak.

---

## 1. Gereksinimler

- **Bilgisayar:** 64-bit CPU, **donanım sanallaştırma açık** (BIOS'ta Intel VT-x / AMD-V / SVM), en az 8 GB RAM (emülatöre 2 GB + sistem), ~10 GB boş disk.
- **İşletim sistemi:** Linux en kolayı (KVM). Windows/macOS de olur (WHPX / Hypervisor.framework), ama `npm run check-env` sanallaştırmayı bu sistemlerde otomatik denetlemez; elle doğrula (aşağıda).
- **Node.js ≥ 20.12** (`node -v`). **Java 17+** (`java -version`; Android komut satırı araçları için).
- **Yasal APK:** Age of History 3'ün sahip olduğun / kullanma hakkın olan APK dosyası. Projede oyun dosyası **yok**.

> Ücretsiz bulut barındırma (Vercel, GitHub Pages) emülatörü çalıştıramaz. Sıfır bütçeli yol: sunucu + emülatör **kendi bilgisayarında**, tarayıcı aynı bilgisayardan ya da aynı ağdaki telefondan.

---

## 2. Kurulum (sırayla)

### 2.1 Projeyi aç ve test et
```bash
unzip AoH3-Cloud-Emulator-complete.zip
cd aoh3-cloud-emulator
npm run install:all      # express ve ws paketlerini kurar
npm test                 # 55 test geçmeli
```
`npm test` hata verirse **dur**, çıktıyı not et (bölüm 8).

### 2.2 Sanallaştırma (Linux)
```bash
sudo apt install qemu-kvm cpu-checker
sudo adduser "$USER" kvm      # sonra oturumu kapat-aç
kvm-ok                        # "KVM acceleration can be used" yazmalı
ls -l /dev/kvm                # var olmalı
```
Windows: "Windows Hypervisor Platform" özelliğini aç. macOS: ek işlem yok. Bu sistemlerde emülatör kurulunca `emulator -accel-check` ile doğrula.

### 2.3 Android SDK
Ayrıntılı komutlar: `docs/ANDROID_SDK_SETUP.md`. Özet:
```bash
export ANDROID_SDK_ROOT="$HOME/Android/Sdk"
# developer.android.com/studio → "Command line tools only" indir, aç, cmdline-tools/latest altına koy
yes | sdkmanager --licenses
sdkmanager "platform-tools" "emulator" "build-tools;34.0.0" "platforms;android-30" \
           "system-images;android-30;google_apis;x86_64"
```
Sürümler `config/emulator.json` ile uyumlu olmalı (varsayılan: API 30, x86_64, Google APIs).

### 2.4 Ortam dosyası ve denetim
```bash
cp .env.example .env
# .env içinde en az şunu doldur:
#   ANDROID_SDK_ROOT=/home/KULLANICI/Android/Sdk
npm run check-env
```
Çıktıdaki **her satır `OK` olmalı** (macOS/Windows'ta sanallaştırma satırı `~` olabilir). `MISS` görürsen yanındaki ipucunu uygula.

### 2.5 Çalıştır
```bash
npm start
# tarayıcıda: http://127.0.0.1:3000
```
Sayfada **Connection: Connected** ve **Emulator: Ready** görmelisin. "Unavailable" ise "Server status → Environment checks" kutusu eksik şeyi söyler.

---

## 3. İlk gerçek deneme (Faz 7 kontrol listesi)

Aşağıdakileri sırayla işaretle. Takıldığın ilk maddede dur ve 5. bölüme bak.

- [ ] `npm run check-env` hepsi OK
- [ ] Sayfa açıldı, Emulator: **Ready**
- [ ] AoH3 `.apk` dosyasını yükledim → yeşil/mavi mesajda **paket adı** ve sürüm göründü
- [ ] Mesajda "ARM native libraries" uyarısı var mı? (AoH3 büyük olasılıkla ARM kütüphaneleri içerir; uyarı normal olabilir)
- [ ] **Start Game** → durum sırasıyla *Booting → Installing → Launching → Running* oldu (ilk açılış 1–4 dk sürebilir)
- [ ] Oyun ekranı tarayıcıda göründü (siyah/boş değil)
- [ ] Fare tıklaması oyunda tıklama olarak çalışıyor (menü düğmesine tıkla)
- [ ] Sürükleme (haritayı kaydırma) çalışıyor
- [ ] **Back** düğmesi Android geri tuşu gibi davranıyor
- [ ] **Fullscreen** çalışıyor (telefonda da dene)
- [ ] **Stop** emülatörü kapattı (`ps aux | grep emulator` boş)
- [ ] Sekmeyi kapatıp 20 dk bekleyince oturum otomatik bitti ve yüklenen APK silindi

Sonucu `docs/TEST-REPORT.md` diye kendin not et (boot süresi, FPS hissi, sorunlar).

Telefondan oynamak için (aynı Wi-Fi):
```bash
# .env
HOST=0.0.0.0
ACCESS_CODE=guclu-bir-kod
SESSION_SECRET=<node -e "console.log(require('crypto').randomBytes(32).toString('hex'))">
```
Telefonda: `http://<bilgisayarın-IP'si>:3000`. **ACCESS_CODE olmadan 0.0.0.0'a açma.**

---

## 4. GitHub'a yükleme

```bash
npm --prefix backend install        # package-lock.json oluşur (commit'le)
git init -b main && git add . && git commit -m "AoH3 Cloud Emulator"
git remote add origin https://github.com/KULLANICI/aoh3-cloud-emulator.git
git push -u origin main
```
`.gitignore` `.env` ve `*.apk` dosyalarını zaten dışarıda tutar. **Hiçbir zaman APK veya `.env` commit'leme.**

Ön yüzü GitHub Pages / Vercel'e koymak istersen (sunucu yine senin bilgisayarında kalır): `docs/DEPLOYMENT.md`. Önemli: Pages **https** olduğu için sunucuya da https/wss ile erişilmeli (tünel hizmeti gerekir; ücretsiz kullanım koşullarını kontrol et) ve `ALLOWED_ORIGINS` ayarlanmalı.

---

## 5. Sorun giderme tablosu

| Belirti | Olası neden | Ne yapmalı |
|---|---|---|
| Emulator: Unavailable | SDK/KVM eksik | `npm run check-env`, ipucunu uygula |
| `/dev/kvm does not exist` | BIOS'ta sanallaştırma kapalı veya sanal makinede çalışıyorsun | BIOS'tan aç; VM içindeyse iç içe sanallaştırma gerekir |
| `Install … INSTALL_FAILED_NO_MATCHING_ABIS` | AoH3 yalnızca ARM kütüphanesi içeriyor, x86_64 emülatör çalıştıramıyor | Android 11+ x86_64 Google imajı ARM çevirisi içerir (varsayılan API 30); olmadıysa `config/emulator.json` içinde `apiLevel`/`systemImage` değerini daha yeni bir imajla değiştirip `sdkmanager` ile kur, ya da arm64 (Apple Silicon) ana makine kullan |
| `INSTALL_FAILED_OLDER_SDK` | Oyun daha yeni Android istiyor | Daha yeni sistem imajı kur, `config/emulator.json` güncelle |
| "emulator stopped during startup" | KVM erişimi yok / bellek yetersiz | `kvm` grubu, `ramMb` düşür, `server` logunu oku |
| "did not finish booting in time" | Yavaş makine | `config/emulator.json` → `timeouts.bootSec` artır |
| Oyun açılıyor ama hemen kapanıyor ("no process appeared") | Oyun çöktü; Play Services/ARM çevirisi sorunu olabilir | Çalışan emülatörde `adb logcat` bak (bölüm 8) |
| Ekran dikey/ters görünüyor | Oyun yönü zorlamıyor | AVD yatay (1280×720) ayarlı; gerekirse `adb -P 5038 -s emulator-5554 shell settings put system user_rotation 1` |
| Görüntü akıcı değil (~5 kare/sn) | Akış PNG'lerle yapılıyor (basit yöntem) | `.env` → `STREAM_MAX_FPS=8`; kalıcı çözüm: H.264/WebRTC (bölüm 7) |
| Sürükleme parmağı canlı takip etmiyor | Hareket bırakınca tek swipe olarak gönderiliyor | Bilinen sınır (bölüm 6); çözüm bölüm 7 |
| Tıklama yanlış yere gidiyor | Ekran boyutu/döndürme uyuşmazlığı | Fullscreen/Settings → ölçekleme "Fit"; sorun sürerse log + ekran görüntüsü ile bildir |
| Port çakışması | 5038 / 5554 kullanımda | `.env` → `ADB_SERVER_PORT`, `EMULATOR_BASE_PORT` |
| Her başlatışta oyun kaydı sıfırlanıyor | Emülatör `-read-only -no-snapshot` ile açılıyor | Bilinen davranış (bölüm 6) |

---

## 6. Bilinen sınırlamalar (bilerek yapılanlar)

1. **Akış WebRTC değil, WebSocket üzerinden PNG kareleri.** Projenin ilk hedefi WebRTC idi; Node.js'te sorunsuz, ek bağımlılıksız WebRTC video yayını kurulamadığı için her tarayıcıda çalışan basit yöntem seçildi. Gecikme ve bant genişliği WebRTC'den kötüdür; 1280×720'de tipik olarak birkaç kare/sn beklenir (strateji oyunu için çoğu zaman yeterli, ama doğrulanmadı).
2. **Giriş:** tek parmak; dokunma/uzun basma/sürükleme, bırakma anında `adb shell input` ile üretilir. Çoklu dokunma (pinch zoom) yok. Klavye: harf/rakam, Enter, Backspace, ok tuşları; Back/Home için **Back** düğmesi.
3. **Oyun verisi kalıcı değil:** her oturumda temiz emülatör (`-read-only`, `-no-snapshot`), oturum bitince APK ve veriler silinir.
4. Bellekte tutulan oturum/limit durumu: sunucuyu yeniden başlatınca sıfırlanır; tek süreç için tasarlandı.
5. `ACCESS_CODE` tek ortak şifredir; gerçek kullanıcı hesabı yok.
6. Aynı anda varsayılan **1 emülatör** (`MAX_EMULATORS`). Her biri ~2 GB RAM + 2 çekirdek ister.

---

## 7. İleride yapılabilecek iyileştirmeler (öncelik sırasıyla)

1. **Canlı dokunma + çoklu parmak:** emülatörün gRPC/konsol `sendTouch` arayüzü veya `scrcpy` protokolüyle (pinch zoom, canlı sürükleme).
2. **H.264 akış (WebRTC veya WebCodecs):** `scrcpy-server` ya da emülatör gRPC `streamScreenshot` → tarayıcıda `VideoDecoder`. Çok daha düşük gecikme.
3. **Kalıcı kayıt:** kullanıcı başına veri bölümü (snapshot/`adb backup`) — güvenlik ve disk kotası gerektirir.
4. Redis/DB ile oturum ve hız limitleri (birden çok sunucu için), kullanıcı hesapları.
5. Docker'da emülatör imajı (KVM `--device /dev/kvm`), ADB'yi yalnızca iç ağda tutarak.

---

## 8. Sorun bildirirken topla

```bash
node -v && npm -v && java -version
npm run check-env
npm test 2>&1 | tail -30
# sunucu terminal çıktısı (npm start penceresi)
adb -P 5038 -s emulator-5554 logcat -d | tail -200     # emülatör çalışırken
```
Not: APK dosyasını ve `.env` içeriğini paylaşma.

---

## 9. Güvenlik özeti (yayına açmadan önce)

- [ ] `.env` içinde güçlü `SESSION_SECRET` ve `ACCESS_CODE`
- [ ] Sunucu internete açılacaksa önünde HTTPS ters vekil (Caddy/nginx), `TRUST_PROXY=1`
- [ ] ADB/emülatör portları (5037/5038/5554…) güvenlik duvarında **dışarıya kapalı**
- [ ] Emülatörü, içinde kişisel veri olmayan, tercihen ayrı bir makinede/VM'de çalıştır
- [ ] Ayrıntılar: `docs/SECURITY.md`
