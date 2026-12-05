/**
 * server.js  —  Entry point backend
 *
 * Perubahan dari versi sebelumnya:
 * - Database diinisialisasi secara async (sql.js pakai WebAssembly)
 *   sebelum server mulai listen, sehingga semua route sudah punya
 *   koneksi DB yang siap pakai.
 */
'use strict';

require('dotenv').config();

const express = require('express');
const cors    = require('cors');
const path    = require('path');
const os      = require('os');

const { initDatabase } = require('./db/database');

const authRouter      = require('./routes/auth');
const heartbeatRouter = require('./routes/heartbeat');
const devicesRouter   = require('./routes/devices');

const app  = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Sajikan folder dashboard sebagai file statis
// Browser buka http://localhost:3000  →  dashboard/index.html
const dashboardPath = path.join(__dirname, '..', '..', 'dashboard');
app.use(express.static(dashboardPath));

// ── API Routes ───────────────────────────────────────────────────────────────
app.use('/api/auth',      authRouter);
app.use('/api/heartbeat', heartbeatRouter);
app.use('/api/devices',   devicesRouter);          // /api/devices/*

// Endpoint terpisah agar tidak bentrok dengan /api/devices/*
const anomalyRouter  = require('./routes/anomalies');
const summaryRouter  = require('./routes/summary');
const streamRouter   = require('./routes/stream');
const { broadcast, getClientCount } = require('./utils/sseClients');
const { refreshOfflineStatus }      = require('./utils/refreshOfflineStatus');
app.use('/api/anomalies', anomalyRouter);
app.use('/api/dashboard', summaryRouter);
app.use('/api/stream',    streamRouter);

// Health-check
app.get('/api', (req, res) => {
  res.json({
    service  : 'Monitoring Inventaris Backend',
    version  : '2.0.0',
    status   : 'running',
    timestamp: new Date().toISOString(),
  });
});

// Global error handler
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[SERVER ERROR]', err.message);
  res.status(500).json({ success: false, message: 'Internal server error.' });
});

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const [iface, addrs] of Object.entries(nets)) {
    for (const addr of (addrs || [])) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        urls.push({ iface, url: `http://${addr.address}:${port}` });
      }
    }
  }
  return urls;
}

// ── Boot sequence ────────────────────────────────────────────────────────────
async function start() {
  await initDatabase();          // tunggu WASM siap + schema terbuat

  app.listen(PORT, '0.0.0.0', () => {
    console.log('================================================');
    console.log(' Monitoring Inventaris Backend  -  RUNNING');
    console.log('================================================');
    console.log(` Lokal    : http://localhost:${PORT}`);
    const lanUrls = getLanUrls(PORT);
    if (lanUrls.length > 0) {
      for (const item of lanUrls) {
        console.log(` LAN      : ${item.url} (${item.iface})`);
      }
    } else {
      console.log(' LAN      : (tidak ada antarmuka IPv4 LAN aktif)');
    }
    console.log(` Database : ${process.env.DB_PATH || './data/inventaris.db'}`);
    console.log('================================================');
  });

  // Pantau timeout perangkat offline dan push ke dashboard via SSE
  setInterval(() => {
    if (getClientCount() === 0) return;
    if (refreshOfflineStatus()) {
      broadcast('update', { reason: 'device_offline', timestamp: new Date().toISOString() });
    }
  }, 5000);
}

start().catch(err => {
  console.error('[FATAL] Gagal menjalankan server:', err.message);
  process.exit(1);
});
