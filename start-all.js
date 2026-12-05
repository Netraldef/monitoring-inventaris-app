/**
 * start-all.js  —  Jalankan backend dan agent sekaligus dari satu perintah (`npm start`)
 */
'use strict';

const { spawn } = require('child_process');
const path      = require('path');
const http      = require('http');
const fs        = require('fs');

const ROOT_DIR    = __dirname;
const BACKEND_DIR = path.join(ROOT_DIR, 'backend');
const AGENT_DIR   = path.join(ROOT_DIR, 'agent');
const BACKEND_URL = 'http://localhost:3000/api';

let backendProc = null;
let agentProc   = null;
let shuttingDown = false;

function spawnService(name, cwd, args) {
  const proc = spawn(process.execPath, args, {
    cwd,
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  const prefix = `[${name}] `;
  proc.stdout.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/);
    for (const line of lines) {
      if (line.trim() !== '') console.log(`${prefix}${line}`);
    }
  });
  proc.stderr.on('data', (chunk) => {
    const lines = chunk.toString().split(/\r?\n/);
    for (const line of lines) {
      if (line.trim() !== '') console.error(`${prefix}${line}`);
    }
  });

  return proc;
}

function waitForBackend(retries = 25) {
  return new Promise((resolve) => {
    const attempt = (left) => {
      const req = http.get(BACKEND_URL, (res) => {
        res.resume();
        resolve(true);
      });
      req.on('error', () => {
        if (left <= 0 || shuttingDown) return resolve(false);
        setTimeout(() => attempt(left - 1), 400);
      });
      req.setTimeout(1000, () => {
        req.destroy();
      });
    };
    attempt(retries);
  });
}

function getJson(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
  });
}

async function hasFreshLocalAgentHeartbeat() {
  try {
    const configPath = path.join(AGENT_DIR, 'device.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (!config.device_id) return false;

    const result = await getJson(`${BACKEND_URL}/devices/${encodeURIComponent(config.device_id)}`);
    const device = result.data;
    if (!device || device.status !== 'online' || !device.last_seen_at) return false;

    let intervalSeconds = 30;
    try {
      const agentEnv = fs.readFileSync(path.join(AGENT_DIR, '.env'), 'utf8');
      const match = agentEnv.match(/^\s*HEARTBEAT_INTERVAL\s*=\s*(\d+)/m);
      if (match) intervalSeconds = parseInt(match[1], 10) || 30;
    } catch (_) {}

    const lastSeen = Date.parse(`${device.last_seen_at.replace(' ', 'T')}Z`);
    const maxAgeMs = Math.max(5000, intervalSeconds * 2500);
    const ageMs = Date.now() - lastSeen;
    return Number.isFinite(lastSeen) && ageMs >= -5000 && ageMs <= maxAgeMs;
  } catch (_) {
    return false;
  }
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[LAUNCHER] Menghentikan backend dan agent...');
  if (agentProc && !agentProc.killed) agentProc.kill('SIGINT');
  if (backendProc && !backendProc.killed) backendProc.kill('SIGINT');
  setTimeout(() => process.exit(0), 500);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

async function main() {
  let ready = await waitForBackend(0);
  if (ready) {
    console.log('[LAUNCHER] Backend sudah aktif; memakai proses yang ada.');
  } else {
    console.log('[LAUNCHER] Menjalankan Backend Server...');
    backendProc = spawnService('BACKEND', BACKEND_DIR, ['src/server.js']);
    backendProc.on('exit', (code) => {
      if (!shuttingDown) {
        console.error(`[LAUNCHER] Backend berhenti (exit code ${code}).`);
        shutdown();
      }
    });
    ready = await waitForBackend();
  }

  if (shuttingDown) return;

  if (!ready) {
    console.warn('[LAUNCHER] Backend belum merespons, tetap mencoba menjalankan Agent...');
  }

  const agentIsRunning = ready && await hasFreshLocalAgentHeartbeat();
  if (shuttingDown) return;
  if (agentIsRunning) {
    console.log('[LAUNCHER] Agent lokal sudah mengirim heartbeat terbaru; proses duplikat tidak dibuat.');
    return;
  }

  console.log('[LAUNCHER] Menjalankan Agent Telemetry...');
  agentProc = spawnService('AGENT', AGENT_DIR, ['agent.js']);
  agentProc.on('exit', (code) => {
    if (!shuttingDown) {
      console.warn(`[LAUNCHER] Agent berhenti (exit code ${code}).`);
    }
  });
}

main();
