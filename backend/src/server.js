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
app.use('/api/anomalies', anomalyRouter);
app.use('/api/dashboard', summaryRouter);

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

// ── Boot sequence ────────────────────────────────────────────────────────────
async function start() {
  await initDatabase();          // tunggu WASM siap + schema terbuat

  app.listen(PORT, () => {
    console.log('================================================');
    console.log(' Monitoring Inventaris Backend  -  RUNNING');
    console.log('================================================');
    console.log(` URL      : http://localhost:${PORT}`);
    console.log(` Database : ${process.env.DB_PATH || './data/inventaris.db'}`);
    console.log('================================================');
  });
}

start().catch(err => {
  console.error('[FATAL] Gagal menjalankan server:', err.message);
  process.exit(1);
});
