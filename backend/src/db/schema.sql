-- =============================================================
-- SKEMA DATABASE: Sistem Monitoring Inventaris Multi-Platform
-- Engine : SQLite (via sql.js)
-- Dibuat : Increment 2
-- =============================================================

-- -------------------------------------------------------------
-- TABEL 1: devices
-- Menyimpan satu baris per perangkat yang terdaftar.
-- Data di sini adalah "data inventaris statis" yang jarang
-- berubah (spesifikasi hardware, OS) plus status terkini.
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS devices (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,

  -- Identitas unik yang dibuat oleh agent (UUID v4)
  device_id       TEXT NOT NULL UNIQUE,

  -- API Key untuk autentikasi setiap request dari agent.
  -- Dihasilkan backend saat registrasi, dikirim balik ke agent.
  api_key         TEXT NOT NULL UNIQUE,

  -- Spesifikasi hardware & OS (dikirim saat registrasi / update)
  hostname        TEXT,
  platform        TEXT,       -- 'win32' | 'linux' | 'darwin' | 'android'
  arch            TEXT,       -- 'x64' | 'arm64' | 'arm'
  os_distro       TEXT,       -- contoh: 'Windows 11 Pro', 'Ubuntu 22.04'
  os_release      TEXT,       -- versi rilis OS
  cpu_brand       TEXT,       -- contoh: 'Intel(R) Core(TM) i5-1235U'
  cpu_cores       INTEGER,
  cpu_speed_ghz   REAL,
  ram_total_gb    REAL,
  disk_total_gb   REAL,

  -- Status & timestamp (di-update backend setiap heartbeat masuk)
  status          TEXT NOT NULL DEFAULT 'offline', -- 'online'|'offline'|'warning'
  registered_at   TEXT NOT NULL DEFAULT (datetime('now', 'utc')),
  last_seen_at    TEXT,

  -- Label opsional, bisa diisi manual via dashboard
  location        TEXT,
  label           TEXT
);

-- -------------------------------------------------------------
-- TABEL 2: telemetry_logs
-- Setiap heartbeat dari agent menghasilkan SATU baris baru.
-- Ini adalah data time-series: selalu INSERT, tidak pernah UPDATE.
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS telemetry_logs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,

  -- Referensi ke tabel devices (CASCADE: jika device dihapus, log-nya ikut terhapus)
  device_id        TEXT NOT NULL,

  -- Metrik penggunaan resource saat ini
  cpu_usage_pct    REAL,     -- Persentase CPU terpakai (0.0 - 100.0)
  ram_used_gb      REAL,
  ram_usage_pct    REAL,     -- Persentase RAM terpakai (0.0 - 100.0)
  disk_used_gb     REAL,
  disk_usage_pct   REAL,     -- Persentase disk terpakai (0.0 - 100.0)

  -- Baterai: NULL jika perangkat tidak punya baterai (PC/server)
  battery_pct      REAL,
  battery_charging INTEGER,  -- 1 = sedang charging, 0 = tidak, NULL = tidak ada baterai

  -- Jaringan
  ip_address       TEXT,
  mac_address      TEXT,

  -- Waktu penerimaan di server (selalu UTC)
  recorded_at      TEXT NOT NULL DEFAULT (datetime('now', 'utc')),

  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);

-- Index mempercepat query "ambil 100 log terakhir untuk device X"
CREATE INDEX IF NOT EXISTS idx_telemetry_device_time
  ON telemetry_logs(device_id, recorded_at DESC);

-- -------------------------------------------------------------
-- TABEL 3: anomaly_logs
-- Dicatat backend setiap kali terdeteksi kondisi abnormal.
-- Satu anomali bisa punya status 'aktif' atau 'resolved'.
-- -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS anomaly_logs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id       TEXT NOT NULL,

  -- Jenis anomali yang terdeteksi
  -- Nilai valid: 'cpu_spike' | 'ram_spike' | 'disk_critical' |
  --              'device_offline' | 'battery_low' | 'ip_change'
  anomaly_type    TEXT NOT NULL,

  -- Tingkat keparahan
  -- Nilai valid: 'info' | 'warning' | 'critical'
  severity        TEXT NOT NULL DEFAULT 'warning',

  -- Detail nilai saat anomali terjadi (untuk ditampilkan di dashboard)
  metric_value    REAL,     -- nilai aktual, misal: 95.3 (persen CPU)
  threshold_value REAL,     -- batas yang dilanggar, misal: 85.0
  message         TEXT,     -- pesan deskriptif, misal: "CPU usage 95.3% melebihi batas 85%"

  -- Manajemen status anomali
  is_resolved     INTEGER NOT NULL DEFAULT 0,  -- 0 = aktif, 1 = sudah resolved
  resolved_at     TEXT,

  detected_at     TEXT NOT NULL DEFAULT (datetime('now', 'utc')),

  FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
);

-- Index untuk query "tampilkan semua anomali aktif, diurutkan terbaru"
CREATE INDEX IF NOT EXISTS idx_anomaly_device_time
  ON anomaly_logs(device_id, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_anomaly_unresolved
  ON anomaly_logs(is_resolved, severity);

-- -------------------------------------------------------------
-- PRAGMA: Aktifkan foreign key enforcement di SQLite
-- (SQLite menonaktifkan ini secara default, harus diaktifkan
-- per koneksi — dilakukan di database.js, bukan di sini)
-- -------------------------------------------------------------
