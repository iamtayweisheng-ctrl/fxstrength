// FXStrength front-end. Loads the static matrix.json (built by the worker and
// served from the CDN) and renders the multi-timeframe strength grid. No server,
// no framework — just fetch + render, re-polled while the tab is open.

const REFRESH_MS = 60_000;

// Where the live strength data comes from. In production the JSON lives on a
// separate `data` branch (refreshed by GitHub Actions) and is served from
// GitHub's CDN, so the site itself never rebuilds when data updates. Locally we
// just read the committed copy.
const IS_LOCAL = ['localhost', '127.0.0.1', ''].includes(location.hostname);
// Live strength data. In production a Cloudflare Pages Function serves it
// same-origin off the edge (fast, cacheable), proxying the `data` branch below.
// RAW_URL is kept as a fallback: if the same-origin copy is ever missing or
// clearly stale (e.g. a static file served because the Function isn't live), we
// refetch the data branch directly so the meter always shows live data.
// Locally we just read the committed copy.
const RAW_URL = 'https://raw.githubusercontent.com/iamtayweisheng-ctrl/fxstrength/data/matrix.json';
const DATA_URL = IS_LOCAL ? 'data/matrix.json' : '/data/matrix.json';
const STALE_FALLBACK_MS = 2 * 60 * 60 * 1000;   // >2h old ⇒ treat as stale, use RAW_URL
const CCY_NAME = {
  USD: 'US Dollar', EUR: 'Euro', JPY: 'Yen', GBP: 'Pound', AUD: 'Aussie',
  CHF: 'Franc', CAD: 'Loonie', NZD: 'Kiwi', XAU: 'Gold', XAG: 'Silver', BTC: 'Bitcoin',
};
const ARROWS = { up: '▲', down: '▼', flat: '—' };
const LINE_COLORS = {
  USD: '#f59e0b', EUR: '#ef4444', JPY: '#22d3ee', GBP: '#22c55e',
  AUD: '#3b82f6', CHF: '#a78bfa', CAD: '#a3e635', NZD: '#d946ef',
  XAU: '#fde047', XAG: '#cbd5e1', BTC: '#f7931a',
};
const LINE_ORDER = ['USD', 'EUR', 'JPY', 'GBP', 'AUD', 'CHF', 'CAD', 'NZD', 'XAU', 'XAG', 'BTC'];
// Volatile (non-fiat) assets: scored on their own volatility, and hidden by
// default on the % chart (their swings dwarf the fiats and would flatten them).
const VOLATILE = ['XAU', 'XAG', 'BTC'];
// Fixed grid row order (stable — no reshuffle on refresh). Grouped: safe havens,
// European majors, commodity dollars, then the non-fiat assets.
const GRID_ORDER = ['USD', 'JPY', 'CHF', 'GBP', 'EUR', 'AUD', 'NZD', 'CAD', 'XAU', 'XAG', 'BTC'];
let chartMain = null;
let chartDay = 'today';

// Tradeable instruments for the trade-ideas panel: the 28 fiat crosses plus
// gold, silver & bitcoin vs USD. slice(0,3)/slice(3) splits base/quote.
const PAIRS = [
  'EURUSD', 'GBPUSD', 'USDJPY', 'USDCHF', 'AUDUSD', 'USDCAD', 'NZDUSD',
  'EURGBP', 'EURJPY', 'EURCHF', 'EURAUD', 'EURCAD', 'EURNZD',
  'GBPJPY', 'GBPCHF', 'GBPAUD', 'GBPCAD', 'GBPNZD',
  'AUDJPY', 'AUDCHF', 'AUDCAD', 'AUDNZD',
  'CADJPY', 'CHFJPY', 'NZDJPY', 'NZDCHF', 'NZDCAD', 'CADCHF',
  'XAUUSD', 'XAGUSD', 'BTCUSD',  // gold, silver & bitcoin vs USD
];
let ideasTf = 'daily';
let lastMatrix = null;

// Risk-on (commodity) vs safe-haven currencies, for the risk gauge.
const RISK_ON = ['AUD', 'NZD', 'CAD'];
const HAVENS = ['USD', 'JPY', 'CHF'];

// score (0-10) -> colour, interpolated red → grey → green
function scoreColor(s) {
  const t = Math.max(0, Math.min(10, s)) / 10;      // 0..1
  if (t < 0.5) {                                     // red → neutral
    const k = t / 0.5;
    return `rgb(${239 - k * 139}, ${68 + k * 48}, ${68 + k * 71})`;
  }
  const k = (t - 0.5) / 0.5;                          // neutral → green
  return `rgb(${100 - k * 66}, ${116 + k * 81}, ${139 - k * 45})`;
}

function cell(score, sep) {
  const c = document.createElement('div');
  c.className = 'gcell' + (sep ? ' grp-sep' : '');
  if (!score) { c.innerHTML = '<div class="bar"><span class="score">·</span></div>'; return c; }
  const col = scoreColor(score.score);
  const pct = (score.score / 10) * 100;
  c.innerHTML = `
    <div class="bar" title="${score.pct >= 0 ? '+' : ''}${score.pct}% vs the basket · rank ${score.rank}">
      <span class="fill" style="width:${pct}%;background:${col}"></span>
      <span class="score" style="color:${col}">${score.score.toFixed(1)}</span>
      <span class="arrow ${score.arrow}">${ARROWS[score.arrow] || '—'}</span>
    </div>`;
  return c;
}

function render(matrix) {
  const grid = document.getElementById('grid');
  const order = matrix.timeframe_order || Object.keys(matrix.timeframes);
  const tfs = order.filter((m) => matrix.timeframes[m]);

  grid.innerHTML = '';
  grid.style.gridTemplateColumns = `72px repeat(${tfs.length}, 1fr)`;

  // header row (with a "how to read" tooltip per timeframe)
  const TF_HELP = {
    intraday: 'Intraday — strength since the session open (5pm New York close, ~5–6am SGT). 0 = weakest → 10 = strongest; ▲ rising / ▼ falling / — flat over recent bars.',
    daily: 'Daily — strength over the last ~30 days. 0 = weakest → 10 = strongest.',
    weekly: 'Weekly — strength over the last ~26 weeks. 0 = weakest → 10 = strongest.',
  };
  grid.appendChild(hcell('', 'ghead rowlabel'));
  tfs.forEach((m) => {
    const h = hcell(m, 'ghead');
    if (TF_HELP[m]) { h.title = TF_HELP[m]; h.style.cursor = 'help'; }
    grid.appendChild(h);
  });

  // currency rows in a FIXED order (stable — no reshuffle when data refreshes);
  // anything not in GRID_ORDER (future assets) falls in at the end.
  const present = new Set(matrix.currencies);
  const ccys = GRID_ORDER.filter((c) => present.has(c))
    .concat(matrix.currencies.filter((c) => !GRID_ORDER.includes(c)));

  let sepDone = false;
  ccys.forEach((ccy) => {
    const scores = tfs.map((m) => matrix.timeframes[m].scores[ccy]);
    const isVol = VOLATILE.includes(ccy);
    const sep = isVol && !sepDone;      // divider above the first non-fiat asset
    if (isVol) sepDone = true;
    const label = hcell('', 'ghead rowlabel' + (sep ? ' grp-sep' : ''));
    const ccySpan = `<span class="ccy${isVol ? ' metal' : ''}">${ccy}</span>`;
    // Gold row links to the dedicated gold strength meter page.
    label.innerHTML = ccy === 'XAU'
      ? `<a class="ccy-link" href="/gold-strength-meter" title="Gold strength meter — live XAU vs the majors">${ccySpan}</a>`
      : ccySpan;
    label.title = (CCY_NAME[ccy] || ccy) + (isVol
      ? ' — scored against its OWN normal volatility (0 = weak, 10 = strong for this asset), so it is not directly comparable to the currencies.'
      : '');

    // highlight rows aligned strong / weak across every timeframe
    const vals = scores.filter(Boolean).map((s) => s.score);
    if (vals.length === tfs.length && vals.every((v) => v >= 6.5)) label.classList.add('aligned-strong');
    if (vals.length === tfs.length && vals.every((v) => v <= 3.5)) label.classList.add('aligned-weak');

    grid.appendChild(label);
    scores.forEach((s) => grid.appendChild(cell(s, sep)));
  });

  // status line
  // Show how old the published snapshot is — honest about lag rather than
  // implying it's live. Goes amber only when it's lagging during market hours
  // (data is legitimately old at weekends, when FX is closed).
  const gen = new Date(matrix.generated_at);
  const ageMin = Math.max(0, Math.round((Date.now() - gen.getTime()) / 60000));
  const ageTxt = ageMin < 60 ? `${ageMin}m ago` : `${Math.floor(ageMin / 60)}h ${ageMin % 60}m ago`;
  const updEl = document.getElementById('updated');
  updEl.textContent =
    `updated ${gen.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · ${ageTxt}`;
  updEl.title = 'When the published data snapshot was last rebuilt.';
  updEl.classList.toggle('stale', ageMin > 45 && !!matrix.market_open);
  const mkt = document.getElementById('market-status');
  mkt.textContent = matrix.market_open ? 'Market open' : 'Market closed';
  mkt.className = 'market ' + (matrix.market_open ? 'open' : 'closed');
  if (matrix.source) document.getElementById('src').textContent = matrix.source;
}

function hcell(text, cls) {
  const d = document.createElement('div');
  d.className = cls;
  d.textContent = text;
  return d;
}

// ── risk sentiment ──────────────────────────────────────────────────────
// FX-derived gauge (commodity currencies vs havens) plus VIX / S&P context.
function renderRisk(matrix) {
  const sec = document.querySelector('.risk');
  if (!sec) return;
  const tf = matrix.timeframes.daily ? 'daily' : matrix.timeframe_order[0];
  const sc = matrix.timeframes[tf].scores;
  const avg = (arr) => {
    const vals = arr.map((c) => (sc[c] ? sc[c].score : 5));
    return vals.reduce((a, b) => a + b, 0) / vals.length;
  };
  const gauge = avg(RISK_ON) - avg(HAVENS);        // roughly -10 … +10
  const pos = Math.max(2, Math.min(98, ((gauge + 10) / 20) * 100));
  document.getElementById('risk-needle').style.left = pos + '%';

  const lbl = document.getElementById('risk-label');
  const state = gauge > 1.5 ? 'on' : gauge < -1.5 ? 'off' : 'mid';
  lbl.textContent = `${state === 'on' ? 'Risk ON' : state === 'off' ? 'Risk OFF' : 'Mixed'} · FX ${gauge >= 0 ? '+' : ''}${gauge.toFixed(1)}`;
  lbl.className = 'risk-label ' + state;

  renderRiskTrend(matrix.risk, gauge);

  const m = matrix.market || {};
  const chips = [];
  if (m.vix) {
    const lv = m.vix.level;
    const band = lv >= 30 ? 'high' : lv >= 20 ? 'elevated' : lv >= 15 ? 'normal' : 'calm';
    chips.push(`<div class="rchip ${lv >= 20 ? 'off' : 'on'}">VIX ${lv} <span>${band} · ${m.vix.chg >= 0 ? '+' : ''}${m.vix.chg}</span></div>`);
  }
  if (m.sp500) {
    const up = m.sp500.pct >= 0;
    chips.push(`<div class="rchip ${up ? 'on' : 'off'}">S&amp;P 500 <span>${up ? '+' : ''}${m.sp500.pct}% · ${m.sp500.level}</span></div>`);
  }
  document.getElementById('risk-context').innerHTML =
    chips.join('') || '<span class="hint">Market context unavailable.</span>';
}

// Day-over-day context for the risk gauge: a "vs yesterday" delta plus a small
// 7-day sparkline, so +1.2 reads as a move or a hold rather than a bare number.
function renderRiskTrend(risk, liveGauge) {
  const el = document.getElementById('risk-trend');
  if (!el) return;
  if (!risk || !risk.history || risk.history.length < 2) { el.innerHTML = ''; return; }
  const h = risk.history.slice();
  // keep the live headline and the sparkline's last point in sync
  if (typeof liveGauge === 'number') h[h.length - 1] = { d: h[h.length - 1].d, g: +liveGauge.toFixed(2) };
  const gs = h.map((p) => p.g);
  const delta = +(gs[gs.length - 1] - gs[gs.length - 2]).toFixed(1);
  const dir = delta > 0.05 ? 'on' : delta < -0.05 ? 'off' : 'mid';
  const arrow = delta > 0.05 ? '▲' : delta < -0.05 ? '▼' : '—';

  // sparkline (viewBox units); y flips so higher gauge sits higher
  const W = 150, H = 34, pad = 3;
  const lo = Math.min(-2, ...gs), hi = Math.max(2, ...gs);
  const x = (i) => pad + (i * (W - 2 * pad)) / (gs.length - 1);
  const y = (v) => H - pad - ((v - lo) / (hi - lo)) * (H - 2 * pad);
  const zeroY = y(0).toFixed(1);
  const pts = gs.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const last = gs[gs.length - 1];
  const spark =
    `<svg class="risk-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">` +
    `<line x1="${pad}" y1="${zeroY}" x2="${W - pad}" y2="${zeroY}" class="risk-spark-zero"/>` +
    `<polyline points="${pts}" class="risk-spark-line"/>` +
    `<circle cx="${x(gs.length - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="2.5" class="risk-spark-dot ${dir}"/>` +
    `</svg>`;

  el.innerHTML =
    `<span class="risk-dd ${dir}">${arrow} ${delta >= 0 ? '+' : ''}${delta} vs yesterday</span>` +
    spark +
    `<span class="risk-range hint">7-day range ${Math.min(...gs).toFixed(1)} to ${Math.max(...gs).toFixed(1)}</span>`;
}

// ── trade ideas ─────────────────────────────────────────────────────────
// For each pair, the strength gap between its two currencies. Buy the strong
// one / sell the weak one; a wider gap = a clearer imbalance. Pure client-side
// derivation from the grid scores — no worker involvement.
function renderIdeas(matrix) {
  const list = document.getElementById('ideas-list');
  if (!list) return;
  const tf = matrix.timeframes[ideasTf] ? ideasTf : matrix.timeframe_order[0];
  const scores = matrix.timeframes[tf].scores;

  const ideas = PAIRS.map((p) => {
    const base = p.slice(0, 3), quote = p.slice(3);
    const b = scores[base], q = scores[quote];
    if (!b || !q) return null;
    const gap = b.score - q.score;                 // 0–10 scale, consistent with grid
    const buy = gap >= 0;
    return {
      pair: p, buy,
      strongC: buy ? base : quote, weakC: buy ? quote : base,
      strongS: buy ? b.score : q.score, weakS: buy ? q.score : b.score,
      gap: Math.abs(gap),
    };
  }).filter(Boolean).sort((a, b) => b.gap - a.gap).slice(0, 8);

  list.innerHTML = ideas.map((i) => {
    const dir = i.buy ? 'buy' : 'sell';
    const pct = Math.min(100, (i.gap / 10) * 100);
    return `
      <div class="idea ${dir}">
        <div class="idea-top">
          <span class="idea-pair">${i.pair}</span>
          <span class="idea-dir ${dir}">${i.buy ? 'Buy' : 'Sell'}</span>
        </div>
        <div class="idea-detail">
          <span class="s-strong">${i.strongC} ${i.strongS.toFixed(1)}</span>
          &nbsp;vs&nbsp;
          <span class="s-weak">${i.weakC} ${i.weakS.toFixed(1)}</span>
        </div>
        <div class="idea-gap"><span style="width:${pct}%"></span></div>
        <div class="idea-gaptext">strength gap ${i.gap.toFixed(1)} / 10</div>
      </div>`;
  }).join('') || '<p class="loading">No data.</p>';
}

function initIdeasToggle() {
  const bar = document.getElementById('ideas-tf');
  if (!bar) return;
  bar.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-tf]');
    if (!btn) return;
    ideasTf = btn.dataset.tf;
    bar.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    if (lastMatrix) renderIdeas(lastMatrix);
  });
}

// ── intraday line chart (single, full-width, Today / Previous-day toggle) ──
let intraData = null;      // stashed intraday block for toggle + theme rebuilds
let weeklyData = null;     // weekly-trend block (thisweek / lastweek), daily points

// Custom hover mode: like 'nearest', but always resolves to a SINGLE element — so the
// tooltip shows only the line under the cursor, even where several lines overlap at the
// same pixel (which 'nearest' returns as a tie). Deterministic: first of the tie wins.
if (typeof Chart !== 'undefined' && Chart.Interaction && !Chart.Interaction.modes.single) {
  Chart.Interaction.modes.single = function (chart, e, options, useFinalPosition) {
    const items = Chart.Interaction.modes.nearest(chart, e, options, useFinalPosition);
    return items.length ? [items[0]] : items;
  };
}

function chartOpts() {
  const cs = getComputedStyle(document.body);
  const tick = cs.getPropertyValue('--chart-tick').trim() || '#5b6884';
  const grid = cs.getPropertyValue('--chart-grid').trim() || 'rgba(30,39,64,.5)';
  const legend = cs.getPropertyValue('--muted').trim() || '#8a97b1';
  const zero = cs.getPropertyValue('--ink').trim() || '#e7ecf5';   // prominent 0.0 baseline
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    // 'single' → hovering shows only the one line under the cursor, not every currency at that x.
    interaction: { mode: 'single', intersect: false },
    plugins: {
      legend: { labels: { color: legend, boxWidth: 10, boxHeight: 10, font: { size: 11 } } },
      tooltip: {
        callbacks: {
          label: (c) => `${c.dataset.label}: ${c.parsed.y >= 0 ? '+' : ''}${c.parsed.y.toFixed(2)}%`,
        },
      },
    },
    scales: {
      x: { ticks: { color: tick, maxTicksLimit: 12, font: { size: 10 } }, grid: { color: grid } },
      y: {
        title: { display: true, text: '% move vs the other currencies (since the NY-close session open)', color: tick, font: { size: 10 } },
        ticks: { color: tick, font: { size: 10 }, callback: (v) => v.toFixed(2) + '%' },
        grid: {
          color: (ctx) => (ctx.tick && ctx.tick.value === 0 ? zero : grid),
          lineWidth: (ctx) => (ctx.tick && ctx.tick.value === 0 ? 1.5 : 1),
        },
      },
    },
  };
}

// ── Focus-pair filter for the strength-trend chart ──────────────────────
// Selecting a pair isolates its two currencies (hides the rest); "Show all"
// restores the default view (fiats on, metals/BTC off). Same 28 crosses as the
// driver meter's pair picker. Applied only when the chart is (re)created, so a
// live data refresh still preserves the user's own legend toggles.
const PAIR_BASE = ['EUR', 'GBP', 'AUD', 'NZD', 'USD', 'CAD', 'CHF', 'JPY'];
let trendPair = 'all';
function buildTrendPairs() {
  const sel = document.getElementById('trend-pair');
  if (!sel) return;
  const pairs = [];
  for (let i = 0; i < PAIR_BASE.length; i++)
    for (let j = i + 1; j < PAIR_BASE.length; j++) pairs.push(PAIR_BASE[i] + PAIR_BASE[j]);
  pairs.sort();
  const fiatOpts = pairs.map((p) => { const v = p.slice(0, 3) + '/' + p.slice(3); return `<option value="${v}">${v}</option>`; }).join('');
  // Metals & crypto vs USD — the filter isolates the asset + USD; the y-axis auto-scales
  // to fit their larger swings (which is why they're hidden in the default all-fiats view).
  const assetOpts = ['XAU/USD', 'XAG/USD', 'BTC/USD'].map((v) => `<option value="${v}">${v}</option>`).join('');
  sel.innerHTML = '<option value="all">All pairs</option>' +
    `<optgroup label="Currencies">${fiatOpts}</optgroup>` +
    `<optgroup label="Metals &amp; crypto">${assetOpts}</optgroup>`;
}
function applyPairFilter(pair) {
  if (!chartMain) return;
  const two = (pair && pair !== 'all') ? pair.split('/') : null;
  chartMain.data.datasets.forEach((d, i) => {
    const visible = two ? two.includes(d.label) : !VOLATILE.includes(d.label);
    chartMain.setDatasetVisibility(i, visible);
  });
  chartMain.update('none');
}
function initTrendFilter() {
  buildTrendPairs();
  const sel = document.getElementById('trend-pair');
  const all = document.getElementById('trend-showall');
  if (sel) sel.addEventListener('change', () => { trendPair = sel.value; applyPairFilter(trendPair); });
  if (all) all.addEventListener('click', () => { trendPair = 'all'; if (sel) sel.value = 'all'; applyPairFilter('all'); });
}

function datasets(lines) {
  return LINE_ORDER.filter((c) => lines[c]).map((c) => {
    const vol = VOLATILE.includes(c);
    return {
      label: c,
      data: lines[c],
      borderColor: LINE_COLORS[c] || '#888',
      backgroundColor: LINE_COLORS[c] || '#888',
      borderWidth: 2,
      borderDash: vol ? [5, 4] : [],
      pointRadius: 0,
      pointHoverRadius: 3,
      tension: 0.25,
      hidden: vol,              // metals/BTC off by default (their swings dwarf the fiats)
    };
  });
}

// The intraday chart resets at the 17:00 New York close (the standard FX daily
// rollover): 21:00 UTC in US summer, 22:00 UTC in winter — ~5–6am SGT, when gold
// has its CME break and volume is thin. These helpers derive that boundary in a
// DST-aware way from the America/New_York zone, and must stay in lockstep with
// session_key() in worker/build_matrix.py.
function etOffsetHours(d) {                     // e.g. -4 (EDT) or -5 (EST)
  const et = new Date(d.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const utc = new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }));
  return Math.round((et - utc) / 3600000);
}
function nyCloseUTCHour(d) { return 17 - etOffsetHours(d); }   // UTC hour of 17:00 New York
// The session's opening UTC date — matches build_matrix.session_key().
function currentSessionKey(now) {
  const shifted = new Date(now.getTime() - nyCloseUTCHour(now) * 3600000);
  return shifted.toISOString().slice(0, 10);
}

// Countdown to the next 17:00 New York close — the moment the "since session open"
// chart zeroes out and a fresh trading day begins. Only shown on the live "Today" view.
function updateResetCountdown() {
  const el = document.getElementById('chart-countdown');
  if (!el) return;
  if (chartDay !== 'today') { el.textContent = ''; return; }
  const now = new Date();
  let next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), nyCloseUTCHour(now), 0, 0, 0);
  if (next <= now.getTime()) next += 86400000;
  const s = Math.max(0, Math.floor((next - now.getTime()) / 1000));
  const p = (n) => String(n).padStart(2, '0');
  el.textContent = `🕒 resets in ${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

// chartDay can be an intraday view ('today' / 'prev') or a weekly view
// ('thisweek' / 'lastweek', daily points rebased to Monday's open).
function isWeeklyView() { return chartDay === 'thisweek' || chartDay === 'lastweek'; }

function setChartYTitle(weekly) {
  if (!chartMain) return;
  try {
    chartMain.options.scales.y.title.text = weekly
      ? "% move vs the other currencies (since the week's open)"
      : '% move vs the other currencies (since the NY-close session open)';
  } catch (e) { /* ignore */ }
}

function drawChart() {
  if (typeof Chart === 'undefined') return;
  const weekly = isWeeklyView();
  const src = weekly ? (weeklyData && weeklyData[chartDay]) : (intraData && intraData[chartDay]);
  const label = document.getElementById('chart-day-label');
  const dateEl = document.getElementById('chart-date');
  const el = document.getElementById('chart-main');
  if (!el) return;
  updateResetCountdown();                  // clears itself unless chartDay === 'today'
  const fallbackLabel = weekly ? (chartDay === 'thisweek' ? 'This week' : 'Last week')
                               : (chartDay === 'today' ? 'Today' : 'Previous day');
  if (!src) {
    if (label) label.textContent = fallbackLabel;
    if (chartMain) { chartMain.destroy(); chartMain = null; }
    if (dateEl) dateEl.textContent = (weekly && chartDay === 'thisweek')
      ? 'not enough data yet — check back after Monday’s close'
      : '(no data)';
    return;
  }
  if (weekly) {
    if (label) label.textContent = fallbackLabel;
    // times[0] is the "open" baseline node; the first real day is times[1].
    const days = (src.times || []).filter((t) => t !== 'open');
    const span = days.length ? days[0] + ' – ' + days[days.length - 1] : '';
    if (dateEl) dateEl.textContent = 'week of ' + span + (chartDay === 'thisweek' ? ' · to date' : '');
  } else {
    // Be honest about "Today": if the latest session isn't the current trading day
    // (weekend / market closed), it's the last completed session, not a live day.
    const sessionNow = currentSessionKey(new Date());
    const isLiveToday = chartDay === 'today' && src.date === sessionNow;
    if (label) label.textContent = chartDay === 'today' ? (isLiveToday ? 'Today (live)' : 'Latest session') : 'Previous day';
    if (dateEl) dateEl.textContent = 'session opened ' + src.date + (chartDay === 'today' && !isLiveToday ? ' · market closed' : '');
  }
  const ds = datasets(src.lines);
  if (chartMain) {                         // update in place, keep legend toggles
    chartMain.data.labels = src.times;
    const byLabel = Object.fromEntries(ds.map((d) => [d.label, d.data]));
    chartMain.data.datasets.forEach((d) => { d.data = byLabel[d.label] || []; });
    setChartYTitle(weekly);
    chartMain.update('none');
  } else {
    chartMain = new Chart(el, { type: 'line', data: { labels: src.times, datasets: ds }, options: chartOpts() });
    setChartYTitle(weekly);
    chartMain.update('none');
    if (trendPair !== 'all') applyPairFilter(trendPair);   // restore focus after a rebuild
  }
}

function renderCharts(intra) {
  intraData = intra || null;
  drawChart();
}

// Fetch the matrix same-origin (edge-cached via the Pages Function). If that
// copy is missing or clearly stale, fall back to the raw data branch once so the
// meter always shows live data even if the Function isn't live.
async function getJSON(url) {
  const r = await fetch(url);                 // default cache mode: first paint can hydrate from a fresh cached copy
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
function isStale(m) {
  const t = m && m.generated_at ? Date.parse(m.generated_at) : NaN;
  return !isNaN(t) && (Date.now() - t) > STALE_FALLBACK_MS;
}
async function fetchMatrix() {
  const matrix = await getJSON(DATA_URL);
  if (!IS_LOCAL && isStale(matrix)) {
    try { return await getJSON(RAW_URL + '?t=' + Date.now()); } catch (e) { /* keep same-origin copy */ }
  }
  return matrix;
}

async function load() {
  try {
    const matrix = await fetchMatrix();
    lastMatrix = matrix;
    render(matrix);
    renderRisk(matrix);
    renderIdeas(matrix);
    weeklyData = matrix.weekly_trend || null;
    renderCharts(matrix.timeframes.intraday);
  } catch (e) {
    document.getElementById('grid').innerHTML =
      `<p class="loading">Couldn't load strength data (${e.message}). Retrying…</p>`;
  }
}

// Plausible custom-event helper (safe if the script is blocked/not loaded).
function track(event, props) {
  try { if (window.plausible) window.plausible(event, props ? { props } : undefined); } catch (e) { /* ignore */ }
}

// Email capture → ESP. Set SUBSCRIBE_ENDPOINT to the ESP's subscribe URL once the
// list is created (MailerLite/Beehiiv/Kit). Until then the form still validates,
// fires the Plausible "Signup" goal (so we measure intent + source immediately),
// and acknowledges — the real POST turns on the moment the endpoint is filled.
// Brevo subscription form endpoint (from the form's embed). The site's own styled
// form posts here directly; the response is opaque (no-cors), so we verify the
// contact lands via Brevo Contacts. 'email_address_check' is Brevo's honeypot (stays empty).
const SUBSCRIBE_ENDPOINT = 'https://95e1cb32.sibforms.com/serve/MUIFAIKhyQh6CGkKVNSeY3PosPVQD4EVB-LtNRAK6boe5Ftk9MfOVfqm8jCWu3t7Vr6jgB3f5szihJ4r_0drvErPkuxB-uBanxXUJqsebdxRjpqi-AM3eH-VtDQaKSWbsWQ54ntlFxGz9vd3mItlg_naooEP1Dfz1PSdgaDhyVoGYkxqmzzpUVlVhE02yNKtBiplU09v5l7Lnq6J8w==';

// Wires an email-capture form to Brevo + the Plausible 'Signup' goal. `location`
// ('top' | 'bottom') is sent as a Plausible prop so the two homepage forms can be
// told apart. `done` is the confirmation shown on success.
function initCapture(formId, noteId, location, done) {
  const form = document.getElementById(formId);
  const note = document.getElementById(noteId);
  if (!form || !note) return;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const field = form.querySelector('input[type=email]');
    const email = (field ? field.value : '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      note.textContent = 'Please enter a valid email.';
      return;
    }
    note.textContent = 'Adding you…';
    if (SUBSCRIBE_ENDPOINT) {
      try {
        const fd = new FormData();
        fd.append('EMAIL', email);
        fd.append('email_address_check', '');   // Brevo honeypot — must stay empty
        fd.append('locale', 'en');
        await fetch(SUBSCRIBE_ENDPOINT, { method: 'POST', mode: 'no-cors', body: fd });
      } catch (e) { /* opaque response in no-cors; treat as sent */ }
    }
    track('Signup', location ? { location } : undefined);
    note.textContent = done || "You're on the list — we'll be in touch when alerts launch.";
    form.reset();
  });
}

// Fire a Plausible goal when the homepage codes box is clicked (internal link,
// so sendBeacon survives the navigation).
function initCodesBox() {
  const link = document.getElementById('codes-box-link');
  if (link) link.addEventListener('click', () => track('CodesBox'));
}

function initRefresh() {
  const btn = document.getElementById('refresh');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.classList.add('spinning');
    await load();
    setTimeout(() => btn.classList.remove('spinning'), 400);
  });
}

function initChartToggle() {
  const bar = document.getElementById('chart-toggle');
  if (!bar) return;
  bar.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-day]');
    if (!btn) return;
    chartDay = btn.dataset.day;
    bar.querySelectorAll('button').forEach((b) => b.classList.toggle('active', b === btn));
    drawChart();
  });
}

// ── light / dark theme (persisted) ──────────────────────────────────────
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('fxs_theme', t); } catch (e) { /* private mode */ }
  const btn = document.getElementById('theme-toggle');
  if (btn) btn.textContent = t === 'light' ? '☀' : '☾';
}

function initTheme() {
  let saved = 'dark';
  try { saved = localStorage.getItem('fxs_theme') || 'dark'; } catch (e) { /* ignore */ }
  applyTheme(saved);
  const btn = document.getElementById('theme-toggle');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    if (chartMain) { chartMain.destroy(); chartMain = null; }  // rebuild with themed axis colours
    drawChart();
  });
}

initTheme();
load();
initCapture('capture-form', 'capture-note', 'bottom');
initCapture('top-capture-form', 'top-capture-note', 'top', "You're on the list — the weekly read lands in your inbox.");
initCodesBox();
initRefresh();
initIdeasToggle();
initChartToggle();
initTrendFilter();
updateResetCountdown();
setInterval(updateResetCountdown, 1000);
setInterval(load, REFRESH_MS);
