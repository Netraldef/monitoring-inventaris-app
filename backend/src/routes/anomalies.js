/**
 * routes/anomalies.js  —  dipasang di /api/anomalies
 *
 * GET   /api/anomalies          → semua anomali aktif lintas perangkat
 * PATCH /api/anomalies/:id/resolve  → tandai resolved
 */
'use strict';

const express = require('express');
const { db }  = require('../db/database');
const { broadcast } = require('../utils/sseClients');
const router  = express.Router();

// GET /api/anomalies
router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT a.*, d.hostname, d.platform, d.location
    FROM anomaly_logs a
    JOIN devices d ON d.device_id = a.device_id
    WHERE a.is_resolved = 0
    ORDER BY
      CASE a.severity WHEN 'critical' THEN 1 WHEN 'warning' THEN 2 ELSE 3 END,
      a.detected_at DESC
    LIMIT 500
  `).all();
  return res.json({ success: true, count: rows.length, data: rows });
});

// PATCH /api/anomalies/:id/resolve
router.patch('/:id/resolve', (req, res) => {
  const row = db.prepare('SELECT * FROM anomaly_logs WHERE id=?').get(req.params.id);
  if (!row)              return res.status(404).json({ success: false, message: 'Anomali tidak ditemukan.' });
  if (row.is_resolved)   return res.status(400).json({ success: false, message: 'Anomali sudah resolved.' });

  db.prepare(`UPDATE anomaly_logs SET is_resolved=1, resolved_at=datetime('now','utc') WHERE id=?`)
    .run(req.params.id);
  broadcast('update', {
    reason: 'anomaly_resolved',
    anomaly_id: row.id,
    device_id: row.device_id,
    timestamp: new Date().toISOString(),
  });
  return res.json({ success: true, message: 'Anomali berhasil di-resolve.' });
});

module.exports = router;
