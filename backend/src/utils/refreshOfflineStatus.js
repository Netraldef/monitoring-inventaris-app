'use strict';

const { db } = require('../db/database');

/**
 * Ambil batas waktu offline dalam detik (default: 15 detik).
 * Mendukung OFFLINE_THRESHOLD_SECONDS, atau fallback ke OFFLINE_THRESHOLD_MINUTES.
 */
function getOfflineThresholdSeconds() {
  const secs = parseInt(process.env.OFFLINE_THRESHOLD_SECONDS, 10);
  if (!Number.isNaN(secs) && secs > 0) return secs;

  const mins = parseInt(process.env.OFFLINE_THRESHOLD_MINUTES, 10);
  if (!Number.isNaN(mins) && mins > 0) return mins * 60;

  return 15;
}

/**
 * Perbarui status perangkat menjadi 'offline' jika tidak mengirim heartbeat
 * melebihi batas waktu yang dikonfigurasi, dan catat anomali device_offline.
 */
function refreshOfflineStatus() {
  const secs = getOfflineThresholdSeconds();
  const changed = db.prepare(`
    UPDATE devices SET status='offline'
    WHERE status='online'
      AND last_seen_at < datetime('now','utc','-' || ? || ' seconds')
  `).run(secs);

  if (changed.changes > 0) {
    const offlined = db.prepare(`
      SELECT device_id FROM devices
      WHERE status='offline'
        AND last_seen_at < datetime('now','utc','-' || ? || ' seconds')
    `).all(secs);

    for (const d of offlined) {
      const dup = db.prepare(
        'SELECT id FROM anomaly_logs WHERE device_id=? AND anomaly_type=? AND is_resolved=0 LIMIT 1'
      ).get(d.device_id, 'device_offline');
      if (!dup) {
        db.prepare(`
          INSERT INTO anomaly_logs (device_id, anomaly_type, severity, message)
          VALUES (?, 'device_offline', 'critical', ?)
        `).run(d.device_id, `Perangkat tidak mengirim heartbeat selama lebih dari ${secs} detik`);
      }
    }
    return true;
  }
  return false;
}

module.exports = { refreshOfflineStatus, getOfflineThresholdSeconds };
