/**
 * app.js  —  Frontend logic untuk Monitoring Inventaris Dashboard
 */
'use strict';

// Gunakan origin saat ini jika dilayani langsung oleh backend (port 3000),
// atau fallback ke http://localhost:3000/api jika dibuka lewat Live Server / static server lain.
const API_BASE =
  window.location.protocol.startsWith('http') && window.location.port === '3000'
    ? `${window.location.origin}/api`
    : 'http://localhost:3000/api';

const REFRESH_INTERVAL_MS = 10000;
const CHART_UI_FONT = "'Plus Jakarta Sans', sans-serif";
const CHART_TECH_FONT = "'JetBrains Mono', monospace";

let selectedDeviceId = null;
let telemetryChart = null;
let refreshTimer = null;

// ── DOM Elements ─────────────────────────────────────────────────────────────
const elClock             = document.getElementById('clock');
const elConnDot           = document.getElementById('conn-dot');
const elStatTotal         = document.getElementById('stat-total');
const elStatOnline        = document.getElementById('stat-online');
const elStatOffline       = document.getElementById('stat-offline');
const elStatAnomaly       = document.getElementById('stat-anomaly');
const elDeviceList        = document.getElementById('device-list');
const elBtnRefresh        = document.getElementById('btn-refresh');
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
  // SQLite datetime('now','utc') menghasilkan 'YYYY-MM-DD HH:MM:SS' tanpa zona waktu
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

async function fetchJson(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options);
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
    elDeviceList.innerHTML = '<div class="placeholder">Belum ada perangkat terdaftar.</div>';
    return;
  }

  elDeviceList.innerHTML = devices
    .map((dev) => {
      const isSelected = dev.device_id === selectedDeviceId;
      const statusCls = ['online', 'offline', 'warning'].includes(dev.status) ? dev.status : 'offline';
      const cpuText = dev.cpu_usage_pct != null ? `${Number(dev.cpu_usage_pct).toFixed(1)}%` : '—';
      const cpuCls = getCpuClass(dev.cpu_usage_pct);
      const displayName = dev.label ? `${dev.label} (${dev.hostname})` : dev.hostname || dev.device_id;

      return `
        <div class="device-item ${isSelected ? 'selected' : ''}" data-id="${escapeHtml(dev.device_id)}">
          <span class="device-status ${statusCls}" title="${escapeHtml(statusCls)}"></span>
          <div class="device-info">
            <div class="device-name">${escapeHtml(displayName)}</div>
            <div class="device-meta">${escapeHtml(dev.platform || '—')} · ${escapeHtml(dev.ip_address || 'No IP')}</div>
          </div>
          <span class="device-cpu ${cpuCls}">CPU ${cpuText}</span>
        </div>
      `;
    })
    .join('');

  elDeviceList.querySelectorAll('.device-item').forEach((item) => {
    item.addEventListener('click', () => {
      selectDevice(item.dataset.id);
    });
  });

  // Otomatis pilih perangkat pertama jika belum ada yang dipilih
  if (!selectedDeviceId && devices.length > 0) {
    selectDevice(devices[0].device_id);
  }
}

// ── Render: Device Detail ────────────────────────────────────────────────────
async function selectDevice(deviceId) {
  selectedDeviceId = deviceId;

  // Highlight item aktif di sidebar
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
  const telLogs = (telRes.data || []).slice().reverse(); // urutkan lama -> baru untuk grafik

  elDetailPlaceholder.classList.add('hidden');
  elDetailContent.classList.remove('hidden');

  const statusLabel = (dev.status || 'offline').toUpperCase();
  elDetailTitle.innerHTML = `
    <span>${escapeHtml(dev.hostname || dev.device_id)} — <small>${escapeHtml(statusLabel)}</small></span>
    <button class="btn btn--sm btn--ghost" id="btn-history">Riwayat Lengkap</button>
  `;
  const btnHistory = document.getElementById('btn-history');
  if (btnHistory) {
    btnHistory.addEventListener('click', () => openHistoryModal(deviceId, dev.hostname));
  }

  // Spesifikasi Hardware
  const specs = [
    { label: 'OS / Distro', value: `${dev.os_distro || dev.platform || '—'} ${dev.os_release || ''}`.trim() },
    { label: 'Arsitektur', value: dev.arch || '—' },
    { label: 'CPU', value: dev.cpu_brand || '—' },
    { label: 'Core / Speed', value: `${dev.cpu_cores || '—'} cores @ ${dev.cpu_speed_ghz || '—'} GHz` },
    { label: 'Total RAM', value: dev.ram_total_gb != null ? `${dev.ram_total_gb} GB` : '—' },
    { label: 'Total Disk', value: dev.disk_total_gb != null ? `${dev.disk_total_gb} GB` : '—' },
    { label: 'IP Address', value: dev.latest_telemetry?.ip_address || '—' },
    { label: 'Last Seen', value: formatUtcTime(dev.last_seen_at) },
  ];

  elSpecGrid.innerHTML = specs
    .map(
      (s) => `
      <div class="spec-item">
        <div class="spec-item__label">${escapeHtml(s.label)}</div>
        <div class="spec-item__value">${escapeHtml(s.value)}</div>
      </div>`
    )
    .join('');

  // Metrik Real-time
  const latest = dev.latest_telemetry;
  if (!latest) {
    elMetricsRow.innerHTML = '<div class="placeholder">Belum ada data telemetri.</div>';
  } else {
    const metrics = [
      { label: 'CPU Usage', pct: latest.cpu_usage_pct, sub: '' },
      {
        label: 'RAM Usage',
        pct: latest.ram_usage_pct,
        sub: latest.ram_used_gb != null ? `${latest.ram_used_gb} GB terpakai` : '',
      },
      {
        label: 'Disk Usage',
        pct: latest.disk_usage_pct,
        sub: latest.disk_used_gb != null ? `${latest.disk_used_gb} GB terpakai` : '',
      },
    ];

    if (latest.battery_pct != null) {
      metrics.push({
        label: 'Baterai',
        pct: latest.battery_pct,
        sub: latest.battery_charging ? 'Sedang mengisi' : 'Tidak mengisi',
      });
    }

    elMetricsRow.innerHTML = metrics
      .map((m) => {
        const val = m.pct != null ? Number(m.pct).toFixed(1) : '—';
        const barWidth = m.pct != null ? Math.min(100, Math.max(0, Number(m.pct))) : 0;
        const fillCls = getFillClass(m.pct);
        return `
          <div class="metric-card">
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

  // Grafik Chart.js
  renderTelemetryChart(telLogs);

  // Anomali perangkat ini
  const devAnoms = dev.active_anomalies || [];
  elAnomalyCountBadge.textContent = devAnoms.length;
  elAnomalyListDev.innerHTML = renderAnomalyItems(devAnoms, false);
  attachResolveHandlers(elAnomalyListDev);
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
          borderColor: '#2563eb',
          backgroundColor: 'rgba(37,99,235,0.10)',
          tension: 0.3,
          fill: true,
        },
        {
          label: 'RAM %',
          data: ramData,
          borderColor: '#10b981',
          backgroundColor: 'rgba(16,185,129,0.08)',
          tension: 0.3,
          fill: false,
        },
        {
          label: 'Disk %',
          data: diskData,
          borderColor: '#d97706',
          backgroundColor: 'rgba(217,119,6,0.08)',
          tension: 0.3,
          fill: false,
        },
      ],
    },
    options: {
      responsive: true,
      animation: false,
      font: { family: CHART_UI_FONT },
      scales: {
        y: {
          min: 0,
          max: 100,
          grid: { color: '#e2e5e9' },
          ticks: { color: '#64748b', font: { family: CHART_TECH_FONT, size: 11 } },
        },
        x: {
          grid: { display: false },
          ticks: { color: '#64748b', maxTicksLimit: 8, font: { family: CHART_TECH_FONT, size: 10 } },
        },
      },
      plugins: {
        legend: {
          labels: { color: '#475569', boxWidth: 12, font: { family: CHART_UI_FONT, size: 11, weight: '600' } },
        },
      },
    },
  });

  if (document.fonts?.ready) {
    document.fonts.ready.then(() => telemetryChart?.update('none'));
  }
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
          <button class="btn btn--sm btn--resolve anomaly-item__btn" data-resolve-id="${a.id}">Resolve</button>
        </div>
      `;
    })
    .join('');
}

function attachResolveHandlers(container) {
  container.querySelectorAll('[data-resolve-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.resolveId;
      btn.disabled = true;
      try {
        await fetchJson(`/anomalies/${encodeURIComponent(id)}/resolve`, { method: 'PATCH' });
        await refreshAll();
      } catch (err) {
        console.error('Gagal resolve anomali:', err);
        btn.disabled = false;
      }
    });
  });
}

async function loadGlobalAnomalies() {
  const json = await fetchJson('/anomalies');
  const rows = json.data || [];
  elGlobalAnomBadge.textContent = rows.length;
  elAnomalyGlobalList.innerHTML = renderAnomalyItems(rows, true);
  attachResolveHandlers(elAnomalyGlobalList);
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

// ── Refresh Cycle ────────────────────────────────────────────────────────────
async function refreshAll() {
  try {
    await Promise.all([loadSummary(), loadDevices(), loadGlobalAnomalies()]);
    if (selectedDeviceId) {
      await loadDeviceDetail(selectedDeviceId);
    }
    elConnDot.classList.add('online');
    elConnDot.classList.remove('offline');
    elConnDot.title = 'Terhubung ke backend';
  } catch (err) {
    console.error('[DASHBOARD] Gagal terhubung ke backend:', err);
    elConnDot.classList.add('offline');
    elConnDot.classList.remove('online');
    elConnDot.title = `Terputus (${err.message})`;
  }
}

// ── Init ─────────────────────────────────────────────────────────────────────
updateClock();
setInterval(updateClock, 1000);

elBtnRefresh.addEventListener('click', () => {
  refreshAll();
});

refreshAll();
refreshTimer = setInterval(refreshAll, REFRESH_INTERVAL_MS);
