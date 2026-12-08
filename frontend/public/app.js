/* Solar Ops dashboard — framework-free UI on top of the meter API. */
(() => {
  'use strict';

  const API_BASE = window.location.protocol === 'file:' ? 'http://localhost:3000' : '/api';
  const INTERVAL_MIN = 5;
  const INTERVAL_MS = INTERVAL_MIN * 60_000;

  const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  const THAI_DAYS = ['อา.', 'จ.', 'อ.', 'พ.', 'พฤ.', 'ศ.', 'ส.'];

  const $ = (selector) => document.querySelector(selector);
  const pad = (value) => String(value).padStart(2, '0');

  const state = {
    devices: [],
    deviceId: null,
    meta: null,
    tzOffset: '+07:00',
    tzMinutes: 420,
    datasetFrom: null,
    datasetTo: null,
    from: null,
    to: null,
    readings: null,
    daily: null,
    alerts: [],
    chart: null,
    seq: 0,
  };

  /* ---------- formatting ---------- */

  const nf = (value, digits = 0) => {
    if (value === null || value === undefined || Number.isNaN(Number(value))) return '—';
    return new Intl.NumberFormat('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(Number(value));
  };

  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[char]));

  function isoParts(iso) {
    const [date, time = '00:00:00'] = String(iso).split('T');
    const [year, month, day] = date.split('-').map(Number);
    const [hour, minute] = time.split(':').map(Number);
    return { year, month, day, hour, minute };
  }

  const fmtDay = (iso) => {
    const p = isoParts(iso);
    return `${p.day} ${THAI_MONTHS[p.month - 1]}`;
  };

  const fmtDayLong = (iso) => {
    const p = isoParts(iso);
    return `${p.day} ${THAI_MONTHS[p.month - 1]} ${p.year}`;
  };

  const fmtTime = (iso) => {
    const p = isoParts(iso);
    return `${pad(p.hour)}:${pad(p.minute)}`;
  };

  const fmtDateTime = (iso) => `${fmtDay(iso)} ${fmtTime(iso)}`;

  const weekday = (iso) => {
    const p = isoParts(iso);
    return THAI_DAYS[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  };

  const wallIso = (ms) => {
    const shifted = new Date(ms + state.tzMinutes * 60_000);
    return `${shifted.toISOString().slice(0, 19)}${state.tzOffset}`;
  };

  function wallClock(ms) {
    const shifted = new Date(ms + state.tzMinutes * 60_000);
    return {
      day: shifted.getUTCDate(),
      month: shifted.getUTCMonth(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      weekday: shifted.getUTCDay(),
    };
  }

  const flagLabel = (flag) => ({
    negative_power: 'ค่ากำลังไฟติดลบ',
    missing_power: 'ไม่มีค่ากำลังไฟ',
    unreadable_power: 'ค่ากำลังไฟอ่านไม่ได้',
    voltage_out_of_range: 'แรงดันนอกช่วง',
    missing_voltage: 'ไม่มีค่าแรงดัน',
    unreadable_voltage: 'ค่าแรงดันอ่านไม่ได้',
    unknown_status: 'สถานะไม่รู้จัก',
  }[flag] ?? flag);

  const statusLabel = (status) => ({
    OK: 'ปกติ',
    FAULT: 'FAULT',
    ERROR: 'ERROR',
    OFFLINE: 'OFFLINE',
    UNKNOWN: 'UNKNOWN',
  }[status] ?? status ?? '—');

  /* ---------- API ---------- */

  async function api(path, params = {}) {
    const url = new URL(API_BASE + path, window.location.origin);
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, value);
      }
    }
    const response = await fetch(url, { headers: { accept: 'application/json' } });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const body = await response.json();
        message = body.error?.message ?? message;
      } catch {
        /* keep the status message */
      }
      throw new Error(message);
    }
    return response.json();
  }

  /* ---------- chart plugins ---------- */

  function registerChartPlugins() {
    if (!window.Chart || window.Chart.__solarOpsRegistered) return;
    window.Chart.__solarOpsRegistered = true;

    window.Chart.register({
      id: 'statusBands',
      beforeDatasetsDraw(chart) {
        const bands = chart.$statusBands ?? [];
        const { ctx, chartArea } = chart;
        if (!chartArea || bands.length === 0) return;
        for (const band of bands) {
          const x1 = Math.max(chartArea.left, chart.scales.x.getPixelForValue(band.from));
          const x2 = Math.min(chartArea.right, chart.scales.x.getPixelForValue(band.to));
          if (x2 <= x1) continue;
          ctx.save();
          ctx.fillStyle = band.severity === 'bad' ? 'rgba(180,35,24,0.10)' : 'rgba(180,83,9,0.13)';
          ctx.fillRect(x1, chartArea.top, x2 - x1, chartArea.bottom - chartArea.top);
          ctx.restore();
        }
      },
    });

    window.Chart.register({
      id: 'dayLines',
      beforeDatasetsDraw(chart) {
        const lines = chart.$dayLines ?? [];
        const { ctx, chartArea } = chart;
        if (!chartArea || lines.length === 0) return;
        ctx.save();
        ctx.strokeStyle = 'rgba(15,31,25,0.09)';
        ctx.setLineDash([3, 4]);
        ctx.lineWidth = 1;
        for (const value of lines) {
          const x = chart.scales.x.getPixelForValue(value);
          if (x < chartArea.left || x > chartArea.right) continue;
          ctx.beginPath();
          ctx.moveTo(x, chartArea.top);
          ctx.lineTo(x, chartArea.bottom);
          ctx.stroke();
        }
        ctx.restore();
      },
    });
  }

  /* ---------- render: chrome ---------- */

  function renderChrome() {
    const from = state.datasetFrom ?? state.from;
    const to = state.datasetTo ?? state.to;
    if (from && to) {
      $('#datasetRange').textContent = `${fmtDay(from)} – ${fmtDayLong(to)}`;
    }
    $('#tzLabel').textContent = `UTC${state.tzOffset}`;
  }

  function renderDevices() {
    const picker = $('#devicePicker');
    picker.innerHTML = state.devices
      .map((device) => {
        const status = device.last_status ?? 'UNKNOWN';
        const dot = status === 'OK' ? 'ok' : status === 'ERROR' ? 'bad' : 'warn';
        const active = device.device_id === state.deviceId ? ' is-active' : '';
        return `
          <button type="button" class="device-btn${active}" data-device="${esc(device.device_id)}"
                  aria-pressed="${device.device_id === state.deviceId}">
            <span class="status-dot ${dot}" aria-hidden="true"></span>
            <span class="device-main">
              <span class="device-name">${esc(device.device_id)}</span>
              <span class="device-status">${esc(statusLabel(status))} · ${esc(device.display_name)}</span>
            </span>
          </button>`;
      })
      .join('');
  }

  function renderPresets() {
    const presets = [
      { id: 'all', label: 'ทั้งหมด' },
      { id: '24h', label: '24 ชม.' },
      { id: 'lastday', label: 'วันสุดท้าย' },
    ];
    const container = $('#presets');
    if (container.dataset.ready !== 'true') {
      container.innerHTML = presets
        .map((preset) => `<button type="button" class="preset" data-preset="${preset.id}">${preset.label}</button>`)
        .join('');
      container.dataset.ready = 'true';
    }
    const current = matchPreset();
    container.querySelectorAll('.preset').forEach((button) => {
      const active = button.dataset.preset === current;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  function matchPreset() {
    if (!state.datasetFrom || !state.datasetTo) return null;
    const fromMs = Date.parse(state.from);
    const toMs = Date.parse(state.to);
    const near = (a, b) => Math.abs(a - b) <= 60_000;
    if (near(fromMs, Date.parse(state.datasetFrom)) && near(toMs, Date.parse(state.datasetTo))) return 'all';
    if (near(toMs, Date.parse(state.datasetTo)) && near(fromMs, Date.parse(state.datasetTo) - 24 * 3600_000)) return '24h';
    if (
      near(toMs, Date.parse(state.datasetTo)) &&
      near(fromMs, Date.parse(`${state.datasetTo.slice(0, 10)}T00:00:00${state.tzOffset}`))
    ) {
      return 'lastday';
    }
    return null;
  }

  /* ---------- render: KPIs ---------- */

  const ICONS = {
    bolt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2.5 4.5 13.5H11l-1 8 8.5-11H12l1-8Z"/></svg>',
    trend: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17l5.5-5.5 3.5 3.5L21 6"/><path d="M15.5 6H21v5.5"/></svg>',
    gauge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 18a8 8 0 1 1 16 0"/><path d="M12 18l4.2-6.2"/><circle cx="12" cy="18" r="1.4"/></svg>',
    wave: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12h4l2.5-6 3.5 12 3-8 2 2h5"/></svg>',
    shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5.5c0 4.4-3 7.7-7 9.5-4-1.8-7-5.1-7-9.5V6l7-3Z"/><path d="m9 12 2 2 4-4"/></svg>',
  };

  function kpiCard({ label, value, unit, sub, icon, variant = '' }) {
    const unitMarkup = unit && value !== '—' ? `<span class="unit">${unit}</span>` : '';
    return `
      <div class="kpi ${variant}">
        <div class="kpi-top">
          <span class="kpi-label">${label}</span>
          <span class="kpi-icon" aria-hidden="true">${ICONS[icon]}</span>
        </div>
        <div class="kpi-value">${value}${unitMarkup}</div>
        <div class="kpi-sub">${sub}</div>
      </div>`;
  }

  function expectedSlots() {
    const span = Date.parse(state.to) - Date.parse(state.from);
    if (!Number.isFinite(span) || span < 0) return 0;
    return Math.floor(span / INTERVAL_MS) + 1;
  }

  function renderKpis() {
    const summary = state.readings?.summary;
    const points = state.readings?.readings ?? [];
    if (!summary) {
      $('#kpis').innerHTML = '';
      return;
    }

    const powered = points.filter((point) => point.power_w !== null && point.power_w > 0);
    const averagePower = powered.length
      ? powered.reduce((sum, point) => sum + point.power_w, 0) / powered.length
      : null;

    let peak = null;
    for (const point of points) {
      const value = point.peak_power_w ?? point.power_w;
      if (value !== null && value !== undefined && (peak === null || value > peak.power)) {
        peak = { power: value, t: point.t };
      }
    }

    const expected = expectedSlots();
    const coverage = expected ? Math.min(100, (summary.samples / expected) * 100) : null;

    $('#kpis').innerHTML = [
      kpiCard({
        label: 'พลังงานที่ผลิตได้',
        value: nf(summary.energy_kwh, 2),
        unit: 'kWh',
        sub: 'ช่วงที่เลือก · จากมิเตอร์สะสม',
        icon: 'bolt',
        variant: 'is-accent',
      }),
      kpiCard({
        label: 'กำลังไฟสูงสุด',
        value: nf(summary.peak_power_w, 0),
        unit: 'W',
        sub: peak ? `${fmtDay(peak.t)} เวลา ${fmtTime(peak.t)}` : '—',
        icon: 'trend',
      }),
      kpiCard({
        label: 'กำลังไฟเฉลี่ย (เมื่อผลิต)',
        value: nf(averagePower, 0),
        unit: 'W',
        sub: `${nf(powered.length)} ตัวอย่างที่มีกำลังไฟ`,
        icon: 'gauge',
      }),
      kpiCard({
        label: 'แรงดันไฟฟ้าเฉลี่ย',
        value: nf(summary.avg_voltage_v, 1),
        unit: 'V',
        sub: summary.min_voltage_v === null || summary.max_voltage_v === null
          ? 'ไม่มีข้อมูล'
          : `${nf(summary.min_voltage_v, 1)} – ${nf(summary.max_voltage_v, 1)} V`,
        icon: 'wave',
      }),
      kpiCard({
        label: 'ความครบถ้วนของข้อมูล',
        value: coverage === null ? '—' : nf(coverage, 1),
        unit: '%',
        sub: `${nf(summary.samples)} / ${nf(expected)} ตัวอย่าง`,
        icon: 'shield',
        variant: coverage !== null && coverage < 98 ? 'is-warn' : '',
      }),
    ].join('');

    $('#kpis').setAttribute('aria-busy', 'false');
  }

  /* ---------- render: chart ---------- */

  function buildChartItems(points, stepMs) {
    const items = [];
    let previous = null;
    for (const point of points) {
      const ms = Date.parse(point.t);
      if (previous !== null && ms - previous > stepMs * 1.5) {
        items.push({ x: previous + stepMs, y: null, gap: true });
      }
      items.push({ x: ms, y: point.power_w, point });
      previous = ms;
    }
    return items;
  }

  function buildTicks(fromMs, toMs) {
    const spanMinutes = (toMs - fromMs) / 60_000;
    const steps = [15, 30, 60, 120, 180, 360, 720, 1440, 2880];
    const step = steps.find((candidate) => spanMinutes / candidate <= 8) ?? 2880;
    const offset = state.tzMinutes * 60_000;
    const first = Math.ceil((fromMs + offset) / (step * 60_000)) * (step * 60_000) - offset;
    const values = [];
    for (let value = first; value <= toMs; value += step * 60_000) {
      values.push(value);
    }
    return { values, stepMinutes: step };
  }

  function renderChart() {
    const canvas = $('#powerChart');
    const empty = $('#chartEmpty');
    const points = state.readings?.readings ?? [];
    const hasData = points.some((point) => point.power_w !== null && point.power_w !== undefined);

    if (state.chart) {
      state.chart.destroy();
      state.chart = null;
    }
    empty.hidden = hasData;
    canvas.style.visibility = hasData ? 'visible' : 'hidden';
    if (!hasData) return;

    if (!window.Chart) {
      empty.hidden = false;
      empty.querySelector('strong').textContent = 'โหลดไลบรารีกราฟไม่สำเร็จ';
      empty.querySelector('span').textContent = 'กรุณารีเฟรชหน้าเว็บ';
      return;
    }

    registerChartPlugins();

    const bucketMs = (state.readings.bucket_seconds ?? 0) * 1000;
    const stepMs = bucketMs || INTERVAL_MS;
    const items = buildChartItems(points, stepMs);
    const fromMs = Math.min(Date.parse(state.from), items[0].x);
    const toMs = Math.max(Date.parse(state.to), items[items.length - 1].x);

    // Status bands.
    const bands = [];
    let run = null;
    for (const item of items) {
      if (item.point && item.point.status !== 'OK') {
        const severity = item.point.status === 'ERROR' ? 'bad' : 'warn';
        if (!run) {
          run = { from: item.x, to: item.x, severity };
        } else {
          run.to = item.x;
          if (severity === 'bad') run.severity = 'bad';
        }
      } else if (run) {
        bands.push(run);
        run = null;
      }
    }
    if (run) bands.push(run);
    const half = (items.length > 1 ? items[1].x - items[0].x : stepMs) / 2;
    for (const band of bands) {
      band.from -= half;
      band.to += half;
    }

    // Day separators at local midnight.
    const days = [...new Set(points.map((point) => point.t.slice(0, 10)))];
    const dayLines = days
      .slice(1)
      .map((day) => Date.parse(`${day}T00:00:00${state.tzOffset}`))
      .filter((value) => value > fromMs && value < toMs);

    const { values: tickValues } = buildTicks(fromMs, toMs);
    const spanMs = toMs - fromMs;
    const chart = new window.Chart(canvas, {
      type: 'line',
      data: {
        datasets: [
          {
            data: items.map((item) => ({ x: item.x, y: item.y })),
            borderColor: '#0f7b5c',
            borderWidth: 1.6,
            pointRadius: 0,
            pointHoverRadius: 4,
            pointHoverBorderWidth: 2,
            pointHoverBorderColor: '#ffffff',
            pointHoverBackgroundColor: '#0f7b5c',
            pointHitRadius: 10,
            tension: 0.25,
            cubicInterpolationMode: 'monotone',
            spanGaps: false,
            fill: true,
            backgroundColor: (context) => {
              const { ctx, chartArea } = context.chart;
              if (!chartArea) return 'rgba(15,123,92,0.08)';
              const gradient = ctx.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
              gradient.addColorStop(0, 'rgba(15,123,92,0.20)');
              gradient.addColorStop(0.7, 'rgba(15,123,92,0.04)');
              gradient.addColorStop(1, 'rgba(15,123,92,0)');
              return gradient;
            },
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        parsing: false,
        normalized: true,
        animation: { duration: 400 },
        interaction: { mode: 'index', intersect: false },
        layout: { padding: { top: 6, right: 10, bottom: 0, left: 2 } },
        plugins: {
          legend: { display: false },
          tooltip: {
            mode: 'index',
            intersect: false,
            backgroundColor: '#0f1f19',
            titleColor: '#f3f7f5',
            bodyColor: '#c9d8d1',
            borderColor: 'rgba(255,255,255,0.12)',
            borderWidth: 1,
            padding: 11,
            cornerRadius: 9,
            displayColors: false,
            filter: (item) => item.parsed.y !== null && item.parsed.y !== undefined,
            callbacks: {
              title: (context) => {
                const item = items[context[0].dataIndex];
                return item ? fmtDateTime(item.point?.t ?? wallIso(item.x)) : '';
              },
              label: (context) => `${nf(context.parsed.y, 0)} W`,
              afterBody: (context) => {
                const item = items[context[0].dataIndex];
                if (!item?.point) return '';
                const lines = [`สถานะ: ${statusLabel(item.point.status)}`];
                const flags = item.point.quality_flags ?? [];
                if (flags.length > 0) lines.push(`หมายเหตุ: ${flags.map(flagLabel).join(', ')}`);
                return lines;
              },
            },
          },
        },
        scales: {
          x: {
            type: 'linear',
            min: fromMs,
            max: toMs,
            grid: { display: false },
            border: { display: false },
            afterBuildTicks: (axis) => {
              // Chart.js ignores ticks.values on linear scales; pin the ticks
              // to clean local-hour boundaries ourselves.
              axis.ticks = tickValues.map((value) => ({ value }));
            },
            ticks: {
              values: tickValues,
              maxRotation: 0,
              autoSkip: false,
              color: '#83928b',
              font: { size: 10.5 },
              callback: (value) => {
                const clock = wallClock(value);
                if (spanMs > 30 * 3600_000) {
                  return clock.hour === 0 && clock.minute === 0
                    ? `${clock.day} ${THAI_MONTHS[clock.month]}`
                    : `${pad(clock.hour)}:${pad(clock.minute)}`;
                }
                return `${pad(clock.hour)}:${pad(clock.minute)}`;
              },
            },
          },
          y: {
            beginAtZero: true,
            grid: { color: '#edf3ef', drawTicks: false },
            border: { display: false },
            ticks: {
              color: '#83928b',
              font: { size: 10.5 },
              maxTicksLimit: 6,
              padding: 8,
              callback: (value) => nf(value, 0),
            },
          },
        },
      },
      plugins: [],
    });

    chart.$statusBands = bands;
    chart.$dayLines = dayLines;
    state.chart = chart;
  }

  function renderChartMeta() {
    const readings = state.readings;
    const device = state.devices.find((item) => item.device_id === state.deviceId);
    if (!readings) {
      $('#chartSubtitle').textContent = '—';
      $('#chartFoot').innerHTML = '';
      return;
    }
    $('#chartSubtitle').textContent =
      `${fmtDateTime(state.from)} – ${fmtDateTime(state.to)} · ${device?.device_id ?? ''}`;

    const parts = [`${nf(readings.count)} จุดข้อมูล`];
    parts.push(`ช่วงห่าง ${state.readings.bucket_seconds ? `${Math.round(state.readings.bucket_seconds / 60)} นาที (รวม)` : `${INTERVAL_MIN} นาที`}`);
    const gaps = readings.gaps ?? [];
    if (gaps.length > 0) {
      const missing = gaps.reduce((sum, gap) => sum + gap.missing_samples, 0);
      parts.push(`<span class="foot-alert">ข้อมูลขาด ${gaps.length} ช่วง (${nf(missing)} ตัวอย่าง)</span>`);
    }
    if (readings.summary?.abnormal_samples > 0) {
      parts.push(`<span class="foot-alert bad">สถานะผิดปกติ ${nf(readings.summary.abnormal_samples)} ตัวอย่าง</span>`);
    }
    $('#chartFoot').innerHTML = parts.map((part) => `<span>${part}</span>`).join('');
  }

  /* ---------- render: alerts ---------- */

  function renderAlerts() {
    const alerts = state.alerts ?? [];
    const list = $('#alertList');
    const critical = alerts.filter((alert) => alert.severity === 'critical').length;

    const device = state.devices.find((item) => item.device_id === state.deviceId);
    const lastStatus = device?.last_status ?? 'UNKNOWN';
    const statusDot = lastStatus === 'OK' ? 'ok' : lastStatus === 'ERROR' ? 'bad' : 'warn';
    $('#alertFacts').innerHTML = `
      <div class="alert-fact"><span>สถานะล่าสุด</span><strong><span class="status-dot ${statusDot}"></span>${esc(statusLabel(lastStatus))}</strong></div>
      <div class="alert-fact"><span>ข้อมูลล่าสุด</span><strong>${device?.last_reading_at ? fmtDateTime(device.last_reading_at) : '—'}</strong></div>
      <div class="alert-fact"><span>ตัวอย่างในช่วงนี้</span><strong>${nf(state.readings?.summary?.samples)}</strong></div>`;

    if (alerts.length === 0) {
      const noReadings = (state.readings?.summary?.samples ?? 0) === 0;
      $('#alertsSub').textContent = noReadings
        ? 'ไม่มีข้อมูลในช่วงที่เลือก'
        : 'ไม่พบความผิดปกติในช่วงที่เลือก';
      list.innerHTML = `
        <li class="alert-empty">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            ${noReadings
              ? '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'
              : '<path d="M12 3l7 3v5.5c0 4.4-3 7.7-7 9.5-4-1.8-7-5.1-7-9.5V6l7-3Z"/><path d="m9 12 2 2 4-4"/>'}
          </svg>
          <strong>${noReadings ? 'ไม่มีข้อมูลในช่วงนี้' : 'ทุกอย่างปกติ'}</strong>
          <span>${noReadings
            ? 'ไม่พบการอ่านค่าสำหรับช่วงเวลาที่เลือก'
            : 'ไม่พบสถานะผิดปกติหรือข้อมูลขาดในช่วงนี้'}</span>
        </li>`;
      return;
    }

    $('#alertsSub').textContent =
      `${alerts.length} เหตุการณ์${critical > 0 ? ` · วิกฤต ${critical}` : ''} · คลิกเพื่อดูช่วงเวลา`;
    list.innerHTML = alerts
      .map((alert) => {
        const isGap = alert.kind === 'data_gap';
        const title = isGap
          ? `${alert.device_id} · ข้อมูลขาดหาย`
          : `${alert.device_id} · ${statusLabel(alert.status)}`;
        return `
          <li>
            <button type="button" class="alert-item ${alert.severity === 'critical' ? 'is-critical' : ''}"
                    data-start="${esc(alert.started_at)}" data-end="${esc(alert.ended_at)}">
              <span class="alert-top">
                <span class="alert-badge">${alert.severity === 'critical' ? 'วิกฤต' : 'เตือน'}</span>
                <span class="alert-kind">${isGap ? 'ข้อมูลขาด' : 'สถานะอุปกรณ์'}</span>
              </span>
              <span class="alert-title">${esc(title)}</span>
              <span class="alert-meta">${fmtDateTime(alert.started_at)} – ${fmtTime(alert.ended_at)} · ${alert.duration_minutes} นาที</span>
            </button>
          </li>`;
      })
      .join('');
  }

  /* ---------- render: daily table ---------- */

  function renderDaily() {
    const daily = state.daily;
    const body = $('#dailyBody');
    const foot = $('#dailyFoot');
    const days = daily?.days ?? [];

    if (days.length === 0) {
      body.innerHTML = '<tr><td colspan="6" class="samples-cell" style="text-align:center;padding:28px">ไม่มีข้อมูลสำหรับช่วงเวลานี้</td></tr>';
      foot.innerHTML = '';
      $('#tableTotal').textContent = '0 kWh';
      return;
    }

    const maxEnergy = Math.max(...days.map((day) => day.energy_kwh ?? 0), 0.001);
    body.innerHTML = days
      .map((day) => {
        const iso = `${day.date}T00:00:00${state.tzOffset}`;
        const width = Math.max(2, ((day.energy_kwh ?? 0) / maxEnergy) * 100);
        const coverage = day.coverage_pct ?? 0;
        const low = coverage < 98;
        const abnormal = day.abnormal_samples > 0;
        return `
          <tr>
            <td class="date-cell"><strong>${fmtDay(iso)}</strong><span class="weekday">${weekday(iso)}</span></td>
            <td class="num">
              <span class="energy-cell">
                ${nf(day.energy_kwh, 3)}
                <span class="mini-bar"><b style="width:${width.toFixed(1)}%"></b></span>
              </span>
            </td>
            <td class="num">${nf(day.peak_power_w, 0)}</td>
            <td class="num samples-cell">${nf(day.sample_count)} / ${nf(day.expected_samples)}</td>
            <td>
              <span class="coverage-cell ${low ? 'is-low' : ''}">
                <span class="mini-bar"><b style="width:${Math.min(100, coverage).toFixed(1)}%"></b></span>
                <span>${nf(coverage, 1)}%</span>
              </span>
            </td>
            <td class="col-status">
              ${abnormal
                ? `<span class="chip chip-bad"><span class="dot"></span>${nf(day.abnormal_samples)} ผิดปกติ</span>`
                : '<span class="chip chip-ok"><span class="dot"></span>ปกติ</span>'}
            </td>
          </tr>`;
      })
      .join('');

    const totalEnergy = days.reduce((sum, day) => sum + (day.energy_kwh ?? 0), 0);
    const totalSamples = days.reduce((sum, day) => sum + day.sample_count, 0);
    const totalExpected = days.reduce((sum, day) => sum + day.expected_samples, 0);
    const totalAbnormal = days.reduce((sum, day) => sum + day.abnormal_samples, 0);
    const peak = Math.max(...days.map((day) => day.peak_power_w ?? 0));
    const coverage = totalExpected ? (totalSamples / totalExpected) * 100 : 0;

    foot.innerHTML = `
      <tr>
        <td>รวม ${days.length} วัน</td>
        <td class="num">${nf(totalEnergy, 3)}</td>
        <td class="num">${nf(peak, 0)}</td>
        <td class="num samples-cell">${nf(totalSamples)} / ${nf(totalExpected)}</td>
        <td><span class="coverage-cell ${coverage < 98 ? 'is-low' : ''}"><span class="mini-bar"><b style="width:${Math.min(100, coverage).toFixed(1)}%"></b></span><span>${nf(coverage, 1)}%</span></span></td>
        <td class="col-status">${totalAbnormal > 0 ? `<span class="chip chip-warn"><span class="dot"></span>${nf(totalAbnormal)} ตัวอย่าง</span>` : '<span class="chip chip-ok"><span class="dot"></span>ปกติ</span>'}</td>
      </tr>`;

    $('#tableTotal').textContent = `${nf(totalEnergy, 3)} kWh`;
  }

  /* ---------- render: data quality ---------- */

  function renderQuality() {
    const meta = state.meta;
    const card = $('#qualityCard');
    if (!meta?.last_import) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const issues = meta.issues ?? {};
    const last = meta.last_import;
    const stats = [
      { label: 'แถวในไฟล์ CSV', value: nf(last.rows_parsed), tone: '' },
      { label: 'แถวซ้ำ (ตัดออก)', value: nf(issues.duplicate_rows), tone: issues.duplicate_rows > 0 ? 'is-warn' : '' },
      { label: 'ตัวอย่างที่ขาดหาย', value: nf(meta.missing_samples), tone: meta.missing_samples > 0 ? 'is-warn' : '' },
      { label: 'ค่ากำลังไฟผิดปกติ', value: nf(issues.negative_power_samples), tone: issues.negative_power_samples > 0 ? 'is-bad' : '' },
      { label: 'สถานะ ERROR/FAULT', value: nf(issues.abnormal_status_samples), tone: issues.abnormal_status_samples > 0 ? 'is-bad' : '' },
    ];
    $('#qualityGrid').innerHTML = stats
      .map((stat) => `
        <div class="q-stat">
          <span class="q-label">${stat.label}</span>
          <span class="q-value ${stat.tone}">${stat.value}</span>
        </div>`)
      .join('');
    $('#qualitySub').textContent =
      `ตรวจพบข้อมูลผิดปกติเล็กน้อยระหว่างนำเข้า — ระบบทำความสะอาดและคงค่าดิบไว้เพื่อตรวจสอบย้อนหลัง`;
    $('#importBadge').textContent = `นำเข้าล่าสุด ${fmtDateTime(last.finished_at)} · ${nf(last.duration_ms / 1000, 2)}s`;
    $('#footMeta').textContent =
      `${nf(meta.dataset.readings)} ตัวอย่าง · ${nf(meta.dataset.devices)} อุปกรณ์ · ${meta.sample_interval_minutes} นาที/ตัวอย่าง`;
  }

  /* ---------- render: all ---------- */

  function renderAll() {
    renderChrome();
    renderPresets();
    renderKpis();
    renderChart();
    renderChartMeta();
    renderAlerts();
    renderDaily();
    renderQuality();
    syncInputs();
  }

  function syncInputs() {
    if (state.from) $('#fromInput').value = state.from.slice(0, 16);
    if (state.to) $('#toInput').value = state.to.slice(0, 16);
  }

  /* ---------- loading ---------- */

  let progressTimer = null;

  function setLoading(isLoading) {
    const progress = $('#progress');
    const chartLoading = $('#chartLoading');
    if (isLoading) {
      clearTimeout(progressTimer);
      progress.classList.add('active');
      if (state.readings) chartLoading.hidden = false;
    } else {
      progressTimer = setTimeout(() => progress.classList.remove('active'), 250);
      chartLoading.hidden = true;
    }
    $('#applyBtn').disabled = isLoading;
    $('#applyBtn').style.opacity = isLoading ? '0.6' : '';
  }

  let toastTimer = null;
  function toast(message) {
    const element = $('#toast');
    element.textContent = message;
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => element.classList.remove('show'), 4000);
  }

  /* ---------- loading data ---------- */

  async function load() {
    if (!state.deviceId) return;
    const seq = ++state.seq;
    setLoading(true);
    try {
      const params = { from: state.from, to: state.to };
      const [readings, daily, alerts] = await Promise.all([
        api('/readings', { device_id: state.deviceId, ...params }),
        api(`/devices/${encodeURIComponent(state.deviceId)}/daily-energy`, params),
        api('/alerts', { device_id: state.deviceId, ...params, limit: 50 }),
      ]);
      if (seq !== state.seq) return;
      state.readings = readings;
      state.daily = daily;
      state.alerts = alerts.alerts ?? [];
      renderAll();
      updateUrl();
    } catch (error) {
      if (seq !== state.seq) return;
      console.error(error);
      toast(`โหลดข้อมูลไม่สำเร็จ: ${error.message}`);
    } finally {
      if (seq === state.seq) setLoading(false);
    }
  }

  function updateUrl() {
    const params = new URLSearchParams();
    params.set('device', state.deviceId);
    params.set('from', state.from);
    params.set('to', state.to);
    history.replaceState(null, '', `${window.location.pathname}?${params.toString()}`);
  }

  /* ---------- range handling ---------- */

  function normalizeInput(value) {
    const raw = String(value ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) return null;
    const withSeconds = raw.length === 16 ? `${raw}:00` : raw;
    const iso = `${withSeconds.slice(0, 19)}${state.tzOffset}`;
    return Number.isNaN(Date.parse(iso)) ? null : iso;
  }

  function applyRange(from, to, { silent = false } = {}) {
    if (!from || !to) {
      toast('กรุณาระบุช่วงเวลาให้ครบถ้วน');
      return;
    }
    if (Date.parse(from) > Date.parse(to)) {
      toast('เวลาเริ่มต้นต้องอยู่ก่อนเวลาสิ้นสุด');
      return;
    }
    state.from = from;
    state.to = to;
    syncInputs();
    if (!silent) load();
  }

  function applyPreset(id) {
    const end = state.datasetTo;
    if (!end) return;
    if (id === 'all') applyRange(state.datasetFrom, end);
    if (id === '24h') applyRange(wallIso(Date.parse(end) - 24 * 3600_000), end);
    if (id === 'lastday') {
      applyRange(`${end.slice(0, 10)}T00:00:00${state.tzOffset}`, end);
    }
  }

  function focusAlert(startIso, endIso) {
    const start = Date.parse(startIso) - 15 * 60_000;
    const end = Date.parse(endIso) + 15 * 60_000;
    applyRange(wallIso(start), wallIso(end));
  }

  /* ---------- events ---------- */

  function bindEvents() {
    $('#devicePicker').addEventListener('click', (event) => {
      const button = event.target.closest('[data-device]');
      if (!button || button.dataset.device === state.deviceId) return;
      state.deviceId = button.dataset.device;
      renderDevices();
      load();
    });

    $('#presets').addEventListener('click', (event) => {
      const button = event.target.closest('[data-preset]');
      if (button) applyPreset(button.dataset.preset);
    });

    $('#applyBtn').addEventListener('click', () => {
      const from = normalizeInput($('#fromInput').value);
      const to = normalizeInput($('#toInput').value);
      applyRange(from, to);
    });

    $('#fromInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') $('#applyBtn').click();
    });
    $('#toInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') $('#applyBtn').click();
    });

    $('#alertList').addEventListener('click', (event) => {
      const button = event.target.closest('.alert-item');
      if (button) focusAlert(button.dataset.start, button.dataset.end);
    });
  }

  /* ---------- boot ---------- */

  async function boot() {
    bindEvents();
    try {
      const [devices, meta] = await Promise.all([api('/devices'), api('/meta')]);
      state.devices = devices;
      state.meta = meta;
      state.tzOffset = meta.timezone?.offset ?? '+07:00';
      const match = /^([+-])(\d{2}):(\d{2})$/.exec(state.tzOffset);
      state.tzMinutes = match
        ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]))
        : 420;
      state.datasetFrom = meta.dataset?.from ?? null;
      state.datasetTo = meta.dataset?.to ?? null;
      renderQuality();

      if (devices.length === 0) {
        $('#kpis').innerHTML = '';
        $('#chartSubtitle').textContent = 'ยังไม่มีข้อมูล';
        $('#chartEmpty').hidden = false;
        return;
      }

      const params = new URLSearchParams(window.location.search);
      const fromParam = normalizeInput(params.get('from'));
      const toParam = normalizeInput(params.get('to'));
      const requestedDevice = params.get('device');
      state.deviceId = devices.some((device) => device.device_id === requestedDevice)
        ? requestedDevice
        : devices[0].device_id;

      state.from = fromParam ?? state.datasetFrom;
      state.to = toParam ?? state.datasetTo;

      renderDevices();
      syncInputs();
      renderChrome();
      renderPresets();
      await load();
    } catch (error) {
      console.error(error);
      toast(`เชื่อมต่อ API ไม่ได้: ${error.message}`);
      $('#chartEmpty').hidden = false;
      $('#chartEmpty strong').textContent = 'เชื่อมต่อข้อมูลไม่สำเร็จ';
      $('#chartEmpty span').textContent = 'ตรวจสอบว่า API และฐานข้อมูลทำงานอยู่';
    }
  }

  boot();
})();
