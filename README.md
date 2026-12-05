# Sistem Monitoring Inventaris Perangkat

Sistem monitoring inventaris ini mengumpulkan spesifikasi perangkat dan telemetri penggunaan sumber daya melalui agent Node.js. Data dikirim ke backend lokal, disimpan di SQLite, lalu ditampilkan pada dashboard web untuk pemantauan dan peninjauan anomali.

## Arsitektur

```text
Perangkat terpantau
└── agent/       Mengumpulkan inventaris dan telemetri, lalu mengirim heartbeat
        │ HTTP/JSON
        ▼
    backend/     REST API Express, autentikasi API key, SQLite melalui sql.js,
        │         pencatatan telemetri dan deteksi anomali
        ▼
    dashboard/   Antarmuka HTML, CSS, dan Vanilla JavaScript
```

- **`agent/`** — Agent lintas platform berbasis Node.js. Agent mengambil informasi perangkat dan telemetri dengan `systeminformation`, mendaftarkan perangkat, lalu mengirim heartbeat berkala. Data heartbeat dapat disimpan sementara dalam cache lokal saat backend tidak terjangkau.
- **`backend/`** — REST API berbasis Node.js dan Express. Backend menyajikan file dashboard, menerima registrasi serta heartbeat, mengelola perangkat dan anomali, dan menyimpan data menggunakan SQLite melalui `sql.js`.
- **`dashboard/`** — Dashboard web statis menggunakan HTML, CSS, dan Vanilla JavaScript. Chart.js digunakan untuk grafik telemetri.

## Fitur Utama

- Inventaris OS, arsitektur, CPU, jumlah core, RAM, kapasitas disk, dan informasi jaringan perangkat.
- Pemantauan penggunaan **CPU, RAM, dan disk** dari heartbeat berkala.
- Pemantauan **baterai** pada perangkat yang memiliki baterai.
- Grafik riwayat telemetri dan tampilan metrik perangkat pada dashboard.
- Deteksi anomali penggunaan CPU, RAM, disk, baterai lemah, perubahan IP, serta perangkat yang berhenti mengirim heartbeat.
- Daftar anomali aktif dan tindakan untuk menandai anomali sebagai selesai.
- Cache heartbeat lokal pada agent ketika koneksi backend terputus.

> Dashboard menerima pembaruan backend melalui Server-Sent Events (SSE). Status koneksi di header menunjukkan koneksi browser ke backend; perangkat menjadi online hanya setelah agent mengirim heartbeat.

## Persyaratan

- Node.js dan npm terpasang pada komputer backend dan perangkat yang menjalankan agent.
- Koneksi jaringan antara agent dan backend. Untuk penggunaan pada satu komputer, alamat default backend adalah `http://localhost:3000`.
- Akses internet pada browser untuk memuat font Google Fonts dan pustaka Chart.js dari CDN.

## Instalasi

Jalankan dari direktori root proyek.

### 1. Siapkan konfigurasi environment

Salin file contoh konfigurasi:

```powershell
Copy-Item backend/.env.example backend/.env
Copy-Item agent/.env.example agent/.env
```

Atau pada macOS/Linux:

```bash
cp backend/.env.example backend/.env
cp agent/.env.example agent/.env
```

Kunci yang tersedia pada `backend/.env.example`:

| Kunci | Kegunaan | Nilai contoh |
|---|---|---:|
| `PORT` | Port HTTP backend | `3000` |
| `DB_PATH` | Lokasi file database SQLite | `./data/inventaris.db` |
| `THRESHOLD_CPU` | Ambang anomali penggunaan CPU (%) | `85` |
| `THRESHOLD_RAM` | Ambang anomali penggunaan RAM (%) | `90` |
| `THRESHOLD_DISK` | Ambang anomali penggunaan disk (%) | `90` |
| `THRESHOLD_BATTERY` | Ambang baterai lemah (%) | `20` |
| `OFFLINE_THRESHOLD_SECONDS` | Waktu tanpa heartbeat sebelum perangkat dianggap offline | `15` |

Kunci agent tersedia pada `agent/.env.example`: `BACKEND_URL` untuk alamat API, `HEARTBEAT_INTERVAL` untuk interval heartbeat dalam detik, dan `ANDROID_ROOT` opsional untuk deteksi Android pada Termux.

### 2. Pasang dependensi

```bash
cd backend
npm install

cd ../agent
npm install
```

## Menjalankan di Lokal

### Jalankan backend dan agent bersama

Di terminal pada root proyek:

```bash
node start-all.js
```

Launcher memakai backend yang sudah aktif atau menjalankannya jika belum tersedia. Launcher memulai agent jika belum ada heartbeat baru dari perangkat lokal. Tekan `Ctrl+C` untuk menghentikan proses yang dimulai launcher.

### Jalankan backend dan dashboard

Di terminal pertama:

```bash
cd backend
npm start
```
Backend berjalan pada `http://localhost:3000` secara default. Buka alamat tersebut untuk dashboard. Endpoint pemeriksaan status tersedia di `http://localhost:3000/api`.

### Jalankan agent

Di terminal kedua, atau pada setiap perangkat yang akan dipantau:

```bash
cd agent
npm start
```

Pada proses pertama, agent mendaftarkan perangkat ke backend. Identitas dan API key disimpan lokal di `agent/device.json`; file tersebut tidak untuk dibagikan atau dimasukkan ke Git. Agent kemudian mengirim heartbeat mengikuti `HEARTBEAT_INTERVAL`.

Jika backend berjalan pada komputer lain di jaringan, ubah `BACKEND_URL` dalam `agent/.env` menjadi alamat IP komputer backend, misalnya `http://192.168.1.10:3000`.

## Cara Menjalankan Agent di HP Android (Termux)

Pastikan HP Android dan laptop/PC backend terhubung pada **jaringan Wi-Fi yang sama**, serta Windows Firewall mengizinkan port `3000`.

1. **Instal Node.js di Termux**
   ```bash
   pkg update && pkg upgrade -y
   pkg install nodejs -y
   ```
   *(Opsional: pasang paket `termux-api` dan aplikasi Termux:API jika ingin membaca persentase baterai secara langsung.)*

2. **Salin folder `agent/` ke HP Android**
   Salin `agent/agent.js`, `agent/package.json`, dan `agent/.env` ke penyimpanan Termux (jangan menyalin `device.json` atau `node_modules` dari laptop), lalu pasang dependensi:
   ```bash
   cd ~/agent
   npm install
   ```

3. **Atur alamat server di `agent/.env`**
   Lihat alamat **LAN** yang dicetak di terminal saat backend dinyalakan (misalnya `http://192.168.1.10:3000`), lalu isi ke `agent/.env`:
   ```env
   SERVER_URL=http://<IP_LAPTOP>:3000
   HEARTBEAT_INTERVAL=2
   ```

4. **Jalankan Agent**
   ```bash
   node agent.js
   ```
   Perangkat Android akan otomatis terdeteksi sebagai platform `android` (arm64) beserta model HP, versi Android, kapasitas RAM, penyimpanan internal, dan tampil di dashboard web.

## Endpoint API Utama

| Endpoint | Kegunaan |
|---|---|
| `GET /api` | Pemeriksaan status backend |
| `POST /api/auth/register` | Registrasi atau pembaruan inventaris perangkat |
| `POST /api/heartbeat` | Menerima telemetri agent (memerlukan API key) |
| `GET /api/devices` | Daftar perangkat dan statusnya |
| `GET /api/devices/:id` | Detail perangkat, telemetri terkini, dan anomali aktif |
| `GET /api/devices/:id/telemetry` | Riwayat telemetri perangkat |
| `GET /api/anomalies` | Daftar anomali aktif |
| `GET /api/dashboard/summary` | Ringkasan perangkat dan anomali dashboard |

## Catatan Keamanan

Jangan commit file `.env`, `agent/device.json`, cache offline, log, atau database lokal. `.gitignore` proyek mengecualikan file konfigurasi rahasia dan artefak runtime tersebut. Gunakan file `.env.example` sebagai templat konfigurasi tanpa kredensial.
