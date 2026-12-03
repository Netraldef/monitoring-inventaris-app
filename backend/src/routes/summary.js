/**
 * routes/summary.js  —  dipasang di /api/dashboard
 *
 * GET /api/dashboard/summary  → ringkasan widget header dashboard
 */
'use strict';

const express = require('express');
const { db }  = require('../db/database');
const router  = express.Router();

router.get('/summary', (req, res) => {
  // Pastikan status offline diperbarui sebelum query
  const mins = parseInt(process.env.OFFLINE_THRESHOLD_MINUTES) || 5;
  db.prepare(`
    UPDATE devices SET status='offline'
    WHERE status='online'
      AND last_seen_at < datetime('now','utc','-' || ? || ' minutes')
  `).run(mins);

  const statRows = db.prepare(
    "SELECT status, COUNT(*) as c FROM devices GROUP BY status"
  ).all();
  const statusMap = { online: 0, offline: 0, warning: 0 };
  for (const r of statRows) statusMap[r.status] = r.c;

  const anomRows = db.prepare(
    "SELECT severity, COUNT(*) as c FROM anomaly_logs WHERE is_resolved=0 GROUP BY severity"
  ).all();
  const anomMap = { info: 0, warning: 0, critical: 0 };
  for (const r of anomRows) anomMap[r.severity] = r.c;

  const total = db.prepare('SELECT COUNT(*) as c FROM devices').get();

  return res.json({
    success: true,
    data: {
      total_devices:      total.c,
      devices_online:     statusMap.online,
      devices_offline:    statusMap.offline,
      devices_warning:    statusMap.warning,
      anomalies_active:   anomMap.critical + anomMap.warning + anomMap.info,
      anomalies_critical: anomMap.critical,
      anomalies_warning:  anomMap.warning,
      anomalies_info:     anomMap.info,
    },
  });
});

module.exports = router;
