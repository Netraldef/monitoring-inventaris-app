/**
 * app.js  —  Frontend logic untuk Monitoring Inventaris Dashboard (True Real-Time SSE)
 */
'use strict';

// Selalu arahkan ke backend Express di http://localhost:3000 secara eksplisit
// agar tetap berfungsi baik dari http://localhost:3000, Live Server, maupun file://
const BASE_URL = 'http://localhost:3000';
const API_BASE = `${BASE_URL}/api`;

let selectedDeviceId = null;
let telemetryChart = null;
let eventSource = null;
let isRefreshing = false;
let pendingRefresh = false;

// ── DOM Elements ─────────────────────────────────────────────────────────────
const elClock             = document.getElementById('clock');
const elConnDot           = document.getElementById('conn-dot');
const elConnStatus        = document.getElementById('conn-status');
const elConnBadge         = document.getElementById('conn-badge');
const elStatTotal         = document.getElementById('stat-total');
const elStatOnline        = document.getElementById('stat-online');
const elStatOffline       = document.getElementById('stat-offline');
const elStatAnomaly       = document.getElementById('stat-anomaly');
const elDeviceList        = document.getElementById('device-list');
const elDetailTitle       = document.getElementById('detail-title');
const elDetailPlaceholder = document.getElementById('detail-placeholder');
const elDetailContent     = document.getElementById('detail-content');
const elSpecGrid          = document.getElementById('spec-grid');
const elMetricsRow        = document.getElementById('metrics-row');
const elAnomalyListDev    = document.getElementById('anomaly-list-device');
const elAnomalyCountBadge = document.getElementById('anomaly-count-badge');
const elAnomalyGlobalList = document.getElementById('anomaly-global-list');
const elGlobalAnomBadge   = document.getElementById('global-anomaly-badge');
const elModalOverlay      = document.getElementById('modal-overlay');
const elModalTitle        = document.getElementById('modal-title');
const elModalBody         = document.getElementById('modal-body');

// ── Helpers ──────────────────────────────────────────────────────────────────
function updateClock() {
  elClock.textContent = new Date().toLocaleTimeString('id-ID', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatUtcTime(isoOrSql) {
  if (!isoOrSql) return '—';
  const normalized = isoOrSql.includes('T') ? isoOrSql : `${isoOrSql.replace(' ', 'T')}Z`;
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return isoOrSql;
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getCpuClass(pct) {
  if (pct == null) return '';
  if (pct >= 85) return 'high';
  if (pct >= 60) return 'mid';
  return 'low';
}

function getFillClass(pct) {
  if (pct == null) return 'fill--green';
  if (pct >= 85) return 'fill--red';
  if (pct >= 60) return 'fill--yellow';
  return 'fill--green';
}

function platformIcon(platform) {
  const p = (platform || '').toLowerCase();
  if (p.includes('win')) return '🪟';
  if (p.includes('android')) return '📱';
  if (p.includes('darwin') || p.includes('mac')) return '🍎';
  if (p.includes('linux')) return '🐧';
  return '💻';
}

function formatPlatformLabel(platform, osDistro) {
  const p = (platform || '').toLowerCase();
  const d = (osDistro || '').toLowerCase();
  if (p.includes('android') || d.includes('android')) return 'Android';
  if (p.includes('win')) return 'Windows';
  if (p.includes('darwin') || p.includes('mac')) return 'macOS';
  if (p.includes('linux')) return 'Linux';
  return platform || '—';
}

function setConnectionState(isOnline, errorMsg = '') {
  elConnDot.classList.toggle('online', isOnline);
  elConnDot.classList.toggle('offline', !isOnline);
  if (elConnStatus) {
    elConnStatus.textContent = isOnline ? 'Backend terhubung' : 'Backend terputus';
    elConnStatus.classList.toggle('online', isOnline);
    elConnStatus.classList.toggle('offline', !isOnline);
  }
  const titleText = isOnline
    ? 'Terhubung ke backend via Server-Sent Events (SSE)'
    : `Terputus dari backend${errorMsg ? ` (${errorMsg})` : ''}`;
  elConnDot.title = titleText;
  if (elConnBadge) elConnBadge.title = titleText;
}

/**
 * Update innerHTML hanya jika konten berubah, sambil menjaga posisi scroll.
 */
function updateHtmlSilent(el, nextHtml) {
  if (el.innerHTML === nextHtml) return false;
  const prevScroll = el.scrollTop;
  el.innerHTML = nextHtml;
  el.scrollTop = prevScroll;
  return true;
}

async function fetchJson(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    cache: 'no-store',
    ...options,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return res.json();
}

// ── Render: Summary & Devices ────────────────────────────────────────────────
async function loadSummary() {
  const json = await fetchJson('/dashboard/summary');
  const d = json.data || {};
  elStatTotal.textContent   = d.total_devices ?? 0;
  elStatOnline.textContent  = d.devices_online ?? 0;
  elStatOffline.textContent = d.devices_offline ?? 0;
  elStatAnomaly.textContent = d.anomalies_active ?? 0;
}

async function loadDevices() {
  const json = await fetchJson('/devices');
  const devices = json.data || [];

  if (devices.length === 0) {
    updateHtmlSilent(elDeviceList, '<div class="placeholder">Belum ada perangkat terdaftar.</div>');
    return;
  }

  // Otomatis pilih perangkat pertama jika belum ada yang dipilih
  if (!selectedDeviceId && devices.length > 0) {
    selectedDeviceId = devices[0].device_id;
  }

  const nextHtml = devices
    .map((dev) => {
      const isSelected = dev.device_id === selectedDeviceId;
      const statusCls = ['online', 'offline', 'warning'].includes(dev.status) ? dev.status : 'offline';
      const cpuText = dev.cpu_usage_pct != null ? `${Number(dev.cpu_usage_pct).toFixed(1)}%` : '—';
      const cpuCls = getCpuClass(dev.cpu_usage_pct);
      const displayName = dev.label ? `${dev.label} (${dev.hostname})` : dev.hostname || dev.device_id;

      const platformText = formatPlatformLabel(dev.platform, dev.os_distro);
      const archText = dev.arch ? ` (${dev.arch})` : '';

      return `
        <div class="device-item ${isSelected ? 'selected' : ''}" data-id="${escapeHtml(dev.device_id)}">
          <span class="device-status ${statusCls}" title="${escapeHtml(statusCls)}"></span>
          <div class="device-info">
            <div class="device-name">${platformIcon(dev.platform)} ${escapeHtml(displayName)}</div>
            <div class="device-meta">${escapeHtml(platformText + archText)} · ${escapeHtml(dev.ip_address || 'No IP')}</div>
          </div>
          <span class="device-cpu ${cpuCls}">CPU ${cpuText}</span>
        </div>
      `;
    })
    .join('');

  updateHtmlSilent(elDeviceList, nextHtml);
}

// ── Render: Device Detail ────────────────────────────────────────────────────
async function selectDevice(deviceId) {
  selectedDeviceId = deviceId;

  elDeviceList.querySelectorAll('.device-item').forEach((el) => {
    el.classList.toggle('selected', el.dataset.id === deviceId);
  });

  await loadDeviceDetail(deviceId);
}

async function loadDeviceDetail(deviceId) {
  const [detailRes, telRes] = await Promise.all([
    fetchJson(`/devices/${encodeURIComponent(deviceId)}`),
    fetchJson(`/devices/${encodeURIComponent(deviceId)}/telemetry?limit=20`),
  ]);

  const dev = detailRes.data;
  const telLogs = (telRes.data || []).slice().reverse();

  elDetailPlaceholder.classList.add('hidden');
  elDetailContent.classList.remove('hidden');

  const statusLabel = (dev.status || 'offline').toUpperCase();
  const titleHtml = `
    <span>${platformIcon(dev.platform)} ${escapeHtml(dev.hostname || dev.device_id)} — <small>${escapeHtml(statusLabel)}</small></span>
    <button class="btn btn--sm btn--ghost" id="btn-history" style="margin-left:auto">📋 Riwayat Lengkap</button>
  `;
  if (elDetailTitle.innerHTML !== titleHtml) {
    elDetailTitle.innerHTML = titleHtml;
    const btnHistory = document.getElementById('btn-history');
    if (btnHistory) {
      btnHistory.addEventListener('click', () => openHistoryModal(deviceId, dev.hostname));
    }
  }

  // Spesifikasi Hardware
  const platformLabel = formatPlatformLabel(dev.platform, dev.os_distro);
  const osValue = dev.os_distro
    ? `${dev.os_distro}${dev.os_release ? ` ${dev.os_release}` : ''}`
    : `${platformLabel}${dev.os_release ? ` ${dev.os_release}` : ''}`;

  const specs = [
    { label: 'Model / Hostname', value: dev.hostname || '—' },
    { label: 'Platform / OS', value: `${platformLabel} — ${osValue}`.trim() },
    { label: 'Arsitektur', value: dev.arch || '—' },
    { label: 'CPU / SoC', value: dev.cpu_brand || '—' },
    { label: 'Core fisik / clock nominal', value: `${dev.cpu_cores || '—'} core${dev.cpu_speed_ghz ? ` @ ${dev.cpu_speed_ghz} GHz` : ''}` },
    { label: 'RAM terpasang', value: dev.ram_total_gb != null ? `${dev.ram_total_gb} GiB` : '—' },
    { label: 'Volume sistem', value: dev.disk_total_gb != null ? `${dev.disk_total_gb} GiB` : '—' },
    { label: 'IP Address', value: dev.latest_telemetry?.ip_address || '—' },
    { label: 'MAC Address', value: dev.latest_telemetry?.mac_address || '—' },
    { label: 'Last Seen', value: formatUtcTime(dev.last_seen_at) },
  ];

  const specHtml = specs
    .map(
      (s) => `
      <div class="spec-item">
        <div class="spec-item__label">${escapeHtml(s.label)}</div>
        <div class="spec-item__value">${escapeHtml(s.value)}</div>
      </div>`
    )
    .join('');
  updateHtmlSilent(elSpecGrid, specHtml);

  // Metrik Real-time (redup jika perangkat sedang OFFLINE)
  const latest = dev.latest_telemetry;
  const isOffline = (dev.status || 'offline') !== 'online';
  let metricsHtml = '<div class="placeholder">Belum ada data telemetri.</div>';
  if (latest) {
    const metrics = [
      { label: 'CPU Usage', pct: latest.cpu_usage_pct, sub: '' },
      {
        label: 'RAM Usage',
        pct: latest.ram_usage_pct,
        sub: latest.ram_used_gb != null ? `${latest.ram_used_gb} GiB aktif` : '',
      },
      {
        label: 'Volume Sistem',
        pct: latest.disk_usage_pct,
        sub: latest.disk_used_gb != null ? `${latest.disk_used_gb} GiB terpakai` : '',
      },
    ];

    if (latest.battery_pct != null) {
      metrics.push({
        label: latest.battery_charging ? 'Baterai ⚡' : 'Baterai',
        pct: latest.battery_pct,
        sub: latest.battery_charging ? 'Sedang mengisi' : 'Tidak mengisi',
      });
    }

    const lastTelemetryAt = formatUtcTime(latest.recorded_at || dev.last_seen_at);
    const offlineNotice = isOffline
      ? `<div class="metrics-offline-note">⚠ Agent offline · angka ini adalah telemetri terakhir pada ${escapeHtml(lastTelemetryAt)}</div>`
      : '';

    metricsHtml =
      offlineNotice +
      metrics
        .map((m) => {
          const val = m.pct != null ? Number(m.pct).toFixed(1) : '—';
          const barWidth = m.pct != null ? Math.min(100, Math.max(0, Number(m.pct))) : 0;
          const fillCls = isOffline ? 'fill--muted' : getFillClass(m.pct);
          return `
            <div class="metric-card ${isOffline ? 'metric-card--offline' : ''}">
              <div class="metric-card__label">${escapeHtml(m.label)}</div>
              <div class="metric-card__value">${val}${m.pct != null ? '%' : ''}</div>
              <div class="metric-card__bar">
                <div class="metric-card__fill ${fillCls}" style="width:${barWidth}%"></div>
              </div>
              ${m.sub ? `<div class="device-meta" style="margin-top:.3rem">${escapeHtml(m.sub)}</div>` : ''}
            </div>
          `;
        })
        .join('');
  }
  updateHtmlSilent(elMetricsRow, metricsHtml);

  // Grafik Chart.js (silent update tanpa animasi ulang)
  renderTelemetryChart(telLogs);

  // Anomali perangkat ini
  const devAnoms = dev.active_anomalies || [];
  elAnomalyCountBadge.textContent = devAnoms.length;
  updateHtmlSilent(elAnomalyListDev, renderAnomalyItems(devAnoms, false));
}

function renderTelemetryChart(logs) {
  const ctx = document.getElementById('chart-telemetry').getContext('2d');
  const labels = logs.map((l) => formatUtcTime(l.recorded_at).split(' ').pop());
  const cpuData = logs.map((l) => l.cpu_usage_pct);
  const ramData = logs.map((l) => l.ram_usage_pct);
  const diskData = logs.map((l) => l.disk_usage_pct);

  if (telemetryChart) {
    telemetryChart.data.labels = labels;
    telemetryChart.data.datasets[0].data = cpuData;
    telemetryChart.data.datasets[1].data = ramData;
    telemetryChart.data.datasets[2].data = diskData;
    telemetryChart.update('none');
    return;
  }

  telemetryChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'CPU %',
          data: cpuData,
          borderColor: '#3b82f6',
          backgroundColor: 'rgba(59,130,246,0.12)',
          tension: 0.3,
          fill: true,
        },
        {
          label: 'RAM %',
          data: ramData,
          borderColor: '#22c55e',
          backgroundColor: 'rgba(34,197,94,0.08)',
          tension: 0.3,
          fill: false,
        },
        {
          label: 'Disk %',
          data: diskData,
          borderColor: '#f97316',
          backgroundColor: 'rgba(249,115,22,0.08)',
          tension: 0.3,
          fill: false,
        },
      ],
    },
    options: {
      responsive: true,
      animation: false,
      scales: {
        y: {
          min: 0,
          max: 100,
          grid: { color: 'rgba(255,255,255,0.06)' },
          ticks: { color: '#7a8099' },
        },
        x: {
          grid: { display: false },
          ticks: { color: '#7a8099', maxTicksLimit: 8 },
        },
      },
      plugins: {
        legend: {
          labels: { color: '#e2e6f0', boxWidth: 12 },
        },
      },
    },
  });
}

// ── Render: Anomalies ────────────────────────────────────────────────────────
function renderAnomalyItems(anomalies, showHostname) {
  if (!anomalies || anomalies.length === 0) {
    return '<div class="placeholder">Tidak ada anomali aktif.</div>';
  }

  return anomalies
    .map((a) => {
      const sev = ['critical', 'warning', 'info'].includes(a.severity) ? a.severity : 'info';
      const prefix = showHostname && a.hostname ? `[${a.hostname}] ` : '';
      return `
        <div class="anomaly-item ${sev}">
          <span class="anomaly-item__badge">${escapeHtml(sev)}</span>
          <div class="anomaly-item__text">
            <div class="anomaly-item__msg">${escapeHtml(prefix + a.message)}</div>
            <div class="anomaly-item__time">${escapeHtml(a.anomaly_type)} · ${formatUtcTime(a.detected_at)}</div>
          </div>
          <button class="btn btn--sm btn--resolve anomaly-item__btn" data-resolve-id="${a.id}">✓ Resolve</button>
        </div>
      `;
    })
    .join('');
}

async function handleResolveClick(e) {
  const btn = e.target.closest('[data-resolve-id]');
  if (!btn) return;
  const id = btn.dataset.resolveId;
  btn.disabled = true;
  try {
    await fetchJson(`/anomalies/${encodeURIComponent(id)}/resolve`, { method: 'PATCH' });
    await refreshAll();
  } catch (err) {
    console.error('Gagal resolve anomali:', err);
    btn.disabled = false;
  }
}

async function loadGlobalAnomalies() {
  const json = await fetchJson('/anomalies');
  const rows = json.data || [];
  elGlobalAnomBadge.textContent = rows.length;
  updateHtmlSilent(elAnomalyGlobalList, renderAnomalyItems(rows, true));
}

// ── Modal: Riwayat Telemetri Lengkap ─────────────────────────────────────────
async function openHistoryModal(deviceId, hostname) {
  elModalTitle.textContent = `Riwayat Telemetri — ${hostname || deviceId}`;
  elModalBody.innerHTML = '<div class="placeholder">Memuat riwayat...</div>';
  elModalOverlay.classList.remove('hidden');

  try {
    const json = await fetchJson(`/devices/${encodeURIComponent(deviceId)}/telemetry?limit=100`);
    const rows = json.data || [];
    if (rows.length === 0) {
      elModalBody.innerHTML = '<div class="placeholder">Belum ada data telemetri.</div>';
      return;
    }

    elModalBody.innerHTML = `
      <table class="tbl">
        <thead>
          <tr>
            <th>Waktu</th>
            <th>CPU %</th>
            <th>RAM %</th>
            <th>Disk %</th>
            <th>Baterai</th>
            <th>IP Address</th>
          </tr>
        </thead>
        <tbody>
          ${rows
            .map(
              (r) => `
            <tr>
              <td>${escapeHtml(formatUtcTime(r.recorded_at))}</td>
              <td>${r.cpu_usage_pct != null ? `${Number(r.cpu_usage_pct).toFixed(1)}%` : '—'}</td>
              <td>${r.ram_usage_pct != null ? `${Number(r.ram_usage_pct).toFixed(1)}%` : '—'}</td>
              <td>${r.disk_usage_pct != null ? `${Number(r.disk_usage_pct).toFixed(1)}%` : '—'}</td>
              <td>${r.battery_pct != null ? `${Number(r.battery_pct).toFixed(0)}%` : '—'}</td>
              <td>${escapeHtml(r.ip_address || '—')}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    `;
  } catch (err) {
    elModalBody.innerHTML = `<div class="placeholder">Gagal memuat data: ${escapeHtml(err.message)}</div>`;
  }
}

window.closeModal = function closeModal() {
  elModalOverlay.classList.add('hidden');
};

// ── Refresh Cycle & Server-Sent Events (SSE) ─────────────────────────────────
async function refreshAll() {
  if (isRefreshing) {
    pendingRefresh = true;
    return;
  }
  isRefreshing = true;

  try {
    await Promise.all([loadSummary(), loadDevices(), loadGlobalAnomalies()]);
    if (selectedDeviceId) {
      await loadDeviceDetail(selectedDeviceId);
    }
    setConnectionState(true);
  } catch (err) {
    console.error('[DASHBOARD] Gagal memuat data dari backend:', err);
    setConnectionState(false, err.message);
  } finally {
    isRefreshing = false;
    if (pendingRefresh) {
      pendingRefresh = false;
      refreshAll();
    }
  }
}

function connectStream() {
  if (eventSource) {
    eventSource.close();
  }

  eventSource = new EventSource(`${API_BASE}/stream`);

  eventSource.addEventListener('connected', () => {
    setConnectionState(true);
    refreshAll();
  });

  eventSource.addEventListener('update', () => {
    setConnectionState(true);
    refreshAll();
  });

  eventSource.onopen = () => {
    setConnectionState(true);
  };

  eventSource.onerror = () => {
    setConnectionState(false, 'Menghubungkan ulang...');
    // EventSource otomatis mencoba reconnect sesuai retry header (3 detik)
  };
}

// ── Event Delegation & Init ──────────────────────────────────────────────────
elDeviceList.addEventListener('click', (e) => {
  const item = e.target.closest('.device-item');
  if (!item || !item.dataset.id) return;
  selectDevice(item.dataset.id);
});

elAnomalyListDev.addEventListener('click', handleResolveClick);
elAnomalyGlobalList.addEventListener('click', handleResolveClick);

updateClock();
setInterval(updateClock, 1000);

refreshAll();
connectStream();
