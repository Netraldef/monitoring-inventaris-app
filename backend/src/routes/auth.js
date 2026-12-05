/**
 * routes/auth.js  —  POST /api/auth/register
 *
 * Alur:
 *  1. Agent baru kirim device_id (UUID) + data inventaris hardware/OS
 *  2. Jika device_id belum ada  → buat api_key baru, simpan, kembalikan ke agent
 *  3. Jika device_id sudah ada  → update inventaris, kembalikan api_key lama
 *
 * Tidak memerlukan autentikasi (agent belum punya api_key saat registrasi).
 */
'use strict';

const express = require('express');
const crypto  = require('crypto');
const { db }  = require('../db/database');
const { broadcast } = require('../utils/sseClients');

const router = express.Router();

router.post('/register', (req, res) => {
  const {
    device_id, hostname, platform, arch,
    os_distro, os_release,
    cpu_brand, cpu_cores, cpu_speed_ghz,
    ram_total_gb, disk_total_gb,
  } = req.body;

  if (!device_id) {
    return res.status(400).json({ success: false, message: 'Field device_id wajib diisi.' });
  }

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (!uuidRe.test(device_id)) {
    return res.status(400).json({ success: false, message: 'Format device_id tidak valid (harus UUID v4).' });
  }

  try {
    const existing = db.prepare('SELECT device_id, api_key, hostname FROM devices WHERE device_id = ?').get(device_id);

    if (existing) {
      // Update spesifikasi terbaru (misalnya setelah upgrade hardware)
      db.prepare(`
        UPDATE devices SET
          hostname=?, platform=?, arch=?, os_distro=?, os_release=?,
          cpu_brand=?, cpu_cores=?, cpu_speed_ghz=?, ram_total_gb=?, disk_total_gb=?
        WHERE device_id=?
      `).run(hostname, platform, arch, os_distro, os_release,
             cpu_brand, cpu_cores, cpu_speed_ghz, ram_total_gb, disk_total_gb,
             device_id);

      console.log(`[AUTH] Re-registrasi: ${existing.hostname} (${device_id})`);
      broadcast('update', { reason: 'device_registered', device_id, timestamp: new Date().toISOString() });
      return res.status(200).json({
        success: true, message: 'Data inventaris diperbarui.',
        api_key: existing.api_key, device_id,
      });
    }

    // Device baru — buat api_key kriptografis (64 karakter hex)
    const apiKey = crypto.randomBytes(32).toString('hex');

    db.prepare(`
      INSERT INTO devices (
        device_id, api_key, hostname, platform, arch,
        os_distro, os_release, cpu_brand, cpu_cores, cpu_speed_ghz,
        ram_total_gb, disk_total_gb, status
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'offline')
    `).run(
      device_id, apiKey,
      hostname||null, platform||null, arch||null,
      os_distro||null, os_release||null,
      cpu_brand||null, cpu_cores||null, cpu_speed_ghz||null,
      ram_total_gb||null, disk_total_gb||null,
    );

    console.log(`[AUTH] Perangkat baru terdaftar: ${hostname} (${device_id})`);
    broadcast('update', { reason: 'device_registered', device_id, timestamp: new Date().toISOString() });
    return res.status(201).json({
      success: true, message: 'Perangkat berhasil didaftarkan.',
      api_key: apiKey, device_id,
    });

  } catch (err) {
    console.error('[AUTH] Error:', err.message);
    return res.status(500).json({ success: false, message: 'Kesalahan server saat registrasi.' });
  }
});

module.exports = router;
