'use strict';
const { db } = require('../db/database');

function authenticate(req, res, next) {
  const authHeader = req.headers['authorization'];
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, message: 'Header Authorization tidak valid. Format: Bearer <api_key>' });
  }
  const apiKey = authHeader.slice(7).trim();
  if (!apiKey) return res.status(401).json({ success: false, message: 'API Key kosong.' });

  const device = db.prepare('SELECT * FROM devices WHERE api_key = ?').get(apiKey);
  if (!device) return res.status(401).json({ success: false, message: 'API Key tidak valid.' });

  req.device = device;
  next();
}

module.exports = authenticate;
