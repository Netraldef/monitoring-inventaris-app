/**
 * routes/devices.js  —  dipasang di /api/devices
 *
 * GET  /api/devices                          → daftar semua perangkat
 * GET  /api/devices/:id                      → detail satu perangkat
 * GET  /api/devices/:id/telemetry            → riwayat telemetri (paginated)
 * GET  /api/devices/:id/anomalies            → riwayat anomali perangkat
 * PATCH /api/devices/:id/label               → ubah label / lokasi
 */
'use strict';

const express = require('express');
const { db }  = require('../db/database');
const { refreshOfflineStatus } = require('../utils/refreshOfflineStatus');

const router = express.Router();

// GET /api/devices
router.get('/', (req, res) => {
  refreshOfflineStatus();
  const devices = db.prepare(`
    SELECT d.*,
      t.cpu_usage_pct, t.ram_usage_pct, t.disk_usage_pct,
      t.battery_pct, t.battery_charging, t.ip_address
    FROM devices d
    LEFT JOIN telemetry_logs t ON t.id = (
      SELECT id FROM telemetry_logs WHERE device_id=d.device_id
      ORDER BY recorded_at DESC LIMIT 1
    )
    ORDER BY CASE d.status WHEN 'online' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END,
             d.last_seen_at DESC
  `).all();

  // Hapus api_key dari response
  devices.forEach(d => delete d.api_key);
  return res.json({ success: true, count: devices.length, data: devices });
});

// GET /api/devices/:id
router.get('/:id', (req, res) => {
  const device = db.prepare('SELECT * FROM devices WHERE device_id=?').get(req.params.id);
  if (!device) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan.' });
  delete device.api_key;

  const latest = db.prepare(
    'SELECT * FROM telemetry_logs WHERE device_id=? ORDER BY recorded_at DESC LIMIT 1'
  ).get(req.params.id);

  const activeAnomalies = db.prepare(
    'SELECT * FROM anomaly_logs WHERE device_id=? AND is_resolved=0 ORDER BY detected_at DESC'
  ).all(req.params.id);

  return res.json({ success: true, data: { ...device, latest_telemetry: latest||null, active_anomalies: activeAnomalies } });
});

// GET /api/devices/:id/telemetry?limit=100&offset=0
router.get('/:id/telemetry', (req, res) => {
  const dev = db.prepare('SELECT device_id FROM devices WHERE device_id=?').get(req.params.id);
  if (!dev) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan.' });

  const limit  = Math.min(parseInt(req.query.limit)  || 100, 1000);
  const offset = parseInt(req.query.offset) || 0;

  const logs  = db.prepare(
    'SELECT * FROM telemetry_logs WHERE device_id=? ORDER BY recorded_at DESC LIMIT ? OFFSET ?'
  ).all(req.params.id, limit, offset);

  const total = db.prepare('SELECT COUNT(*) as c FROM telemetry_logs WHERE device_id=?').get(req.params.id);
  return res.json({ success: true, total: total.c, limit, offset, data: logs });
});

// GET /api/devices/:id/anomalies?resolved=0
router.get('/:id/anomalies', (req, res) => {
  const dev = db.prepare('SELECT device_id FROM devices WHERE device_id=?').get(req.params.id);
  if (!dev) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan.' });

  const resolved = req.query.resolved === '1' ? 1 : 0;
  const rows = db.prepare(
    'SELECT * FROM anomaly_logs WHERE device_id=? AND is_resolved=? ORDER BY detected_at DESC LIMIT 200'
  ).all(req.params.id, resolved);

  return res.json({ success: true, count: rows.length, data: rows });
});

// PATCH /api/devices/:id/label
router.patch('/:id/label', (req, res) => {
  const { label, location } = req.body;
  const dev = db.prepare('SELECT device_id FROM devices WHERE device_id=?').get(req.params.id);
  if (!dev) return res.status(404).json({ success: false, message: 'Perangkat tidak ditemukan.' });

  db.prepare('UPDATE devices SET label=?, location=? WHERE device_id=?')
    .run(label||null, location||null, req.params.id);
  return res.json({ success: true, message: 'Label diperbarui.' });
});

module.exports = router;
