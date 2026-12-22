/* mec-cast telemetry dashboard.
 *
 * Reads three endpoints and draws the session:
 *   GET /api/v1/sessions?since&until      the picker
 *   GET /api/v1/sessions/{id}?slo_ms      aggregate statistics
 *   GET /api/v1/sessions/{id}/timeseries  per-window columns
 *
 * Everything the recorder stores is a per-window aggregate, so the wording
 * here is deliberate: "typical" is the median across windows, never a
 * session-wide percentile, and the histogram counts windows, not frames.
 */
'use strict';

const API = '/api/v1';
const $ = (id) => document.getElementById(id);

const state = {
  sessions: [], detail: null, series: null, ran: null, path: null, charts: [],
  ranSource: null, ranUe: null, pathDir: null,
};

/* ── formatting ─────────────────────────────────────────────────────── */

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Nanoseconds to a human unit, keeping three significant figures. */
function ns(value, digits = 1) {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  const abs = Math.abs(value);
  if (abs < 1e3) return `${value.toFixed(0)} ns`;
  if (abs < 1e6) return `${(value / 1e3).toFixed(digits)} µs`;
  if (abs < 1e9) return `${(value / 1e6).toFixed(digits)} ms`;
  return `${(value / 1e9).toFixed(2)} s`;
}

const ms = (value) => (value === null || value === undefined ? null : value / 1e6);

function clock(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function duration(seconds) {
  if (!seconds || seconds < 1) return '<1 s';
  if (seconds < 90) return `${seconds.toFixed(0)} s`;
  if (seconds < 5400) return `${(seconds / 60).toFixed(1)} min`;
  return `${(seconds / 3600).toFixed(1)} h`;
}

const when = (iso) =>
  new Date(iso).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });

const pct = (value, digits = 0) =>
  value === null || value === undefined ? '—' : `${value.toFixed(digits)}%`;

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ── data loading ───────────────────────────────────────────────────── */

async function getJSON(url) {
  const response = await fetch(url);
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      if (body.detail) detail = body.detail;
    } catch { /* keep the status line */ }
    throw new Error(detail);
  }
  return response.json();
}

//: GET /sessions defaults `since` to 7 days ago when the parameter is left
//: off, so "all time" cannot be expressed by omitting it. An explicit lower
//: bound before any possible record says it instead. What comes back is
//: everything retention has kept, which is what "all" can honestly mean.
const EPOCH = '1970-01-01T00:00:00.000Z';

//: The API caps `limit` at 500. Ask for the cap rather than a smaller number:
//: over a long window the difference is between a truncated picker and a
//: complete one, and the truncation is called out below when it happens.
const SESSION_LIMIT = 500;

function windowBounds() {
  const choice = $('period').value;
  if (choice === 'all') {
    return { since: EPOCH, until: new Date().toISOString() };
  }
  if (choice === 'custom') {
    const from = $('fromAt').value;
    const to = $('toAt').value;
    return {
      since: from ? new Date(from).toISOString() : undefined,
      until: to ? new Date(to).toISOString() : undefined,
    };
  }
  const until = new Date();
  const since = new Date(until.getTime() - Number(choice) * 86400_000);
  return { since: since.toISOString(), until: until.toISOString() };
}

async function loadSessions() {
  const { since, until } = windowBounds();
  const query = new URLSearchParams();
  if (since) query.set('since', since);
  if (until) query.set('until', until);
  query.set('limit', String(SESSION_LIMIT));

  const data = await getJSON(`${API}/sessions?${query}`);
  state.sessions = data.items;

  const picker = $('session');
  picker.innerHTML = '';
  if (!data.items.length) {
    $('empty').classList.remove('hidden');
    $('content').classList.add('hidden');
    picker.innerHTML = '<option>No sessions</option>';
    $('sessionCaption').textContent =
      $('period').value === 'all'
        ? 'No sessions recorded. Nodes report only when LOGGING_URL is set.'
        : 'No sessions in this period — try a longer one, or All time.';
    return null;
  }
  $('empty').classList.add('hidden');

  for (const session of data.items) {
    const option = document.createElement('option');
    option.value = session.trace_id;
    const g2g = session.e2e_p50_typical_ns ? ns(session.e2e_p50_typical_ns, 0) : 'no g2g';
    option.textContent =
      `${when(session.started_at)} · ${duration(session.duration_s)} · ${g2g} · ` +
      `${session.trace_id.slice(0, 8)}`;
    picker.appendChild(option);
  }

  if (data.items.length >= SESSION_LIMIT) {
    const note = document.createElement('option');
    note.disabled = true;
    note.textContent =
      `— newest ${SESSION_LIMIT} shown; narrow the period to reach older sessions —`;
    picker.appendChild(note);
  }
  return data.items[0].trace_id;
}

async function loadSession(traceId) {
  const slo = $('slo').value;
  const id = encodeURIComponent(traceId);
  const [detail, series, ran, path] = await Promise.all([
    getJSON(`${API}/sessions/${id}?slo_ms=${slo}`),
    getJSON(`${API}/sessions/${id}/timeseries`),
    // The radio panel is optional: an older service without the endpoint,
    // or a run with no DU, must not take the rest of the page down with it.
    getJSON(`${API}/sessions/${id}/ran`).catch(() => null),
    // Likewise the path panels: only runs with packet tracing have them.
    getJSON(`${API}/sessions/${id}/path`).catch(() => null),
  ]);
  if (!state.detail || state.detail.trace_id !== traceId) {
    state.ranSource = null;
    state.ranUe = null;
    state.pathDir = null;
  }
  state.detail = detail;
  state.series = series;
  state.ran = ran;
  state.path = path;
  render();
}

/* ── verdict ────────────────────────────────────────────────────────── */

/** Weather from p99 against the chosen budget: how it *feels* to operate. */
function weather(p99Ns, budgetNs) {
  if (p99Ns === null || p99Ns === undefined) {
    return { glyph: '🌫️', word: 'No reading', sub: 'This session reported no glass-to-glass metric.' };
  }
  const ratio = p99Ns / budgetNs;
  if (ratio <= 0.5) return { glyph: '☀️', word: 'Buttery smooth', sub: 'p99 sits at half the budget or better.' };
  if (ratio <= 0.85) return { glyph: '🌤️', word: 'Comfortable', sub: 'Inside budget with room to spare.' };
  if (ratio <= 1.0) return { glyph: '⛅', word: 'Just inside', sub: 'Meeting budget, but with little headroom.' };
  if (ratio <= 1.5) return { glyph: '🌧️', word: 'Choppy', sub: 'p99 is over budget — operators will feel this.' };
  if (ratio <= 3) return { glyph: '⛈️', word: 'Rough', sub: 'Well over budget. Teleoperation would struggle.' };
  return { glyph: '🌋', word: 'Unusable', sub: 'Multiples over budget.' };
}

function trophies(detail) {
  const out = [];
  const e2e = detail.metrics.e2e;
  const dropped = detail.by_service.reduce((sum, s) => sum + s.samples_dropped, 0);
  const missing = detail.by_service.reduce((sum, s) => sum + (s.frames_missing || 0), 0);

  if (e2e && e2e.p99_worst_ns < 50e6) out.push(['ok', '🏅 sub-50 ms club']);
  if (e2e && e2e.p99_worst_ns < 20e6) out.push(['ok', '🚀 sub-20 ms club']);
  if (dropped === 0 && missing === 0) out.push(['ok', '💎 flawless — zero frames lost']);
  if (detail.ptp.trustworthy) out.push(['ok', '🔒 PTP-clean run']);
  if (detail.slo_compliance_pct === 100) out.push(['ok', '🎯 100% in budget']);
  if (detail.duration_s > 3600) out.push(['info', '🕐 marathon — over an hour']);
  if (e2e && e2e.samples > 100_000) out.push(['info', `📊 ${(e2e.samples / 1000).toFixed(0)}k frames`]);
  if (detail.p99_drift_ns_per_min !== null && Math.abs(detail.p99_drift_ns_per_min) > 1e6) {
    const rising = detail.p99_drift_ns_per_min > 0;
    out.push([rising ? 'warn' : 'ok',
      `${rising ? '📈' : '📉'} p99 ${rising ? 'drifting up' : 'improving'} ` +
      `${ns(Math.abs(detail.p99_drift_ns_per_min), 1)}/min`]);
  }
  if (!out.length) out.push(['muted', 'no badges this run']);
  return out;
}

/* ── hand-drawn SVG figures ─────────────────────────────────────────── */

function drawGauge(p99Ns, budgetNs) {
  const svg = $('gauge');
  const ratio = p99Ns === null || p99Ns === undefined ? null : p99Ns / budgetNs;
  const cx = 100, cy = 96, r = 74;
  // Half dial spanning 180°, clamped at 1.6x budget so overshoot stays visible.
  const clamped = ratio === null ? 0 : Math.min(ratio, 1.6) / 1.6;
  const angle = Math.PI * (1 - clamped);
  const arc = (from, to, colour, width) => {
    const a0 = Math.PI * (1 - from), a1 = Math.PI * (1 - to);
    // The dial spans 180°, so no segment of it can ever be a large arc.
    return `<path d="M ${cx + r * Math.cos(a0)} ${cy - r * Math.sin(a0)}
             A ${r} ${r} 0 0 1 ${cx + r * Math.cos(a1)} ${cy - r * Math.sin(a1)}"
             fill="none" stroke="${colour}" stroke-width="${width}" stroke-linecap="round"/>`;
  };

  const budgetMark = 1 / 1.6;
  svg.innerHTML = `
    ${arc(0, budgetMark, css('--green'), 11)}
    ${arc(budgetMark, 1, css('--rose'), 11)}
    <line x1="${cx + (r - 16) * Math.cos(Math.PI * (1 - budgetMark))}"
          y1="${cy - (r - 16) * Math.sin(Math.PI * (1 - budgetMark))}"
          x2="${cx + (r + 8) * Math.cos(Math.PI * (1 - budgetMark))}"
          y2="${cy - (r + 8) * Math.sin(Math.PI * (1 - budgetMark))}"
          stroke="${css('--text-faint')}" stroke-width="2"/>
    ${ratio === null ? '' : `
      <line x1="${cx}" y1="${cy}" x2="${cx + (r - 20) * Math.cos(angle)}"
            y2="${cy - (r - 20) * Math.sin(angle)}"
            stroke="${css('--text')}" stroke-width="3.5" stroke-linecap="round"/>
      <circle cx="${cx}" cy="${cy}" r="6" fill="${css('--text')}"/>`}
    <text x="${cx}" y="${cy - 26}" text-anchor="middle" font-size="21"
          font-family="${css('--mono')}" font-weight="600" fill="${css('--text')}">
      ${ratio === null ? '—' : ns(p99Ns, 0)}
    </text>
    <text x="${cx}" y="${cy + 18}" text-anchor="middle" font-size="11"
          fill="${css('--text-faint')}">budget ${budgetNs / 1e6} ms</text>`;
}

function drawDonut(budget) {
  const svg = $('donut');
  if (!budget) {
    svg.innerHTML = `<text x="160" y="100" text-anchor="middle" fill="${css('--text-faint')}"
      font-size="13">No glass-to-glass metric in this session.</text>`;
    $('donutHint').textContent = '';
    return;
  }
  // Codec time is carved out of the stage it is part of; 0 without a codec.
  const encode = budget.encode_ns || 0;
  const decode = budget.decode_ns || 0;
  const parts = [
    [encode ? 'Rest of sender' : 'Sender', Math.max(budget.sender_ns - encode, 0), css('--violet')],
    ['Encode', encode, css('--amber')],
    ['Network', Math.max(budget.network_ns, 0), css('--blue')],
    ['Decode', decode, css('--green')],
    [decode ? 'Rest of processing' : 'Processing', Math.max(budget.processing_ns - decode, 0), css('--accent')],
    ['Unaccounted', Math.max(budget.unaccounted_ns, 0), css('--text-faint')],
  ].filter(([, value]) => value > 0);

  const total = parts.reduce((sum, [, value]) => sum + value, 0);
  const cx = 92, cy = 100, outer = 68, inner = 42;
  let angle = -Math.PI / 2;
  let paths = '';

  for (const [, value, colour] of parts) {
    const sweep = (value / total) * Math.PI * 2;
    const end = angle + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    // A full circle cannot be drawn as one arc; nudge it closed instead.
    const stop = sweep >= Math.PI * 2 - 1e-6 ? end - 1e-4 : end;
    paths += `<path d="
      M ${cx + outer * Math.cos(angle)} ${cy + outer * Math.sin(angle)}
      A ${outer} ${outer} 0 ${large} 1 ${cx + outer * Math.cos(stop)} ${cy + outer * Math.sin(stop)}
      L ${cx + inner * Math.cos(stop)} ${cy + inner * Math.sin(stop)}
      A ${inner} ${inner} 0 ${large} 0 ${cx + inner * Math.cos(angle)} ${cy + inner * Math.sin(angle)}
      Z" fill="${colour}" stroke="${css('--bg-raised')}" stroke-width="1.5"/>`;
    angle = end;
  }

  const rows = parts.map(([label, value, colour], index) => `
    <rect x="196" y="${44 + index * 26}" width="10" height="10" rx="2.5" fill="${colour}"/>
    <text x="213" y="${53 + index * 26}" font-size="12" fill="${css('--text-muted')}">${label}</text>
    <text x="345" y="${53 + index * 26}" font-size="12" text-anchor="end"
          font-family="${css('--mono')}" fill="${css('--text')}">${((value / total) * 100).toFixed(0)}%</text>
  `).join('');

  svg.innerHTML = `${paths}
    <text x="${cx}" y="${cy - 4}" text-anchor="middle" font-size="17" font-weight="600"
          font-family="${css('--mono')}" fill="${css('--text')}">${ns(budget.total_ns, 0)}</text>
    <text x="${cx}" y="${cy + 14}" text-anchor="middle" font-size="10"
          fill="${css('--text-faint')}">mean g2g</text>
    ${rows}`;

  const share = (budget.unaccounted_ns / budget.total_ns) * 100;
  $('donutHint').textContent = Math.abs(share) > 15
    ? `Unaccounted is ${share.toFixed(0)}% of the mean — the three stages come from ` +
      'independent windows and PTP offset lands here too, so a share this large usually means ' +
      'the clocks disagree rather than that time went missing.'
    : 'Stages are measured in independent windows, so a small residual is expected.';
}

function drawHistogram(values) {
  const svg = $('histogram');
  const usable = values.filter((v) => v !== null && v !== undefined);
  if (usable.length < 2) {
    svg.innerHTML = `<text x="320" y="120" text-anchor="middle" fill="${css('--text-faint')}"
      font-size="13">Not enough windows to bin.</text>`;
    return;
  }

  const min = Math.min(...usable), max = Math.max(...usable);
  const bins = Math.min(24, Math.max(6, Math.ceil(Math.sqrt(usable.length))));
  const width = (max - min) || 1;
  const counts = new Array(bins).fill(0);
  for (const value of usable) {
    counts[Math.min(bins - 1, Math.floor(((value - min) / width) * bins))] += 1;
  }

  const peak = Math.max(...counts);
  const left = 46, right = 622, top = 16, bottom = 200;
  const spanX = right - left, spanY = bottom - top;
  const barWidth = spanX / bins;

  const bars = counts.map((count, index) => {
    const height = peak ? (count / peak) * spanY : 0;
    return `<rect x="${left + index * barWidth + 1.5}" y="${bottom - height}"
             width="${barWidth - 3}" height="${height}" rx="2.5" fill="${css('--accent')}"
             opacity="${0.55 + 0.45 * (count / peak)}"><title>${count} window${
               count === 1 ? '' : 's'}</title></rect>`;
  }).join('');

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const x = left + f * spanX;
    return `<line x1="${x}" y1="${bottom}" x2="${x}" y2="${bottom + 5}" stroke="${css('--border-strong')}"/>
            <text x="${x}" y="${bottom + 20}" text-anchor="middle" font-size="11"
                  font-family="${css('--mono')}" fill="${css('--text-faint')}">${ns(min + f * width, 0)}</text>`;
  }).join('');

  svg.innerHTML = `
    <line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="${css('--border-strong')}"/>
    ${bars}${ticks}
    <text x="${left}" y="${top + 4}" font-size="11" fill="${css('--text-faint')}">${peak} windows</text>
    <text x="334" y="234" text-anchor="middle" font-size="11" fill="${css('--text-faint')}">
      window median glass-to-glass</text>`;
}

function drawBarcode(series) {
  const svg = $('barcode');
  const drops = series.samples_delta;
  const worst = Math.max(1, ...drops);
  const width = 1000 / Math.max(drops.length, 1);

  svg.innerHTML = drops.map((count, index) => {
    const clean = count === 0;
    const intensity = clean ? 0 : 0.35 + 0.65 * (count / worst);
    return `<rect x="${index * width}" y="0" width="${Math.max(width - 0.5, 0.5)}" height="64"
             fill="${clean ? css('--green') : css('--rose')}"
             opacity="${clean ? 0.22 : intensity}"><title>${
               clock(series.elapsed_s[index])} — ${count} dropped</title></rect>`;
  }).join('');

  // The stripes only show ring drops. Frames that never reached the recorder
  // are invisible here, so the badge must not claim the run was clean.
  const total = drops.reduce((sum, value) => sum + value, 0);
  const badWindows = drops.filter((value) => value > 0).length;
  const missing = state.detail.by_service.reduce((sum, s) => sum + (s.frames_missing || 0), 0);

  const parts = [];
  parts.push(total === 0
    ? 'no ring drops'
    : `${total.toLocaleString()} dropped in ${badWindows} window${badWindows === 1 ? '' : 's'}`);
  if (missing > 0) parts.push(`${missing.toLocaleString()} never arrived`);

  const badge = $('dropSummary');
  badge.textContent = parts.join(' · ');
  badge.className = `badge ${missing > 0 ? 'bad' : total > 0 ? 'warn' : 'muted'}`;
}

/* ── uPlot charts ───────────────────────────────────────────────────── */

function chartSize(element, height) {
  return { width: Math.max(element.clientWidth || 600, 260), height };
}

const elapsedAxis = () => ({
  stroke: css('--text-faint'),
  grid: { stroke: css('--grid'), width: 1 },
  ticks: { stroke: css('--border-strong'), size: 4 },
  values: (_, splits) => splits.map(clock),
  font: `11px ${css('--mono')}`,
});

const msAxis = (label) => ({
  scale: 'ms',
  stroke: css('--text-faint'),
  grid: { stroke: css('--grid'), width: 1 },
  ticks: { stroke: css('--border-strong'), size: 4 },
  font: `11px ${css('--mono')}`,
  label,
  labelSize: 26,
  labelFont: `11px ${css('--sans')}`,
});

//: Node identities are `<service>-<instance>`, built in one place by
//: MecCastNode, so the trailing number strips cleanly.
const UPLINK_SERVICE = 'mec-cast-edge';
const RETURN_SERVICE = 'mec-cast-render';

function legOf(service) {
  const parts = String(service || '').split('-');
  const base = /^\d+$/.test(parts[parts.length - 1]) ? parts.slice(0, -1).join('-') : service;
  if (base === UPLINK_SERVICE) return 'uplink';
  if (base === RETURN_SERVICE) return 'return';
  return 'source';
}

/** Narrow the columnar series to the windows of one leg.
 *
 *  Every component posts under the same trace_id, so the raw series holds one
 *  row per service per window: a publisher row reporting no e2e at all, an
 *  edge row measuring the sending leg, a render row measuring the round trip.
 *  Charted as one line that sawtooths between two different measurements with
 *  a gap where the publisher sat, which is what made the panel look broken.
 */
function legSeries(series, leg) {
  const keep = series.service.map((svc) => legOf(svc) === leg);
  if (!keep.some(Boolean)) return null;
  const pick = (column) =>
    Array.isArray(column) ? column.filter((_, i) => keep[i]) : column;
  const out = {};
  for (const [key, value] of Object.entries(series)) out[key] = pick(value);
  // elapsed_s is measured from the session start, which is the first row of
  // ANY service; keeping it unshifted keeps the legs on one timeline.
  return out;
}

function drawG2G(series, budgetMs) {
  const target = $('g2gChart');
  target.innerHTML = '';
  const x = series.elapsed_s;

  // A lossy run reports e2e in scattered windows. A reading with a gap on both
  // sides is a zero-length line segment, which draws as nothing — the panel
  // then looks broken rather than sparse. Whenever any reading is isolated
  // like that, turn on point markers so every window that reported is visible.
  const values = series.e2e_p50_ns;
  const filled = values.filter((v) => v !== null).length;
  const isolated = values.some((v, i) =>
    v !== null && (i === 0 || values[i - 1] === null) && (i === values.length - 1 || values[i + 1] === null));
  const points = isolated ? { show: true, size: 5 } : {};
  const data = [
    x,
    series.e2e_max_ns.map(ms),
    series.e2e_min_ns.map(ms),
    series.e2e_p99_ns.map(ms),
    series.e2e_p90_ns.map(ms),
    series.e2e_p50_ns.map(ms),
  ];

  const options = {
    ...chartSize(target, 300),
    scales: { x: { time: false }, ms: {} },
    legend: { live: true },
    cursor: { drag: { x: true, y: false } },
    axes: [elapsedAxis(), msAxis('milliseconds')],
    bands: [{ series: [1, 2], fill: `color-mix(in srgb, ${css('--accent')} 12%, transparent)` }],
    series: [
      { label: 'elapsed', value: (_, v) => clock(v) },
      { label: 'max', scale: 'ms', stroke: `color-mix(in srgb, ${css('--accent')} 45%, transparent)`,
        width: 1, value: (_, v) => (v === null ? '—' : `${v.toFixed(2)} ms`) },
      { label: 'min', scale: 'ms', stroke: `color-mix(in srgb, ${css('--accent')} 45%, transparent)`,
        width: 1, value: (_, v) => (v === null ? '—' : `${v.toFixed(2)} ms`) },
      { label: 'p99', scale: 'ms', stroke: css('--rose'), width: 1.6, points,
        value: (_, v) => (v === null ? '—' : `${v.toFixed(2)} ms`) },
      { label: 'p90', scale: 'ms', stroke: css('--amber'), width: 1.6, points,
        value: (_, v) => (v === null ? '—' : `${v.toFixed(2)} ms`) },
      { label: 'p50', scale: 'ms', stroke: css('--accent'), width: 2.2, points,
        value: (_, v) => (v === null ? '—' : `${v.toFixed(2)} ms`) },
    ],
    hooks: {
      draw: [(chart) => {
        // Budget line, drawn over the plot so it reads as a threshold.
        const y = chart.valToPos(budgetMs, 'ms', true);
        if (!Number.isFinite(y)) return;
        const ctx = chart.ctx;
        ctx.save();
        ctx.strokeStyle = css('--rose');
        ctx.setLineDash([5, 4]);
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(chart.bbox.left, y);
        ctx.lineTo(chart.bbox.left + chart.bbox.width, y);
        ctx.stroke();
        ctx.restore();
      }],
    },
  };
  state.charts.push(new uPlot(options, data, target));

  const badge = $('g2gWindows');
  // Counted against this leg's own windows. The publisher reports no e2e by
  // design, so including its rows made every healthy run look a third lost.
  const total = series.elapsed_s.length;
  badge.textContent = filled === total
    ? `${total} windows · sending leg`
    : `${filled} of ${total} windows reported · sending leg`;
  badge.className = `badge ${filled === total ? 'muted' : 'warn'}`;
}

function drawBudgetSeries(series) {
  const target = $('budgetChart');
  target.innerHTML = '';
  const add = (a, b) => a.map((value, i) => (value === null && b[i] === null
    ? null : (value || 0) + (b[i] || 0)));
  // A stage and the codec time inside it: the codec's part, capped at the
  // stage since they come from different windows, and the rest.
  const split = (stage, codec) => {
    const part = stage.map((v, i) => (v === null || codec[i] === null ? null : Math.min(codec[i], v)));
    return [part, stage.map((v, i) => (v === null ? null : v - (part[i] || 0)))];
  };
  const [encode, sender] = split(series.sender_mean_ns.map(ms), series.encode_mean_ns.map(ms));
  const [decode, processing] = split(series.processing_mean_ns.map(ms), series.decode_mean_ns.map(ms));
  const coded = (values) => values.some((v) => v !== null);
  const parts = [
    [coded(encode) ? 'Rest of sender' : 'Sender', '--violet', sender],
    ...(coded(encode) ? [['Encode', '--amber', encode]] : []),
    ['Network', '--blue', series.network_mean_ns.map(ms)],
    ...(coded(decode) ? [['Decode', '--green', decode]] : []),
    [coded(decode) ? 'Rest of processing' : 'Processing', '--accent', processing],
  ];
  // Cumulative so the areas stack, in the order a frame meets them.
  const levels = [];
  parts.forEach(([, , own], k) => levels.push(k ? add(levels[k - 1], own) : own));
  const shade = (token) => `color-mix(in srgb, ${css(token)} 30%, transparent)`;

  const options = {
    ...chartSize(target, 240),
    scales: { x: { time: false }, ms: {} },
    legend: { live: true },
    axes: [elapsedAxis(), msAxis('milliseconds')],
    bands: parts.slice(1).map(([, token], k) => ({ series: [k + 2, k + 1], fill: shade(token) })),
    series: [
      { label: 'elapsed', value: (_, v) => clock(v) },
      ...parts.map(([label, token], k) => ({
        label: k ? `+${label.toLowerCase()}` : label.toLowerCase(),
        scale: 'ms', stroke: css(token), width: 1.4, ...(k ? {} : { fill: shade(token) }),
        value: (_, v) => (v === null || v === undefined ? '—' : `${v.toFixed(2)} ms`),
      })),
    ],
  };
  state.charts.push(new uPlot(options, [series.elapsed_s, ...levels], target));

  $('budgetLegend').innerHTML = parts.map(([label, token]) =>
    `<span><i class="swatch" style="background:${css(token)}"></i>${label}</span>`).join('');
}

/** A disabled PtpMonitor reports offset 0 / unreliable every window, which is
 *  "this host has no PTP" rather than "PTP is drifting". They read the same in
 *  the data and must not read the same on the page. */
function ptpMonitorDisabled(series) {
  return series.ptp_reliable.every((ok) => !ok)
    && series.ptp_offset_ns.every((v) => v === 0 || v === null);
}

function drawPtp(series) {
  const target = $('ptpChart');
  target.innerHTML = '';
  const offsets = series.ptp_offset_ns.map((v) => (v === null ? null : v / 1e3));
  const hasReading = offsets.some((v) => v !== null);

  if (ptpMonitorDisabled(series)) {
    target.innerHTML = `<p class="empty" style="padding:28px">
      No PTP monitor on this run — the recorder reported a disabled clock source.</p>`;
    $('ptpHint').innerHTML =
      'Every window reported offset 0 with no lock, which is what a <em>disabled</em> monitor ' +
      'emits: this host has no PTP hardware, or the run was same-host. Glass-to-glass and ' +
      'network subtract stamps taken on two machines, so treat them as indicative only. ' +
      'Sender and processing stay within one host and remain valid.';
    return;
  }

  if (!hasReading) {
    target.innerHTML = `<p class="empty" style="padding:28px">No PTP readings on this run.</p>`;
  } else {
    const options = {
      ...chartSize(target, 200),
      scales: { x: { time: false }, us: {} },
      legend: { live: true },
      axes: [elapsedAxis(), { ...msAxis('µs offset'), scale: 'us' }],
      series: [
        { label: 'elapsed', value: (_, v) => clock(v) },
        { label: 'offset', scale: 'us', stroke: css('--amber'), width: 1.6,
          value: (_, v) => (v === null ? '—' : `${v.toFixed(1)} µs`) },
      ],
      hooks: {
        draw: [(chart) => {
          // Shade windows the monitor called unreliable.
          const ctx = chart.ctx;
          ctx.save();
          ctx.fillStyle = `color-mix(in srgb, ${css('--rose')} 16%, transparent)`;
          series.ptp_reliable.forEach((ok, index) => {
            if (ok) return;
            const x0 = chart.valToPos(series.elapsed_s[index], 'x', true);
            const next = series.elapsed_s[index + 1] ?? series.elapsed_s[index];
            const x1 = chart.valToPos(next, 'x', true);
            ctx.fillRect(x0, chart.bbox.top, Math.max(x1 - x0, 1.5), chart.bbox.height);
          });
          ctx.restore();
        }],
      },
    };
    state.charts.push(new uPlot(options, [series.elapsed_s, offsets], target));
  }

  const ptp = state.detail.ptp;
  $('ptpHint').innerHTML = ptp.trustworthy
    ? `Locked for all ${ptp.windows} windows — glass-to-glass and network are trustworthy.`
    : `<strong>Only ${pct(ptp.reliable_pct)} of windows had a reliable lock.</strong> ` +
      'Glass-to-glass and network are differences between two hosts\' clocks, so unshaded ' +
      'regions measure clock offset rather than latency. Red bands mark unreliable windows.';
}

/* ── tables ─────────────────────────────────────────────────────────── */

const METRIC_LABELS = {
  e2e: 'Glass-to-glass',
  network: 'Network',
  processing: 'Processing',
  sender: 'Sender',
  encode: 'Encode',
  decode: 'Decode',
};

function fillMetrics(detail) {
  const body = $('metricsTable').querySelector('tbody');
  const order = ['e2e', 'sender', 'network', 'processing'];
  const rows = order.filter((key) => detail.metrics[key])
    .map((key) => [METRIC_LABELS[key], '', detail.metrics[key]]);
  // Codec work is each node's own: one row per node that encoded or decoded.
  for (const s of detail.by_service) {
    for (const key of ['encode', 'decode']) {
      if (s.codec && s.codec[key]) rows.push([METRIC_LABELS[key], s.service, s.codec[key]]);
    }
  }
  body.innerHTML = rows.map(([label, service, m]) => {
    return `<tr>
      <td class="name">${label}${
        service ? `<span class="dim"> · ${escapeHtml(service)}</span>` : ''}</td>
      <td>${m.samples.toLocaleString()}</td>
      <td>${ns(m.mean_ns)}</td>
      <td>${ns(m.stddev_ns)}</td>
      <td>${ns(m.p50_typical_ns)}</td>
      <td>${ns(m.p90_typical_ns)}</td>
      <td>${ns(m.p99_typical_ns)}</td>
      <td>${ns(m.p99_worst_ns)}</td>
      <td>${ns(m.max_ns)}</td>
    </tr>`;
  }).join('') || `<tr><td colspan="9" class="dim">No metrics reported.</td></tr>`;
}

function fillServices(detail) {
  const body = $('serviceTable').querySelector('tbody');
  body.innerHTML = detail.by_service.map((s) => {
    const lost = (s.samples_dropped || 0) + (s.frames_missing || 0);
    const rate = s.frames_expected ? (lost / s.frames_expected) * 100 : null;
    const cls = rate === null ? '' : rate === 0 ? 'ok' : rate < 1 ? 'warn' : 'bad';
    return `<tr>
      <td class="name">${escapeHtml(s.service)}${
        s.host ? `<span class="dim"> · ${escapeHtml(s.host)}</span>` : ''}</td>
      <td>${s.windows}</td>
      <td>${s.rows_written.toLocaleString()}</td>
      <td>${s.samples_dropped.toLocaleString()}</td>
      <td>${s.frames_missing === null ? '—' : s.frames_missing.toLocaleString()}</td>
      <td>${rate === null ? '—' : `<span class="badge ${cls}">${rate.toFixed(2)}%</span>`}</td>
    </tr>`;
  }).join('');
}

function fillShame(series) {
  const body = $('shameTable').querySelector('tbody');
  const rows = series.elapsed_s
    .map((elapsed, index) => ({
      index,
      elapsed,
      at: series.t[index],
      p99: series.e2e_p99_ns[index],
      max: series.e2e_max_ns[index],
      dropped: series.samples_delta[index],
      reliable: series.ptp_reliable[index],
    }))
    .filter((row) => row.p99 !== null)
    .sort((a, b) => b.p99 - a.p99)
    .slice(0, 5);

  body.innerHTML = rows.length
    ? rows.map((row, rank) => `<tr>
        <td class="name">${rank + 1}</td>
        <td>${when(new Date(row.at * 1000).toISOString())}</td>
        <td>${clock(row.elapsed)}</td>
        <td>${ns(row.p99)}</td>
        <td>${ns(row.max)}</td>
        <td>${row.dropped.toLocaleString()}</td>
        <td>${row.reliable
          ? '<span class="badge ok">locked</span>'
          : '<span class="badge bad">unlocked</span>'}</td>
      </tr>`).join('')
    : `<tr><td colspan="7" class="dim">No glass-to-glass readings in this session.</td></tr>`;
}

/* ── path through the RAN ────────────────────────────────────────────────
   mec-cast's trace-join (service `mec-cast-ran-trace`): per frame, the time
   between consecutive stages of the path; per second, each segment's p95.
   Segment names are `<from>-<to>` in trace-join's stage names. */

const SEGMENT_COLORS = ['--accent', '--blue', '--violet', '--amber', '--rose', '--green',
  '--accent-dim', '--text-muted'];
const STAGE_LABELS = {
  app: 'app', ue: 'UE', du_first: 'DU first', du_done: 'DU done', f1u: 'F1-U',
  cu_rx: 'CU-UP in', cu_out: 'CU-UP out', n3: 'N3', n6: 'N6',
};
const segmentLabel = (name) => name.split('-').map((s) => STAGE_LABELS[s] || s).join(' → ');
const msText = (v) => (v === null || v === undefined ? '—'
  : `${v >= 100 ? v.toFixed(0) : v >= 1 ? v.toFixed(1) : v.toFixed(3)} ms`);

function pathChart(target, axes, series, data, extra = {}) {
  const options = {
    ...chartSize(target, 200),
    scales: { x: { time: false }, ms: {}, n: {}, n2: {} },
    legend: { live: true },
    cursor: { drag: { x: true, y: false } },
    axes: [elapsedAxis(), ...axes],
    series: [{ label: 'elapsed', value: (_, v) => clock(v) }, ...series],
    ...extra,
  };
  state.charts.push(new uPlot(options, data, target));
}

/** A frame missing a stage has a segment that skips it (`ue-f1u`). Those
 *  that few frames have are added up into one band, so the legend names the
 *  path the frames took. */
function commonSegments(frames) {
  const n = frames.t.length;
  const seen = (s) => s.values.filter((v) => v !== null).length;
  const common = frames.segments.filter((s) => seen(s) >= 0.05 * n);
  const rare = frames.segments.filter((s) => seen(s) < 0.05 * n);
  if (!rare.length) return common;
  const other = frames.t.map((_, i) => {
    const vs = rare.map((s) => s.values[i]).filter((v) => v !== null);
    return vs.length ? vs.reduce((a, b) => a + b, 0) : null;
  });
  return [...common, { name: 'other', label: `other (${rare.length} skipping a stage)`, values: other }];
}

/** Per frame, the segments stacked: each band is one segment's own time. */
function drawPathStack(target, frames, origin, colorOf) {
  const segs = commonSegments(frames);
  const own = segs.map((s) => s.values.map((v) => (v === null ? null : v / 1e6)));
  // A segment is negative when a stage's last packet is not the next
  // stage's last (reordering, or a packet one stage did not see). It is
  // stacked as zero; the legend gives its value.
  const cum = [];
  segs.forEach((_, k) => cum.push(frames.t.map((_, i) => {
    if (own.every((o) => o[i] === null)) return null;
    return own.slice(0, k + 1).reduce((sum, o) => sum + Math.max(o[i] ?? 0, 0), 0);
  })));
  const points = frames.t.length < 80 ? { show: true, size: 4 } : { show: false };
  const series = segs.map((s, k) => ({
    label: s.label || segmentLabel(s.name), scale: 'ms', stroke: css(colorOf(s.name)), width: 1, points,
    value: (_, __, ___, idx) => msText(idx === null || idx === undefined ? null : own[k][idx]),
    ...(k === 0 ? { fill: `color-mix(in srgb, ${css(colorOf(s.name))} 35%, transparent)` } : {}),
  }));
  series.push({ label: 'network', scale: 'ms', stroke: css('--text-muted'), width: 1.2, dash: [5, 4],
    points, value: (_, v) => msText(v) });
  const bands = segs.slice(1).map((s, k) => ({
    series: [k + 2, k + 1], fill: `color-mix(in srgb, ${css(colorOf(s.name))} 35%, transparent)` }));
  pathChart(target, [msAxis('milliseconds')], series,
    [frames.t.map((t) => t - origin), ...cum, frames.network_ns.map((v) => (v === null ? null : v / 1e6))],
    { bands });
}

function drawPathWindows(target, windows, origin, colorOf, only) {
  const p95 = only ? windows.p95.filter((s) => only.has(s.name)) : windows.p95;
  pathChart(target, [msAxis('milliseconds')],
    p95.map((s) => ({ label: segmentLabel(s.name), scale: 'ms', stroke: css(colorOf(s.name)),
      width: 1.6, value: (_, v) => msText(v) })),
    [windows.t.map((t) => t - origin), ...p95.map((s) => s.values.map((v) => (v === null ? null : v / 1e6)))]);
}

function countAxis(label, scale, side = 3) {
  return { ...msAxis(label), scale, side, grid: side === 1 ? { show: false } : msAxis(label).grid };
}

function drawPathCounts(target, frames, origin, picks, twoScales) {
  const x = frames.t.map((t) => t - origin);
  const points = frames.t.length < 80 ? { show: true, size: 4 } : { show: false };
  const axes = twoScales
    ? [countAxis(picks[0][1], 'n'), countAxis(picks[1][1], 'n2', 1)]
    : [countAxis('count', 'n')];
  pathChart(target, axes,
    picks.map(([key, label, color], i) => ({ label, scale: twoScales && i === 1 ? 'n2' : 'n',
      stroke: css(color), width: 1.6, points, value: (_, v) => (v === null ? '—' : String(v)) })),
    [x, ...picks.map(([key]) => frames[key])]);
}

function drawPath(path, origin) {
  const card = $('pathCard');
  if (!path || !path.directions.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const dirs = path.directions.map((d) => d.dir);
  if (!dirs.includes(state.pathDir)) state.pathDir = dirs[0];
  fillSelect($('pathDir'), dirs.map((d) => [d, d]), state.pathDir);
  const d = path.directions.find((x) => x.dir === state.pathDir);
  const zero = origin ?? d.frames.t[0] ?? d.windows.t[0] ?? 0;

  // One colour per segment, the same in both panels that name it.
  // The segments the frames took; per second, the same ones, when there are
  // frames to say which.
  const common = commonSegments(d.frames);
  const only = common.length ? new Set(common.map((s) => s.name)) : null;
  const names = [...new Set([...common, ...d.windows.p95].map((s) => s.name))];
  const colorOf = (name) => (name === 'other' ? '--text-faint'
    : SEGMENT_COLORS[names.indexOf(name) % SEGMENT_COLORS.length]);

  const frames = d.frames.t.length;
  $('pathBadge').textContent = `${frames} frame${frames === 1 ? '' : 's'} · ${d.windows.t.length} s`;
  const panels = [];
  if (frames && d.frames.segments.length) panels.push(['Per frame, by segment', (t) => drawPathStack(t, d.frames, zero, colorOf)]);
  if (d.windows.t.length) panels.push(['p95 per second, by segment', (t) => drawPathWindows(t, d.windows, zero, colorOf, only)]);
  if (frames && d.frames.tbs.some((v) => v !== null)) {
    panels.push(['TBs and PRBs per frame', (t) => drawPathCounts(t, d.frames, zero,
      [['tbs', 'TBs', '--accent'], ['prbs', 'PRBs', '--blue']], true)]);
    panels.push(['Retransmissions per frame', (t) => drawPathCounts(t, d.frames, zero,
      [['harq_retx', 'HARQ', '--rose'], ['rlc_retx', 'RLC', '--amber']], false)]);
  }
  const grid = $('pathPanels');
  grid.innerHTML = panels.map(([title], i) =>
    `<div class="ran-panel"><h3>${escapeHtml(title)}</h3><div class="chart" id="pathPanel${i}"></div></div>`)
    .join('');
  panels.forEach(([, draw], i) => draw($(`pathPanel${i}`)));
}

/* ── radio (DU/CU) ──────────────────────────────────────────────────────
   The DU's and CU's view of the same session, from whichever RAN source logged it:
   the metrics tap (`mec-cast-ran`, rich, per report) or the E2 xApp
   (`mec-cast-ran-kpm`, the KPM subset, 1 s). Metric names are the canonical
   ones of mec-cast's ran/schema/metrics.md. */

const RAN_SOURCES = { json: 'Metrics tap', kpm: 'KPM (E2 xApp)' };

//: Each panel: canonical metrics for the chosen UE (or the cell), one unit.
const RAN_PANELS = [
  { title: 'Throughput', unit: 'Mbit/s', scale: 1e-6,
    metrics: [['ue.ul_throughput_bps', 'uplink', '--accent'], ['ue.dl_throughput_bps', 'downlink', '--blue']] },
  { title: 'MCS and CQI', unit: 'index',
    metrics: [['ue.ul_mcs', 'UL MCS', '--accent'], ['ue.dl_mcs', 'DL MCS', '--blue'], ['ue.cqi', 'CQI', '--violet']] },
  { title: 'Uplink buffer (BSR)', unit: 'kB', scale: 1e-3,
    metrics: [['ue.ul_bsr_bytes', 'UL BSR', '--amber'], ['ue.dl_buffer_bytes', 'DL buffer', '--blue']] },
  { title: 'HARQ failures per report', unit: 'count',
    metrics: [['ue.ul_harq_nok', 'UL nok', '--rose'], ['ue.dl_harq_nok', 'DL nok', '--amber']] },
  { title: 'Signal', unit: 'dB',
    metrics: [['ue.pusch_snr_db', 'PUSCH SNR', '--accent'], ['ue.pucch_snr_db', 'PUCCH SNR', '--violet']] },
  { title: 'Cell PRBs used', unit: 'PRB', cell: true,
    metrics: [['cell.pusch_prbs_used_mean', 'PUSCH', '--accent'], ['cell.pdsch_prbs_used_mean', 'PDSCH', '--blue']] },
];

function fillSelect(select, options, chosen) {
  select.innerHTML = options
    .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
    .join('');
  select.value = chosen;
}

/** Vertical markers for the xApp's control actions, labelled with the cap. */
function controlMarkers(controls, origin) {
  return (chart) => {
    const ctx = chart.ctx;
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.2;
    ctx.font = `10px ${css('--mono')}`;
    for (const c of controls) {
      const x = chart.valToPos(c.t - origin, 'x', true);
      if (!Number.isFinite(x) || x < chart.bbox.left || x > chart.bbox.left + chart.bbox.width) continue;
      const refused = c.outcome === 'failed';
      ctx.strokeStyle = refused ? css('--rose') : css('--text-faint');
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(x, chart.bbox.top);
      ctx.lineTo(x, chart.bbox.top + chart.bbox.height);
      ctx.stroke();
      ctx.fillText(`${c.action} ${c.max_prb_ratio ?? ''}%`, x + 3, chart.bbox.top + 10);
    }
    ctx.restore();
  };
}

/** The panel's metrics this source reported for this UE, with data. */
function ranPicks(panel, source, ue) {
  const key = panel.cell ? '' : ue;
  return panel.metrics
    .map(([metric, label, color]) => ({
      label, color,
      series: source.series.find((s) => s.metric === metric && s.ue === key),
    }))
    .filter((p) => p.series && p.series.values.some((v) => v !== null));
}

function drawRanPanel(target, panel, picked, source, origin, controls) {
  const scale = panel.scale || 1;
  const fmt = (v) => (v === null || v === undefined ? '—'
    : `${(Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2))} ${panel.unit}`);
  const options = {
    ...chartSize(target, 180),
    scales: { x: { time: false }, y: {} },
    legend: { live: true },
    cursor: { drag: { x: true, y: false } },
    axes: [elapsedAxis(), { ...msAxis(panel.unit), scale: 'y' }],
    series: [
      { label: 'elapsed', value: (_, v) => clock(v) },
      ...picked.map((p) => ({ label: p.label, scale: 'y', stroke: css(p.color), width: 1.6,
        spanGaps: false, value: (_, v) => fmt(v) })),
    ],
    hooks: { draw: [controlMarkers(controls, origin)] },
  };
  state.charts.push(new uPlot(options, panelData(picked, source, origin, scale), target));
}

/** One panel's columns, on only the time points where it has values.
 *
 *  A source's time axis is the union of every message it logged. OCUDU sends
 *  the scheduler, RLC and DU-MAC metrics as separate messages, so a per-UE
 *  throughput reading sits between two points that carry only RLC or MAC
 *  rows. Plotted on the shared axis every reading was isolated by nulls --
 *  a zero-length segment, nothing drawn. Points where none of this panel's
 *  metrics reported are dropped instead; a real outage, a gap of more than
 *  three report periods, is kept as a break in the line. */
function panelData(picked, source, origin, scale) {
  const keep = source.t
    .map((_, i) => i)
    .filter((i) => picked.some((p) => p.series.values[i] !== null));
  const xs = keep.map((i) => source.t[i] - origin);
  const steps = xs.slice(1).map((x, i) => x - xs[i]).filter((d) => d > 0).sort((a, b) => a - b);
  const period = steps.length ? steps[Math.floor(steps.length / 2)] : 0;
  const x = [];
  const ys = picked.map(() => []);
  keep.forEach((i, k) => {
    if (k > 0 && period > 0 && xs[k] - xs[k - 1] > 3 * period) {
      x.push((xs[k] + xs[k - 1]) / 2);              // break the line here
      ys.forEach((y) => y.push(null));
    }
    x.push(xs[k]);
    picked.forEach((p, j) => {
      const v = p.series.values[i];
      ys[j].push(v === null ? null : v * scale);
    });
  });
  return [x, ...ys];
}

function drawRan(ran, origin) {
  const card = $('ranCard');
  if (!ran || !ran.sources.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const zero = origin ?? ran.sources[0].t[0] ?? 0;

  const available = ran.sources.map((s) => s.source);
  if (!available.includes(state.ranSource)) state.ranSource = available[0];
  fillSelect($('ranSource'), ran.sources.map((s) => [s.source, RAN_SOURCES[s.source] || s.source]),
    state.ranSource);
  const source = ran.sources.find((s) => s.source === state.ranSource);

  if (!source.ues.includes(state.ranUe)) state.ranUe = source.ues[0] ?? '';
  // du-ue:<n> is an RLC row that arrived before any scheduler report named
  // the UE's RNTI (mec-cast's ran/schema/metrics.md).
  const ueLabel = (ue) => (ue.startsWith('e2:') ? `E2 UE ${ue.slice(3)}`
    : ue.startsWith('du-ue:') ? `DU UE ${ue.slice(6)} (no RNTI yet)` : `RNTI ${ue}`);
  fillSelect($('ranUe'), source.ues.length ? source.ues.map((u) => [u, ueLabel(u)]) : [['', 'cell only']],
    state.ranUe);

  // One marker per control: the DU's answer (ack or failed). The `sent` row
  // before it lands a few ms earlier and would only draw a double line.
  const answered = ran.controls.filter((c) => c.outcome !== 'sent');
  const sent = answered.length;
  const refused = answered.filter((c) => c.outcome === 'failed').length;
  const badge = $('ranBadge');
  badge.textContent = `${source.t.length} reports · ${source.ues.length} UE` +
    (source.ues.length === 1 ? '' : 's') +
    (sent ? ` · ${sent} control${sent === 1 ? '' : 's'}${refused ? `, ${refused} refused` : ''}` : '');
  badge.className = `badge ${refused ? 'bad' : 'muted'}`;

  // Only panels this source can fill. KPM carries throughput and RLC volume,
  // nothing else here, and five empty frames would read as a fault.
  const shown = RAN_PANELS
    .map((panel) => ({ panel, picked: ranPicks(panel, source, state.ranUe) }))
    .filter((p) => p.picked.length);
  const missing = RAN_PANELS.filter((p) => !shown.some((s) => s.panel === p)).map((p) => p.title);
  const grid = $('ranPanels');
  grid.innerHTML = shown.map((p, i) =>
    `<div class="ran-panel"><h3>${escapeHtml(p.panel.title)}</h3><div class="chart" id="ranPanel${i}"></div></div>`)
    .join('') +
    (missing.length
      ? `<div class="ran-none">Not reported by the ${escapeHtml(RAN_SOURCES[source.source] || source.source)} ` +
        `source: ${missing.map(escapeHtml).join(', ')}.</div>`
      : '');
  shown.forEach((p, i) =>
    drawRanPanel($(`ranPanel${i}`), p.panel, p.picked, source, zero, answered));
}

/* ── render ─────────────────────────────────────────────────────────── */

function render() {
  const detail = state.detail;
  const series = state.series;
  const budgetNs = detail.slo_threshold_ns;

  state.charts.forEach((chart) => chart.destroy());
  state.charts = [];

  $('content').classList.remove('hidden');
  $('sessionCaption').innerHTML =
    `<code>${escapeHtml(detail.trace_id)}</code> · ${when(detail.started_at)} · ` +
    `${duration(detail.duration_s)} · ${detail.windows} windows · ` +
    `${detail.services.map(escapeHtml).join(', ')}`;

  const e2e = detail.metrics.e2e || null;
  const worstP99 = e2e ? e2e.p99_worst_ns : null;

  const w = weather(e2e ? e2e.p99_typical_ns : null, budgetNs);
  $('weatherGlyph').textContent = w.glyph;
  $('weatherWord').textContent = w.word;
  $('weatherSub').textContent = w.sub;

  drawGauge(e2e ? e2e.p99_typical_ns : null, budgetNs);

  const totalLost = detail.by_service.reduce(
    (sum, s) => sum + s.samples_dropped + (s.frames_missing || 0), 0);
  $('kpis').innerHTML = [
    ['typical p50', e2e ? ns(e2e.p50_typical_ns) : '—', 'median window'],
    ['worst p99', worstP99 === null ? '—' : ns(worstP99), 'single worst window'],
    ['jitter', e2e ? ns(e2e.stddev_ns) : '—', 'pooled stddev'],
    ['in budget', pct(detail.slo_compliance_pct), `windows under ${budgetNs / 1e6} ms`],
    ['frames lost', totalLost.toLocaleString(), 'dropped + missing'],
    ['rate', detail.effective_rate_hz ? `${detail.effective_rate_hz.toFixed(1)} Hz` : '—', 'effective'],
  ].map(([label, value, note]) => `
    <div class="kpi">
      <div class="label">${label}</div>
      <div class="value">${value}</div>
      <div class="note">${note}</div>
    </div>`).join('');

  $('trophies').innerHTML = trophies(detail)
    .map(([kind, text]) => `<span class="badge ${kind}">${text}</span>`).join('');

  const banner = $('ptpBanner');
  if (!detail.ptp.trustworthy && e2e) {
    banner.classList.remove('hidden');
    banner.className = 'banner warn';
    banner.innerHTML = ptpMonitorDisabled(series)
      ? '<strong>No PTP monitor on this run</strong> — the recorder reported a disabled clock ' +
        'source for every window, which is normal for same-host runs and hosts without PTP ' +
        'hardware. Glass-to-glass and network subtract stamps taken on two machines, so they ' +
        'measure clock offset as much as latency here. Sender and processing stay within one ' +
        'host and remain valid.'
      : `<strong>Clock sync is not reliable for this session</strong> — only ` +
        `${pct(detail.ptp.reliable_pct)} of windows reported a PTP lock` +
        (detail.ptp.max_abs_offset_ns !== null
          ? `, peaking at ${ns(detail.ptp.max_abs_offset_ns)} of offset` : '') +
        '. Glass-to-glass and network are cross-host differences, so treat them as indicative ' +
        'only. Sender and processing are single-host and remain valid.';
  } else {
    banner.classList.add('hidden');
  }

  // One leg per chart. The sending leg -- lidar to edge -- is the
  // measurement; the return leg is informational and stays in the per-service
  // table, which is the one place a whole-session comparison belongs.
  const primary = legSeries(series, 'uplink') || series;

  drawG2G(primary, budgetNs / 1e6);
  drawBudgetSeries(primary);
  drawDonut(detail.budget);
  drawHistogram(primary.e2e_p50_ns);
  drawPtp(primary);
  drawBarcode(primary);
  fillMetrics(detail);
  fillServices(detail);
  fillShame(primary);
  drawPath(state.path, series.t.length ? series.t[0] : null);
  drawRan(state.ran, series.t.length ? series.t[0] : null);
}

/* ── wiring ─────────────────────────────────────────────────────────── */

function showError(message) {
  const box = $('error');
  box.textContent = message;
  box.classList.remove('hidden');
}

/** A run id passed in the URL, so the admin page can link straight here.
 *  Consumed once: after the first load the picker owns the selection, and a
 *  stale query string must not fight the operator's next choice. */
function requestedRun() {
  const asked = new URLSearchParams(location.search).get('run');
  return asked && asked.trim() ? asked.trim() : null;
}

async function refreshAll() {
  $('error').classList.add('hidden');
  try {
    const newest = await loadSessions();
    const asked = requestedRun();
    if (!asked) {
      if (newest) await loadSession(newest);
      return;
    }

    // The requested run may be outside the selected period, in which case it
    // is not in the picker. Loading it anyway is the honest answer — the
    // alternative is silently showing a different session than the link
    // asked for — but the picker has to say so, or the caption and the
    // dropdown disagree about what is on screen.
    const picker = $('session');
    const known = [...picker.options].some((o) => o.value === asked);
    if (!known) {
      const option = document.createElement('option');
      option.value = asked;
      option.textContent = `${asked.slice(0, 8)} · outside this period`;
      picker.insertBefore(option, picker.firstChild);
    }
    picker.value = asked;
    $('empty').classList.add('hidden');
    $('content').classList.remove('hidden');
    try {
      await loadSession(asked);
    } catch (err) {
      // A linked run with no telemetry is an ordinary outcome, not a fault:
      // a run created and never started, or stopped inside its first
      // snapshot interval, has no windows to chart. Say that, rather than
      // "could not load sessions" — the sessions loaded fine.
      showError(
        `Run ${asked.slice(0, 8)} has no telemetry yet — it may not have run ` +
        `long enough to report a window. Pick another session above.`);
      if (newest && newest !== asked) {
        // Move the picker with the content. Leaving it on the failed run
        // while the charts show a different one is the exact mismatch this
        // branch exists to avoid.
        picker.value = newest;
        await loadSession(newest);
      }
    }
  } catch (err) {
    showError(`Could not load sessions: ${err.message}`);
  }
}

$('period').addEventListener('change', () => {
  const custom = $('period').value === 'custom';
  $('customFrom').classList.toggle('hidden', !custom);
  $('customTo').classList.toggle('hidden', !custom);
  if (!custom) refreshAll();
});

$('session').addEventListener('change', async (event) => {
  $('error').classList.add('hidden');
  try {
    await loadSession(event.target.value);
  } catch (err) {
    showError(`Could not load session: ${err.message}`);
  }
});

$('ranSource').addEventListener('change', (event) => {
  state.ranSource = event.target.value;
  state.ranUe = null;
  if (state.detail) render();
});

$('pathDir').addEventListener('change', (event) => {
  state.pathDir = event.target.value;
  if (state.detail) render();
});

$('ranUe').addEventListener('change', (event) => {
  state.ranUe = event.target.value;
  if (state.detail) render();
});

$('slo').addEventListener('change', () => {
  if (state.detail) loadSession(state.detail.trace_id).catch((e) => showError(e.message));
});

/* ── auto refresh ───────────────────────────────────────────────────────
   Off by default: this page is read while someone reasons about a run, and
   a view that moves under them is worse than one they refresh themselves. */

const REFRESH_MS = 5000;
let refreshTimer = null;
let refreshInFlight = false;

/** Reload the list, the table and the charts without disturbing the choice
 *  the operator made. `loadSessions` rebuilds the picker from scratch and
 *  returns the newest session, so the current selection has to be put back
 *  or every tick would drag the view to the newest run. */
async function autoTick() {
  // A query slower than the interval must not stack requests on the server.
  if (refreshInFlight) return;
  const picker = $('session');
  const picked = picker.value;
  refreshInFlight = true;
  try {
    await loadSessions();
    if (picked) {
      const known = [...picker.options].some((o) => o.value === picked);
      if (!known) {
        // The session aged out of the window while being watched. Keep it
        // rather than jumping elsewhere; the label says why it is unusual.
        const option = document.createElement('option');
        option.value = picked;
        option.textContent = `${picked.slice(0, 8)} · outside this period`;
        picker.insertBefore(option, picker.firstChild);
      }
      picker.value = picked;
      $('empty').classList.add('hidden');
      $('content').classList.remove('hidden');
      await loadSession(picked);
    }
    $('error').classList.add('hidden');
    markRefreshed();
  } catch (err) {
    // Do not switch the toggle off: a single failed poll on a busy database
    // is not a reason to stop watching. Say so and try again next tick.
    showError(`Auto refresh failed: ${err.message} — retrying in 5 s.`);
  } finally {
    refreshInFlight = false;
  }
}

function markRefreshed() {
  if (!$('autoRefresh').checked) return;
  const t = new Date();
  $('autoRefreshText').textContent =
    `on · ${String(t.getHours()).padStart(2, '0')}:` +
    `${String(t.getMinutes()).padStart(2, '0')}:` +
    `${String(t.getSeconds()).padStart(2, '0')}`;
}

function setAutoRefresh(on) {
  clearInterval(refreshTimer);
  refreshTimer = null;
  if (!on) {
    $('autoRefreshText').textContent = 'off';
    return;
  }
  $('autoRefreshText').textContent = 'on';
  autoTick();                       // act on the click, do not wait 5 s
  refreshTimer = setInterval(autoTick, REFRESH_MS);
}

$('autoRefresh').addEventListener('change', (e) => setAutoRefresh(e.target.checked));

// A hidden tab polls for nobody. Browsers throttle background timers anyway,
// so this makes the behaviour deliberate instead of implementation-defined.
document.addEventListener('visibilitychange', () => {
  if (!$('autoRefresh').checked) return;
  setAutoRefresh(!document.hidden);
  $('autoRefresh').checked = true;
});

$('reload').addEventListener('click', refreshAll);
$('fromAt').addEventListener('change', refreshAll);
$('toAt').addEventListener('change', refreshAll);

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (state.detail) render(); }, 150);
});

refreshAll();
