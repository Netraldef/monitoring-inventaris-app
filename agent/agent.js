/**
 * agent.js
 * --------
 * Agent monitoring yang berjalan di perangkat klien (Windows / Linux / macOS / Android Termux).
 *
 * Alur kerja saat pertama kali dijalankan:
 * 1. Cek apakah file device.json sudah ada
 *    - Belum ada → buat device_id (UUID), lakukan registrasi ke backend, simpan api_key
 *    - Sudah ada → baca device_id & api_key dari file tersebut
 * 2. Mulai loop heartbeat setiap HEARTBEAT_INTERVAL detik:
 *    a. Kumpulkan data telemetri via pustaka systeminformation
 *    b. Kirim ke backend via HTTP POST
 *    c. Jika gagal (server mati / network putus):
 *       - Simpan data ke antrian lokal (offline cache)
 *       - Retry saat koneksi pulih
 *
 * Kompatibilitas:
 * - Windows  : Node.js native
 * - Linux    : Node.js native
 * - macOS    : Node.js native
 * - Android  : via Termux (node package), systeminformation menduksi info terbatas
 */

'use strict';

require('dotenv').config();

const si   = require('systeminformation');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ---------------------------------------------------------------
// Konfigurasi (semua bisa di-override via .env di folder agent/)
// ---------------------------------------------------------------
const BACKEND_URL          = process.env.BACKEND_URL || 'http://localhost:3000';
const HEARTBEAT_INTERVAL_S = parseInt(process.env.HEARTBEAT_INTERVAL) || 30; // detik
const DEVICE_FILE          = path.join(__dirname, 'device.json'); // simpan device_id & api_key
const OFFLINE_CACHE_FILE   = path.join(__dirname, 'offline_cache.json');
const MAX_OFFLINE_CACHE    = 100; // maksimal data yang disimpan saat offline

// ---------------------------------------------------------------
// State in-memory
// ---------------------------------------------------------------
let deviceConfig = null;  // { device_id, api_key }

// ---------------------------------------------------------------
// Fungsi: Baca / buat device.json
// ---------------------------------------------------------------
function loadDeviceConfig() {
  if (fs.existsSync(DEVICE_FILE)) {
    try {
      const raw = fs.readFileSync(DEVICE_FILE, 'utf-8');
      const config = JSON.parse(raw);
      if (config.device_id && config.api_key) {
        console.log(`[AGENT] Identitas dimuat: device_id=${config.device_id}`);
        return config;
      }
    } catch (e) {
      console.warn('[AGENT] device.json rusak, akan dibuat ulang.');
    }
  }
  return null;
}

function saveDeviceConfig(config) {
  fs.writeFileSync(DEVICE_FILE, JSON.stringify(config, null, 2), 'utf-8');
  console.log(`[AGENT] Identitas disimpan ke ${DEVICE_FILE}`);
}

// ---------------------------------------------------------------
// Fungsi: Kumpulkan data inventaris statis (untuk registrasi)
// ---------------------------------------------------------------
async function collectInventoryData() {
  // Jalankan semua query systeminformation secara paralel
  const [cpuData, memData, diskData, osData, networkData] = await Promise.all([
    si.cpu(),
    si.mem(),
    si.diskLayout(),
    si.osInfo(),
    si.networkInterfaces(),
  ]);

  // Hitung total disk dari semua drive (dalam GB, 2 desimal)
  const totalDiskBytes = diskData.reduce((sum, d) => sum + (d.size || 0), 0);

  // Ambil interface jaringan yang aktif (bukan loopback)
  const activeNet = (Array.isArray(networkData) ? networkData : [networkData])
    .find(n => !n.internal && n.ip4 && n.ip4 !== '');

  // Deteksi platform Android: systeminformation melaporkan 'linux' di Termux
  // Android bisa dideteksi dari os.release() yang mengandung 'android'
  // atau dari variabel lingkungan ANDROID_ROOT
  const isAndroid = !!process.env.ANDROID_ROOT || osData.distro?.toLowerCase().includes('android');
  const platform  = isAndroid ? 'android' : osData.platform;

  return {
    hostname      : os.hostname(),
    platform,
    arch          : os.arch(),
    os_distro     : isAndroid ? 'Android (Termux)' : osData.distro,
    os_release    : osData.release,
    cpu_brand     : cpuData.brand,
    cpu_cores     : cpuData.physicalCores || cpuData.cores,
    cpu_speed_ghz : cpuData.speed,
    ram_total_gb  : parseFloat((memData.total / 1e9).toFixed(2)),
    disk_total_gb : parseFloat((totalDiskBytes / 1e9).toFixed(2)),
  };
}

// ---------------------------------------------------------------
// Fungsi: Kumpulkan data telemetri dinamis (untuk heartbeat)
// ---------------------------------------------------------------
async function collectTelemetry() {
  const [cpuLoad, memData, diskData, batteryData, networkData] = await Promise.all([
    si.currentLoad(),
    si.mem(),
    si.fsSize(),
    si.battery(),
    si.networkInterfaces(),
  ]);

  // Hitung penggunaan disk: ambil partisi root atau terbesar
  const mainDisk = diskData
    .filter(d => d.size > 0)
    .sort((a, b) => b.size - a.size)[0]; // partisi terbesar

  const diskUsedGb  = mainDisk ? parseFloat((mainDisk.used  / 1e9).toFixed(2)) : null;
  const diskTotalGb = mainDisk ? parseFloat((mainDisk.size  / 1e9).toFixed(2)) : null;
  const diskUsagePct = diskTotalGb ? parseFloat(((diskUsedGb / diskTotalGb) * 100).toFixed(1)) : null;

  // RAM
  const ramUsedGb   = parseFloat(((memData.total - memData.available) / 1e9).toFixed(2));
  const ramTotalGb  = parseFloat((memData.total / 1e9).toFixed(2));
  const ramUsagePct = parseFloat(((ramUsedGb / ramTotalGb) * 100).toFixed(1));

  // Jaringan
  const activeNet = (Array.isArray(networkData) ? networkData : [networkData])
    .find(n => !n.internal && n.ip4 && n.ip4 !== '');

  // Baterai — hasBattery false berarti perangkat desktop/server
  const hasBattery    = batteryData.hasBattery;
  const batteryPct    = hasBattery ? parseFloat(batteryData.percent?.toFixed(1))  : null;
  const batteryCharging = hasBattery ? (batteryData.isCharging ? 1 : 0) : null;

  return {
    cpu_usage_pct   : parseFloat(cpuLoad.currentLoad?.toFixed(1)) || 0,
    ram_used_gb     : ramUsedGb,
    ram_usage_pct   : ramUsagePct,
    disk_used_gb    : diskUsedGb,
    disk_usage_pct  : diskUsagePct,
    battery_pct     : batteryPct,
    battery_charging: batteryCharging,
    ip_address      : activeNet?.ip4 || null,
    mac_address     : activeNet?.mac || null,
  };
}

// ---------------------------------------------------------------
// Fungsi: Offline cache — simpan data ke file lokal saat koneksi putus
// ---------------------------------------------------------------
function saveToOfflineCache(data) {
  let cache = [];
  if (fs.existsSync(OFFLINE_CACHE_FILE)) {
    try {
      cache = JSON.parse(fs.readFileSync(OFFLINE_CACHE_FILE, 'utf-8'));
    } catch (_) {
      cache = [];
    }
  }

  // Batasi ukuran cache agar tidak membebani storage
  if (cache.length >= MAX_OFFLINE_CACHE) {
    cache.shift(); // hapus data paling lama
  }

  cache.push({ ...data, cached_at: new Date().toISOString() });
  fs.writeFileSync(OFFLINE_CACHE_FILE, JSON.stringify(cache), 'utf-8');
  console.log(`[AGENT] Data disimpan ke cache offline (${cache.length} entri)`);
}

async function flushOfflineCache(apiKey) {
  if (!fs.existsSync(OFFLINE_CACHE_FILE)) return;

  let cache = [];
  try {
    cache = JSON.parse(fs.readFileSync(OFFLINE_CACHE_FILE, 'utf-8'));
  } catch (_) {
    return;
  }

  if (cache.length === 0) return;

  console.log(`[AGENT] Mencoba mengirim ${cache.length} data offline yang tertunda...`);

  const sent = [];
  for (const entry of cache) {
    try {
      await axios.post(`${BACKEND_URL}/api/heartbeat`, entry, {
        headers: { Authorization: `Bearer ${apiKey}` },
        timeout: 5000,
      });
      sent.push(entry);
    } catch (_) {
      break; // masih offline, berhenti coba
    }
  }

  if (sent.length > 0) {
    const remaining = cache.filter(e => !sent.includes(e));
    fs.writeFileSync(OFFLINE_CACHE_FILE, JSON.stringify(remaining), 'utf-8');
    console.log(`[AGENT] ${sent.length} data tertunda berhasil dikirim.`);
  }
}

// ---------------------------------------------------------------
// Fungsi: Registrasi ke backend
// ---------------------------------------------------------------
async function register() {
  console.log('[AGENT] Memulai registrasi ke backend...');

  const inventory = await collectInventoryData();
  const deviceId  = uuidv4();

  try {
    const response = await axios.post(
      `${BACKEND_URL}/api/auth/register`,
      { device_id: deviceId, ...inventory },
      { timeout: 10000 }
    );

    const { api_key, device_id } = response.data;

    const config = { device_id, api_key };
    saveDeviceConfig(config);

    console.log(`[AGENT] Registrasi berhasil!`);
    console.log(`[AGENT] device_id : ${device_id}`);
    console.log(`[AGENT] hostname  : ${inventory.hostname}`);
    console.log(`[AGENT] platform  : ${inventory.platform}`);

    return config;

  } catch (err) {
    const msg = err.response?.data?.message || err.message;
    console.error(`[AGENT] Registrasi gagal: ${msg}`);
    console.error('[AGENT] Pastikan backend berjalan di:', BACKEND_URL);
    process.exit(1); // tidak bisa lanjut tanpa registrasi
  }
}

// ---------------------------------------------------------------
// Fungsi: Kirim heartbeat
// ---------------------------------------------------------------
async function sendHeartbeat(apiKey) {
  // Coba kirim cache offline dulu jika ada
  await flushOfflineCache(apiKey);

  let telemetry;
  try {
    telemetry = await collectTelemetry();
  } catch (err) {
    console.error('[AGENT] Gagal mengumpulkan data telemetri:', err.message);
    return;
  }

  try {
    const response = await axios.post(
      `${BACKEND_URL}/api/heartbeat`,
      telemetry,
      {
        headers : { Authorization: `Bearer ${apiKey}` },
        timeout : 8000,
      }
    );

    const { anomalies_detected, anomalies } = response.data;

    console.log(`[HEARTBEAT] ${new Date().toLocaleTimeString()} | CPU: ${telemetry.cpu_usage_pct}% | RAM: ${telemetry.ram_usage_pct}% | Disk: ${telemetry.disk_usage_pct}%${telemetry.battery_pct !== null ? ` | Baterai: ${telemetry.battery_pct}%` : ''}`);

    if (anomalies_detected > 0) {
      for (const a of anomalies) {
        console.warn(`  ⚠ [${a.severity.toUpperCase()}] ${a.message}`);
      }
    }

  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT') {
      console.warn(`[AGENT] Server tidak terjangkau. Data disimpan ke cache offline.`);
      saveToOfflineCache(telemetry);
    } else if (err.response?.status === 401) {
      console.error('[AGENT] API Key tidak valid. Hapus device.json dan jalankan ulang untuk re-registrasi.');
    } else {
      console.error('[AGENT] Gagal mengirim heartbeat:', err.message);
    }
  }
}

// ---------------------------------------------------------------
// MAIN — titik masuk eksekusi
// ---------------------------------------------------------------
async function main() {
  console.log('================================================');
  console.log(' Monitoring Inventaris Agent - STARTING');
  console.log('================================================');
  console.log(` Backend  : ${BACKEND_URL}`);
  console.log(` Interval : ${HEARTBEAT_INTERVAL_S} detik`);
  console.log(` Platform : ${os.platform()} (${os.arch()})`);
  console.log('================================================');

  // 1. Load atau lakukan registrasi
  deviceConfig = loadDeviceConfig();
  if (!deviceConfig) {
    deviceConfig = await register();
  }

  // 2. Kirim heartbeat pertama langsung
  await sendHeartbeat(deviceConfig.api_key);

  // 3. Jadwalkan heartbeat berkala
  setInterval(() => {
    sendHeartbeat(deviceConfig.api_key);
  }, HEARTBEAT_INTERVAL_S * 1000);
}

// Tangani Ctrl+C dengan bersih
process.on('SIGINT', () => {
  console.log('\n[AGENT] Dihentikan oleh pengguna.');
  process.exit(0);
});

main();
