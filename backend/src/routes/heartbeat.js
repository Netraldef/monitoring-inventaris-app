/**
 * routes/heartbeat.js  —  POST /api/heartbeat
 *
 * Menerima data telemetri dari agent setiap interval (default 30 detik).
 * Satu request → satu baris di telemetry_logs + update devices + deteksi anomali.
 * Semua dikerjakan dalam satu SQLite transaction agar atomic.
 */
'use strict';

const express      = require('express');
const { db }       = require('../db/database');
const authenticate = require('../middleware/authenticate');
const { broadcast } = require('../utils/sseClients');

const router = express.Router();

// ── Deteksi anomali ───────────────────────────────────────────────────────────
function detectAnomalies(tel, device) {
  const anomalies = [];
  const T_CPU     = parseFloat(process.env.THRESHOLD_CPU)     || 85;
  const T_RAM     = parseFloat(process.env.THRESHOLD_RAM)     || 90;
  const T_DISK    = parseFloat(process.env.THRESHOLD_DISK)    || 90;
  const T_BAT     = parseFloat(process.env.THRESHOLD_BATTERY) || 20;

  if (tel.cpu_usage_pct != null && tel.cpu_usage_pct > T_CPU) {
    anomalies.push({ anomaly_type: 'cpu_spike',
      severity: tel.cpu_usage_pct > 95 ? 'critical' : 'warning',
      metric_value: tel.cpu_usage_pct, threshold_value: T_CPU,
      message: `Penggunaan CPU ${tel.cpu_usage_pct.toFixed(1)}% melebihi batas ${T_CPU}%` });
  }
  if (tel.ram_usage_pct != null && tel.ram_usage_pct > T_RAM) {
    anomalies.push({ anomaly_type: 'ram_spike', severity: 'critical',
      metric_value: tel.ram_usage_pct, threshold_value: T_RAM,
      message: `Penggunaan RAM ${tel.ram_usage_pct.toFixed(1)}% melebihi batas ${T_RAM}%` });
  }
  if (tel.disk_usage_pct != null && tel.disk_usage_pct > T_DISK) {
    anomalies.push({ anomaly_type: 'disk_critical', severity: 'critical',
      metric_value: tel.disk_usage_pct, threshold_value: T_DISK,
      message: `Penggunaan Disk ${tel.disk_usage_pct.toFixed(1)}% melebihi batas ${T_DISK}%` });
  }
  if (tel.battery_pct != null && tel.battery_charging === 0 && tel.battery_pct < T_BAT) {
    anomalies.push({ anomaly_type: 'battery_low',
      severity: tel.battery_pct < 10 ? 'critical' : 'warning',
      metric_value: tel.battery_pct, threshold_value: T_BAT,
      message: `Baterai ${tel.battery_pct.toFixed(0)}% di bawah ${T_BAT}% dan tidak charging` });
  }

  // Deteksi perubahan IP
  const last = db.prepare(
    'SELECT ip_address FROM telemetry_logs WHERE device_id=? ORDER BY recorded_at DESC LIMIT 1'
  ).get(device.device_id);
  if (last && last.ip_address && tel.ip_address && last.ip_address !== tel.ip_address) {
    anomalies.push({ anomaly_type: 'ip_change', severity: 'info',
      metric_value: null, threshold_value: null,
      message: `IP berubah dari ${last.ip_address} menjadi ${tel.ip_address}` });
  }

  return anomalies;
}

// ── POST /api/heartbeat ───────────────────────────────────────────────────────
router.post('/', authenticate, (req, res) => {
  const device = req.device;
  const { cpu_usage_pct, ram_used_gb, ram_usage_pct, disk_used_gb, disk_usage_pct,
          battery_pct, battery_charging, ip_address, mac_address } = req.body;

  if (cpu_usage_pct == null) {
    return res.status(400).json({ success: false, message: 'Field cpu_usage_pct wajib diisi.' });
  }

  const tel = {
    cpu_usage_pct:    cpu_usage_pct    ?? null,
    ram_used_gb:      ram_used_gb      ?? null,
    ram_usage_pct:    ram_usage_pct    ?? null,
    disk_used_gb:     disk_used_gb     ?? null,
    disk_usage_pct:   disk_usage_pct   ?? null,
    battery_pct:      battery_pct      ?? null,
    battery_charging: battery_charging ?? null,
    ip_address:       ip_address       ?? null,
    mac_address:      mac_address      ?? null,
  };

  try {
    const process = db.transaction(() => {
      // 1. Simpan telemetri
      db.prepare(`
        INSERT INTO telemetry_logs
          (device_id, cpu_usage_pct, ram_used_gb, ram_usage_pct,
           disk_used_gb, disk_usage_pct, battery_pct, battery_charging,
           ip_address, mac_address)
        VALUES (?,?,?,?,?,?,?,?,?,?)
      `).run(device.device_id, tel.cpu_usage_pct, tel.ram_used_gb, tel.ram_usage_pct,
             tel.disk_used_gb, tel.disk_usage_pct, tel.battery_pct, tel.battery_charging,
             tel.ip_address, tel.mac_address);

      // 2. Tandai device online
      db.prepare(`UPDATE devices SET status='online', last_seen_at=datetime('now','utc') WHERE device_id=?`)
        .run(device.device_id);

      // 3. Deteksi & simpan anomali (skip duplikasi jenis yang masih aktif)
      const anomalies = detectAnomalies(tel, device);
      const insAnomaly = db.prepare(`
        INSERT INTO anomaly_logs (device_id, anomaly_type, severity, metric_value, threshold_value, message)
        VALUES (?,?,?,?,?,?)
      `);
      const alwaysLog = new Set(['ip_change', 'device_offline']);

      for (const a of anomalies) {
        if (!alwaysLog.has(a.anomaly_type)) {
          const dup = db.prepare(
            'SELECT id FROM anomaly_logs WHERE device_id=? AND anomaly_type=? AND is_resolved=0 LIMIT 1'
          ).get(device.device_id, a.anomaly_type);
          if (dup) continue;
        }
        insAnomaly.run(device.device_id, a.anomaly_type, a.severity,
                       a.metric_value, a.threshold_value, a.message);
        console.log(`[ANOMALY] ${device.hostname} | ${a.anomaly_type} | ${a.message}`);
      }

      return anomalies;
    });

    const detected = process();

    broadcast('update', {
      reason: 'heartbeat',
      device_id: device.device_id,
      timestamp: new Date().toISOString(),
    });

    return res.status(200).json({
      success: true, message: 'Heartbeat diterima.', timestamp: new Date().toISOString(),
      anomalies_detected: detected.length,
      anomalies: detected.map(a => ({ type: a.anomaly_type, severity: a.severity, message: a.message })),
    });

  } catch (err) {
    console.error('[HEARTBEAT] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Kesalahan server saat memproses heartbeat.' });
  }
});

module.exports = router;
