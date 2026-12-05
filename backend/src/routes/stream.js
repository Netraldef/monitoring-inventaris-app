/**
 * routes/stream.js  —  GET /api/stream
 *
 * Endpoint Server-Sent Events (SSE) untuk push data real-time ke dashboard.
 */
'use strict';

const express = require('express');
const { addClient, removeClient } = require('../utils/sseClients');

const router = express.Router();

router.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  // Instruksikan browser untuk auto-reconnect dalam 3 detik jika terputus
  res.write('retry: 3000\n');
  res.write(`event: connected\ndata: ${JSON.stringify({ timestamp: new Date().toISOString() })}\n\n`);

  addClient(res);

  // Keep-alive ping setiap 15 detik agar koneksi tidak ditutup oleh proxy/browser
  const pingTimer = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      clearInterval(pingTimer);
      removeClient(res);
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(pingTimer);
    removeClient(res);
  });
});

module.exports = router;
