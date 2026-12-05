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
const { execSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ---------------------------------------------------------------
// Konfigurasi (semua bisa di-override via .env di folder agent/)
// ---------------------------------------------------------------
const BACKEND_URL          = process.env.SERVER_URL || process.env.BACKEND_URL || 'http://localhost:3000';
const HEARTBEAT_INTERVAL_S = parseInt(process.env.HEARTBEAT_INTERVAL, 10) || 2; // detik
const DEVICE_FILE          = path.join(__dirname, 'device.json'); // simpan device_id & api_key
const OFFLINE_CACHE_FILE   = path.join(__dirname, 'offline_cache.json');
const MAX_OFFLINE_CACHE    = 100; // maksimal data yang disimpan saat offline
const GIB                  = 1024 ** 3; // standar biner GiB (sesuai Task Manager & File Explorer)

// ---------------------------------------------------------------
// Helper: Pembersihan nama CPU, pemilihan partisi utama & jaringan
// ---------------------------------------------------------------
function cleanCpuBrand(cpuData) {
  const raw = cpuData.brand || cpuData.manufacturer || 'Unknown CPU';
  return raw
    .replace(/\(R\)|\(TM\)|\(r\)|\(tm\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickMainFilesystem(fsList) {
  const valid = (Array.isArray(fsList) ? fsList : []).filter(d => d && d.size > 0);
  if (valid.length === 0) return null;

  if (process.platform === 'win32') {
    const sysDrive = (process.env.SystemDrive || 'C:').toUpperCase();
    const winMain = valid.find(d => (d.mount || '').toUpperCase().startsWith(sysDrive));
    if (winMain) return winMain;
  } else {
    const unixMain = valid.find(d => d.mount === '/');
    if (unixMain) return unixMain;
  }

  return valid.slice().sort((a, b) => b.size - a.size)[0];
}

function pickActiveNetworkInterface(networkData) {
  const list = (Array.isArray(networkData) ? networkData : [networkData]).filter(Boolean);
  const virtualPattern = /vethernet|wsl|virtualbox|vmware|loopback|docker|hyper-v|tun|tap/i;

  const candidates = list.filter(
    n => !n.internal && n.ip4 && n.ip4 !== '' && !n.ip4.startsWith('169.254.')
  );
  if (candidates.length === 0) return null;

  const physicalUp = candidates.find(
    n =>
      n.operstate === 'up' &&
      !virtualPattern.test(n.iface || '') &&
      !virtualPattern.test(n.ifaceName || '') &&
      (n.default || n.type === 'wireless' || n.type === 'wired')
  );
  if (physicalUp) return physicalUp;

  const nonVirtualUp = candidates.find(
    n =>
      n.operstate === 'up' &&
      !virtualPattern.test(n.iface || '') &&
      !virtualPattern.test(n.ifaceName || '')
  );
  return nonVirtualUp || candidates[0];
}

// ---------------------------------------------------------------
// State in-memory
// ---------------------------------------------------------------
let deviceConfig = null;  // { device_id, api_key }
let isSendingHeartbeat = false;
let prevCpuSample = null;

// ---------------------------------------------------------------
// Helper: Deteksi & pembacaan fallback khusus Android (Termux)
// ---------------------------------------------------------------
function isAndroidRuntime(osData) {
  return (
    process.platform === 'android' ||
    Boolean(process.env.ANDROID_ROOT) ||
    (process.env.PREFIX || '').includes('com.termux') ||
    (osData?.distro || '').toLowerCase().includes('android')
  );
}

function safeExec(cmd, timeoutMs = 1500) {
  try {
    return execSync(cmd, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (_) {
    return '';
  }
}

function capitalizeWords(str) {
  return str.replace(/\b\w/g, c => c.toUpperCase());
}

function getAndroidDeviceInfo() {
  const manufacturer   = safeExec('getprop ro.product.manufacturer');
  const model          = safeExec('getprop ro.product.model');
  const marketName     = safeExec('getprop ro.product.marketname') || safeExec('getprop ro.product.vendor.marketname');
  const androidVersion = safeExec('getprop ro.build.version.release');
  const hardware       = safeExec('getprop ro.soc.model') || safeExec('getprop ro.hardware') || safeExec('getprop ro.board.platform');

  const rawName = marketName || model;
  let deviceName = os.hostname();
  if (rawName) {
    if (manufacturer && !rawName.toLowerCase().startsWith(manufacturer.toLowerCase())) {
      deviceName = `${capitalizeWords(manufacturer)} ${rawName}`.trim();
    } else {
      deviceName = rawName;
    }
  }

  return {
    deviceName,
    androidVersion,
    hardware,
  };
}

function getAndroidDiskInfo() {
  for (const mountPath of ['/storage/emulated/0', '/data']) {
    const out = safeExec(`df -k ${mountPath}`);
    if (!out) continue;
    const lines = out.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;
    const parts = lines[lines.length - 1].split(/\s+/);
    if (parts.length < 4) continue;
    const totalKb = parseInt(parts[1], 10);
    const usedKb  = parseInt(parts[2], 10);
    if (!Number.isNaN(totalKb) && totalKb > 0 && !Number.isNaN(usedKb) && usedKb >= 0) {
      const totalBytes = totalKb * 1024;
      const usedBytes  = usedKb * 1024;
      return {
        totalGb : parseFloat((totalBytes / GIB).toFixed(2)),
        usedGb  : parseFloat((usedBytes / GIB).toFixed(2)),
        usagePct: parseFloat(Math.min(100, Math.max(0, (usedBytes / totalBytes) * 100)).toFixed(1)),
      };
    }
  }
  return null;
}

function getCpuFallbackPct() {
  const cpus = os.cpus() || [];
  let active = 0;
  let total = 0;
  for (const c of cpus) {
    const t = c.times || {};
    const cActive = (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.irq || 0);
    const cTotal = cActive + (t.idle || 0);
    active += cActive;
    total += cTotal;
  }

  if (total > 0) {
    if (prevCpuSample && total > prevCpuSample.total) {
      const activeDelta = active - prevCpuSample.active;
      const totalDelta  = total - prevCpuSample.total;
      prevCpuSample = { active, total };
      if (totalDelta > 0) {
        return parseFloat(Math.min(100, Math.max(0, (activeDelta / totalDelta) * 100)).toFixed(1));
      }
    }
    prevCpuSample = { active, total };
  }

  const load1 = (os.loadavg() || [0])[0] || 0;
  const cores = Math.max(1, cpus.length);
  return parseFloat(Math.min(100, Math.max(0, (load1 / cores) * 100)).toFixed(1));
}

function getAndroidBattery() {
  const raw = safeExec('termux-battery-status', 2000);
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (typeof data.percentage === 'number') {
      const status = String(data.status || '').toUpperCase();
      return {
        percent   : parseFloat(data.percentage.toFixed(1)),
        isCharging: status === 'CHARGING' || status === 'FULL',
      };
    }
  } catch (_) {
    // Abaikan jika output termux-battery-status tidak valid
  }
  return null;
}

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
  // Jalankan semua query systeminformation secara aman (dengan fallback untuk Android Termux)
  const [cpuData, memData, memLayoutData, fsData, osData] = await Promise.all([
    si.cpu().catch(() => ({})),
    si.mem().catch(() => null),
    si.memLayout().catch(() => []),
    si.fsSize().catch(() => []),
    si.osInfo().catch(() => ({})),
  ]);

  const isAndroid = isAndroidRuntime(osData);
  const androidInfo = isAndroid ? getAndroidDeviceInfo() : null;

  // Total RAM fisik terpasang (fallback ke os.totalmem() di Android jika memLayout/si.mem gagal)
  const physicalRamBytes = Array.isArray(memLayoutData)
    ? memLayoutData.reduce((sum, m) => sum + (m.size || 0), 0)
    : 0;
  const fallbackTotalMem = memData?.total > 0 ? memData.total : os.totalmem();
  const totalRamBytes = physicalRamBytes > 0 ? physicalRamBytes : fallbackTotalMem;

  // Total Disk: di Android baca partisi internal via `df -k`, selainnya via `si.fsSize()`
  let diskTotalGb = 0;
  if (isAndroid) {
    const androidDisk = getAndroidDiskInfo();
    if (androidDisk) diskTotalGb = androidDisk.totalGb;
  }
  if (!diskTotalGb) {
    const mainDisk = pickMainFilesystem(fsData);
    let totalDiskBytes = mainDisk ? mainDisk.size : 0;
    if (!totalDiskBytes) {
      const diskLayout = await si.diskLayout().catch(() => []);
      totalDiskBytes = diskLayout.reduce((sum, d) => sum + (d.size || 0), 0);
    }
    diskTotalGb = parseFloat((totalDiskBytes / GIB).toFixed(2));
  }

  const platform  = isAndroid ? 'android' : (osData?.platform || os.platform());
  const cpuBrand  = isAndroid && (!cpuData?.brand || cpuData.brand === 'unknown')
    ? (androidInfo?.hardware ? `ARM SoC (${androidInfo.hardware})` : (os.cpus()?.[0]?.model || 'ARM Processor'))
    : cleanCpuBrand(cpuData || {});
  const cpuCores  = cpuData?.physicalCores || cpuData?.cores || (os.cpus() || []).length || null;

  return {
    hostname      : isAndroid ? androidInfo.deviceName : os.hostname(),
    platform,
    arch          : os.arch(),
    os_distro     : isAndroid ? 'Android' : (osData?.distro || '').trim(),
    os_release    : isAndroid ? (androidInfo.androidVersion || osData?.release || os.release()) : (osData?.release || os.release()),
    cpu_brand     : cpuBrand,
    cpu_cores     : cpuCores,
    cpu_speed_ghz : cpuData?.speed || null,
    ram_total_gb  : parseFloat((totalRamBytes / GIB).toFixed(2)),
    disk_total_gb : diskTotalGb,
  };
}

// ---------------------------------------------------------------
// Fungsi: Kumpulkan data telemetri dinamis (untuk heartbeat)
// ---------------------------------------------------------------
async function collectTelemetry() {
  const isAndroid = isAndroidRuntime(null);

  const [cpuLoad, memData, diskData, batteryData, networkData] = await Promise.all([
    si.currentLoad().catch(() => null),
    si.mem().catch(() => null),
    si.fsSize().catch(() => []),
    si.battery().catch(() => null),
    Promise.resolve().then(() => si.networkInterfaces()).catch(() => os.networkInterfaces()),
  ]);

  // Disk: di Android prioritaskan `df -k /storage/emulated/0` atau `/data`
  let diskUsedGb   = null;
  let diskUsagePct = null;
  if (isAndroid) {
    const androidDisk = getAndroidDiskInfo();
    if (androidDisk) {
      diskUsedGb   = androidDisk.usedGb;
      diskUsagePct = androidDisk.usagePct;
    }
  }
  if (diskUsagePct === null) {
    const mainDisk    = pickMainFilesystem(diskData);
    const diskTotalGb = mainDisk ? parseFloat((mainDisk.size / GIB).toFixed(2)) : null;
    diskUsedGb        = mainDisk ? parseFloat((mainDisk.used / GIB).toFixed(2)) : null;
    diskUsagePct      = diskTotalGb ? parseFloat(((mainDisk.used / mainDisk.size) * 100).toFixed(1)) : null;
  }

  // RAM: gunakan mem.active jika tersedia, fallback ke os.totalmem() - os.freemem()
  const totalMemBytes  = memData?.total > 0 ? memData.total : os.totalmem();
  const ramActiveBytes = memData && (memData.active > 0 || memData.used > 0)
    ? (memData.active > 0 ? memData.active : memData.used)
    : Math.max(0, os.totalmem() - os.freemem());
  const ramUsedGb      = parseFloat((ramActiveBytes / GIB).toFixed(2));
  const ramUsagePct    = totalMemBytes > 0
    ? parseFloat(Math.min(100, Math.max(0, (ramActiveBytes / totalMemBytes) * 100)).toFixed(1))
    : 0;

  // Jaringan: pilih antarmuka fisik Wi-Fi / Ethernet yang aktif (fallback ke os.networkInterfaces)
  let activeNet = pickActiveNetworkInterface(networkData);
  if (!activeNet) {
    const osNets = os.networkInterfaces();
    const flat = [];
    for (const [iface, addrs] of Object.entries(osNets)) {
      for (const a of (addrs || [])) {
        if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) {
          flat.push({ iface, ip4: a.address, mac: a.mac, internal: a.internal, operstate: 'up' });
        }
      }
    }
    activeNet = pickActiveNetworkInterface(flat);
  }

  // Baterai: di Android coba termux-battery-status dulu, lalu fallback ke si.battery()
  let batteryPct      = null;
  let batteryCharging = null;
  if (isAndroid) {
    const termuxBat = getAndroidBattery();
    if (termuxBat) {
      batteryPct      = termuxBat.percent;
      batteryCharging = termuxBat.isCharging ? 1 : 0;
    }
  }
  if (batteryPct === null && batteryData?.hasBattery) {
    batteryPct      = parseFloat((batteryData.percent ?? 0).toFixed(1));
    batteryCharging = batteryData.isCharging ? 1 : 0;
  }

  // CPU: jika si.currentLoad() gagal atau mengembalikan 0 di Android, gunakan fallback os.cpus() / loadavg()
  let cpuPct = cpuLoad && typeof cpuLoad.currentLoad === 'number'
    ? parseFloat(Math.min(100, Math.max(0, cpuLoad.currentLoad)).toFixed(1))
    : null;
  if (cpuPct === null || (isAndroid && cpuPct === 0)) {
    cpuPct = getCpuFallbackPct();
  }

  return {
    cpu_usage_pct   : cpuPct,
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

async function syncInventory(existingDeviceId) {
  try {
    const inventory = await collectInventoryData();
    await axios.post(
      `${BACKEND_URL}/api/auth/register`,
      { device_id: existingDeviceId, ...inventory },
      { timeout: 8000 }
    );
    console.log(`[AGENT] Spesifikasi inventaris diperbarui (${inventory.hostname})`);
  } catch (err) {
    console.warn(`[AGENT] Gagal sinkronisasi inventaris awal: ${err.message}`);
  }
}
// ---------------------------------------------------------------
async function sendHeartbeat(apiKey) {
  if (isSendingHeartbeat) return;
  isSendingHeartbeat = true;
  try {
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

      console.log(`[HEARTBEAT ${response.status} OK] ${new Date().toLocaleTimeString()} | CPU: ${telemetry.cpu_usage_pct}% | RAM: ${telemetry.ram_usage_pct}% | Disk: ${telemetry.disk_usage_pct}%${telemetry.battery_pct !== null ? ` | Baterai: ${telemetry.battery_pct}%` : ''}`);

      if (anomalies_detected > 0) {
        for (const a of anomalies) {
          console.warn(`  ⚠ [${a.severity.toUpperCase()}] ${a.message}`);
        }
      }

    } catch (err) {
      if (err.code === 'ECONNREFUSED' || err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT') {
        console.warn(`[HEARTBEAT GAGAL] Server tidak terjangkau (${err.code}). Data disimpan ke cache offline.`);
        saveToOfflineCache(telemetry);
      } else if (err.response?.status === 401) {
        console.error('[HEARTBEAT GAGAL 401] API Key tidak valid. Hapus device.json dan jalankan ulang untuk re-registrasi.');
      } else {
        console.error(`[HEARTBEAT GAGAL] ${err.message}`);
      }
    }
  } finally {
    isSendingHeartbeat = false;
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

  // 1. Load atau lakukan registrasi (+ sinkronkan spesifikasi terbaru)
  deviceConfig = loadDeviceConfig();
  if (!deviceConfig) {
    deviceConfig = await register();
  } else {
    await syncInventory(deviceConfig.device_id);
  }

  // Warm-up baseline CPU agar pembacaan pertama tidak terbaca 100% di Windows
  await si.currentLoad().catch(() => {});
  await new Promise(resolve => setTimeout(resolve, 500));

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
