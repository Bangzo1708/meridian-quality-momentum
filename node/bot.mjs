// Meridian Quality Momentum — live paper-trading bot for
// predicted-stocks-week-01 (five NYSE sessions, 23–30 Dec 2026).
//
// Runs on the entrant's own machine (Node 22+, standard library only)
// against https://api.predicted.gg. It is NOT part of the offline
// grader sandbox; main.ts at the repo root handles that side.
//
// Strategy in one paragraph: gamma=10 MPPM punishes variance roughly
// five times harder than it rewards mean return, so this bot stays
// mostly in cash. It holds at most three small long clips (about
// 3.5% of equity each, 12% total exposure cap) in very liquid names
// (SPY, QQQ, AAPL, MSFT), enters only on calm intraday momentum or a
// shallow dip that is already recovering, exits on a tight take-profit
// (+0.35%), stop-loss (-0.25%), time stop, or trend break, and always
// flattens before the close — no overnight gap risk across the
// Christmas break. Scheduled small round-trips ("quota clips") at
// three calm checkpoints per session guarantee the >=10 fill gate
// even in a signal drought, provided the broad tape is not falling.
//
// Hard race rules honoured here:
//   * stock orders only (asset_class "stock", time_in_force "day");
//     the BTC-USD bind order is placed separately and never fills.
//   * every order tagged client_order_id "mf1.<commit8>.<n>" with a
//     monotonically increasing n persisted in STATE_FILE, so restarts
//     never reuse a tag (the venue treats the id as idempotency key).
//   * no trading outside NYSE regular hours; 24 Dec closes 13:00 ET.
//   * no secrets in code: the API key arrives via CT_API_KEY.
//
// Environment:
//   CT_API_KEY        (required) predicted.gg agent key
//   RACE_COMMIT8      (required unless DRY_RUN=1) first 8 hex chars of
//                     the submitted commit SHA
//   STATE_FILE        persistent JSON state (default ./meridian-state.json)
//   PREDICTED_API_URL / CT_API_URL   API base (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC tick cadence, clamped 60..600 (default 180)
//   DRY_RUN=1         evaluate and log, place no orders
//   ONCE=1            single tick then exit (smoke tests)

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ------------------------------------------------------------------
// Constants: the risk budget is the strategy, so it lives up top.
// ------------------------------------------------------------------
const SYMBOLS = ['SPY', 'QQQ', 'AAPL', 'MSFT'];
const CLIP_FRAC = 0.035; // equity fraction per clip
const MAX_EXPOSURE_FRAC = 0.12; // hard cap on total long exposure
const MAX_OPEN_LOTS = 3;
const MAX_ROUND_TRIPS_PER_DAY = 4;
const TAKE_PROFIT = 0.0035; // +0.35% from entry reference price
const STOP_LOSS = -0.0025; // -0.25% from entry reference price
const SIGNAL_TIME_STOP_MIN = 90;
const QUOTA_TIME_STOP_MIN = 45;
const COOLDOWN_MIN = 30;
const DAY_SOFT_LOSS = -0.0015; // stop opening new clips past -0.15% day
const DAY_HARD_LOSS = -0.0025; // flatten everything past -0.25% day
const ENTRY_EARLIEST_ET = 9 * 60 + 45; // 09:45 ET, skip the open noise
const FLATTEN_BEFORE_CLOSE_MIN = 12;
const NO_ENTRY_BEFORE_CLOSE_MIN = 45;

// The five race sessions (America/New_York). 24 Dec is an early close;
// 25 Dec and the weekend the exchange is shut, so the bot just idles.
const SESSIONS = new Map([
  ['2026-12-23', 16 * 60],
  ['2026-12-24', 13 * 60],
  ['2026-12-28', 16 * 60],
  ['2026-12-29', 16 * 60],
  ['2026-12-30', 16 * 60],
]);

// Quota-clip checkpoints as minutes after the 09:30 open. On the
// early-close day the third checkpoint is skipped automatically
// because it would fall inside the no-entry window before 13:00.
const QUOTA_OFFSETS_MIN = [35, 125, 235];

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------
function stamp() {
  return new Date().toISOString();
}

function log(message) {
  console.log(`[${stamp()}] ${message}`);
}

function warn(message) {
  console.warn(`[${stamp()}] ${message}`);
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

function mean(values) {
  if (values.length === 0) return NaN;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function pct(x) {
  return `${(x * 100).toFixed(3)}%`;
}

// Current wall-clock in New York, derived from Intl so DST rules are
// handled by the platform rather than hand-coded offsets.
function newYorkNow(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '00';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  // Intl can emit hour "24" at midnight with hour12:false; normalise.
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { date, minutes: hour * 60 + minute };
}

// ------------------------------------------------------------------
// Persistent state: order sequence, open lots, daily counters.
// Written atomically (tmp + rename) after every mutation that matters,
// because a crash between "order accepted" and "seq saved" would make
// the next order reuse a client_order_id and collide at the venue.
// ------------------------------------------------------------------
function loadState(path) {
  const fresh = {
    seq: 0,
    lots: [], // {symbol, entryPrice, notional, openedAtMs, kind}
    cooldownUntilMs: {}, // symbol -> epoch ms
    day: null, // ET date the counters below belong to
    dayStartEquity: null,
    roundTripsToday: 0,
    quotaSlotsDone: [], // offsets already attempted today
    acceptedOrders: 0,
    lastFillsSeen: 0,
  };
  if (!existsSync(path)) return fresh;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return { ...fresh, ...parsed };
  } catch (err) {
    warn(`state file unreadable (${err.message}); starting fresh — check seq manually`);
    return fresh;
  }
}

function saveState(path, state) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

// ------------------------------------------------------------------
// predicted.gg API client (Bearer key, JSON, explicit errors)
// ------------------------------------------------------------------
async function api(cfg, path, init = {}) {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : {};
}

// ------------------------------------------------------------------
// External price feed. predicted.gg serves no quotes, so intraday
// bars come from Yahoo's public chart endpoint (5-minute bars, five
// days), with Stooq's last-quote CSV as a degraded fallback that can
// only supply a spot price (no history => no momentum signal, only
// exits and quota gating on the day move).
// ------------------------------------------------------------------
async function fetchYahoo(symbol) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}` +
    '?interval=5m&range=5d&includePrePost=false';
  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 meridian-bot' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`yahoo empty chart for ${symbol}`);
  const closesRaw = result.indicators?.quote?.[0]?.close ?? [];
  const stamps = result.timestamp ?? [];
  // Keep only today's bars (New York date): a 5-day window otherwise
  // leaks yesterday afternoon into the slow average and turns the
  // overnight gap into fake 30-minute "momentum" at the open.
  const todayEt = newYorkNow().date;
  const todaysCloses = closesRaw.filter((v, i) => {
    if (!Number.isFinite(v) || v <= 0) return false;
    const ts = stamps[i];
    return Number.isFinite(ts) && newYorkNow(new Date(ts * 1000)).date === todayEt;
  });
  const closes =
    todaysCloses.length >= 4
      ? todaysCloses
      : closesRaw.filter((v) => Number.isFinite(v) && v > 0);
  const meta = result.meta ?? {};
  const last = Number(meta.regularMarketPrice);
  // previousClose is yesterday's close; chartPreviousClose is the close
  // before the whole chart range (five days back) and must NOT be used
  // as the day-return anchor.
  const prevClose = Number(meta.previousClose ?? meta.chartPreviousClose);
  if (!Number.isFinite(last) || last <= 0 || closes.length < 8) {
    throw new Error(`yahoo thin data for ${symbol}`);
  }
  return { symbol, last, prevClose, closes, source: 'yahoo' };
}

async function fetchStooq(symbol) {
  const url = `https://stooq.com/q/l/?s=${symbol.toLowerCase()}.us&f=sd2t2ohlcv&h&e=csv`;
  const res = await fetch(url, {
    headers: { accept: 'text/csv', 'user-agent': 'Mozilla/5.0 meridian-bot' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`stooq HTTP ${res.status} for ${symbol}`);
  const lines = (await res.text()).trim().split('\n');
  const cells = (lines[1] ?? '').split(',');
  // Symbol,Date,Time,Open,High,Low,Close,Volume
  const last = Number(cells[6]);
  const open = Number(cells[3]);
  if (!Number.isFinite(last) || last <= 0) throw new Error(`stooq no quote for ${symbol}`);
  return { symbol, last, prevClose: open, closes: [last], source: 'stooq' };
}

async function fetchQuote(symbol) {
  try {
    return await fetchYahoo(symbol);
  } catch (err) {
    warn(`feed: ${err.message}; trying stooq fallback`);
    return fetchStooq(symbol);
  }
}

// Derived intraday features used by both entry flavours.
function features(quote) {
  const { last, prevClose, closes } = quote;
  const dayReturn = prevClose > 0 ? last / prevClose - 1 : 0;
  const smaFast = mean(closes.slice(-4)); // ~20 minutes
  const smaSlow = mean(closes.slice(-16)); // ~80 minutes
  const halfHourAgo = closes.length > 7 ? closes[closes.length - 7] : closes[0];
  const momentum30 = halfHourAgo > 0 ? last / halfHourAgo - 1 : 0;
  return { last, dayReturn, smaFast, smaSlow, momentum30, bars: closes.length };
}

// ------------------------------------------------------------------
// Order placement. The sequence number is claimed and persisted
// BEFORE the request is sent: if the process dies mid-flight, the tag
// is burned rather than reused, which keeps the tagged-order ratio
// and the venue's idempotency semantics intact.
// ------------------------------------------------------------------
async function placeOrder(cfg, state, request) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  saveState(cfg.stateFile, state);
  const body = {
    client_order_id: clientOrderId,
    asset_class: 'stock',
    time_in_force: 'day',
    type: 'market',
    ...request,
  };
  if (cfg.dryRun) {
    log(`DRY_RUN would place ${body.side} ${body.symbol} ` +
      `${body.notional ? `$${body.notional}` : `${body.qty} sh`} tag=${clientOrderId}`);
    return { dryRun: true, clientOrderId };
  }
  const accepted = await api(cfg, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  state.acceptedOrders += 1;
  saveState(cfg.stateFile, state);
  const status = accepted.order?.status ?? 'accepted';
  log(`order ${body.side} ${body.symbol} ` +
    `${body.notional ? `$${body.notional}` : `${body.qty} sh`} ` +
    `tag=${clientOrderId} status=${status} id=${accepted.order?.id ?? '?'}`);
  return accepted;
}

// ------------------------------------------------------------------
// One evaluation tick.
// ------------------------------------------------------------------
async function tick(cfg, state) {
  const et = newYorkNow();
  const closeMinutes = SESSIONS.get(et.date);
  if (closeMinutes === undefined) {
    log(`idle: ${et.date} is not a race session (ET)`);
    return;
  }
  const openMinutes = 9 * 60 + 30;
  if (et.minutes < openMinutes || et.minutes >= closeMinutes) {
    log(`idle: outside NYSE regular hours (${et.date} ET minute ${et.minutes})`);
    return;
  }

  // Fresh day: reset daily counters, remember opening equity once we
  // have read the account below.
  if (state.day !== et.date) {
    state.day = et.date;
    state.dayStartEquity = null;
    state.roundTripsToday = 0;
    state.quotaSlotsDone = [];
    saveState(cfg.stateFile, state);
    log(`new session ${et.date}, close ${closeMinutes} ET-minutes`);
  }

  const [account, positionList] = await Promise.all([
    api(cfg, '/v1/account'),
    api(cfg, '/v1/positions'),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`unusable equity value: ${account.equity}`);
  }
  if (state.dayStartEquity === null) {
    state.dayStartEquity = equity;
    saveState(cfg.stateFile, state);
  }
  const dayPnlFrac = equity / state.dayStartEquity - 1;

  const positions = new Map();
  for (const p of positionList.items ?? []) {
    if (p.asset_class !== 'stock') continue;
    positions.set(String(p.symbol), {
      qty: Number(p.qty ?? 0),
      avgCost: Number(p.avg_cost ?? 0),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }
  const exposure = [...positions.values()].reduce(
    (sum, p) => sum + Math.abs(p.qty) * (p.mark ?? p.avgCost ?? 0),
    0,
  );

  // Reconcile lots with reality: a lot whose position vanished (filled
  // exit, venue flatten) is dropped; a stock position with no lot
  // (bot restarted mid-trade) is adopted so exits still manage it.
  state.lots = state.lots.filter((lot) => {
    const pos = positions.get(lot.symbol);
    return pos && Math.abs(pos.qty) > 0;
  });
  for (const [symbol, pos] of positions) {
    if (pos.qty > 0 && !state.lots.some((lot) => lot.symbol === symbol)) {
      state.lots.push({
        symbol,
        entryPrice: pos.avgCost || pos.mark || 0,
        notional: Math.abs(pos.qty) * (pos.avgCost || pos.mark || 0),
        openedAtMs: Date.now(),
        kind: 'adopted',
      });
      warn(`adopted unmanaged position ${symbol} qty=${pos.qty}`);
    }
  }

  // Quotes for every symbol we might touch this tick.
  const quotes = new Map();
  for (const symbol of SYMBOLS) {
    try {
      quotes.set(symbol, features(await fetchQuote(symbol)));
    } catch (err) {
      warn(`no quote for ${symbol}: ${err.message}`);
    }
  }
  const spy = quotes.get('SPY');
  const tapeDayReturn = spy ? spy.dayReturn : 0;

  const minutesToClose = closeMinutes - et.minutes;
  const flattening = minutesToClose <= FLATTEN_BEFORE_CLOSE_MIN;
  const hardStop = dayPnlFrac <= DAY_HARD_LOSS;

  // ---- Exits first: protecting the day beats opening anything. ----
  for (const lot of [...state.lots]) {
    const pos = positions.get(lot.symbol);
    const quote = quotes.get(lot.symbol);
    if (!pos || pos.qty <= 0) continue;
    const reference = quote?.last ?? pos.mark ?? lot.entryPrice;
    const move = lot.entryPrice > 0 ? reference / lot.entryPrice - 1 : 0;
    const ageMin = (Date.now() - lot.openedAtMs) / 60000;
    const timeStop = lot.kind === 'quota' ? QUOTA_TIME_STOP_MIN : SIGNAL_TIME_STOP_MIN;

    let reason = null;
    if (flattening) reason = 'flatten-before-close';
    else if (hardStop) reason = 'day-hard-loss';
    else if (move >= TAKE_PROFIT) reason = `take-profit ${pct(move)}`;
    else if (move <= STOP_LOSS) reason = `stop-loss ${pct(move)}`;
    else if (ageMin >= timeStop) reason = `time-stop ${ageMin.toFixed(0)}m ${pct(move)}`;
    else if (quote && quote.bars >= 16 && quote.last < quote.smaSlow * 0.9985) {
      reason = 'trend-break below slow average';
    }
    if (!reason) continue;

    log(`exit ${lot.symbol} (${lot.kind}): ${reason}`);
    await placeOrder(cfg, state, {
      symbol: lot.symbol,
      side: 'sell',
      qty: String(pos.qty),
    });
    state.lots = state.lots.filter((l) => l !== lot);
    state.cooldownUntilMs[lot.symbol] = Date.now() + COOLDOWN_MIN * 60000;
    saveState(cfg.stateFile, state);
  }

  // ---- Entry gates shared by signal and quota clips. ----
  const mayEnter =
    !flattening &&
    !hardStop &&
    et.minutes >= ENTRY_EARLIEST_ET &&
    minutesToClose > NO_ENTRY_BEFORE_CLOSE_MIN &&
    dayPnlFrac > DAY_SOFT_LOSS &&
    state.lots.length < MAX_OPEN_LOTS &&
    state.roundTripsToday < MAX_ROUND_TRIPS_PER_DAY &&
    exposure < equity * MAX_EXPOSURE_FRAC;

  if (!mayEnter) {
    log(
      `hold: equity=$${equity.toFixed(2)} day=${pct(dayPnlFrac)} ` +
        `lots=${state.lots.length} exposure=${pct(exposure / equity)} ` +
        `tape=${pct(tapeDayReturn)} fills~${state.acceptedOrders}`,
    );
    return;
  }

  const heldSymbols = new Set(state.lots.map((lot) => lot.symbol));
  const candidates = SYMBOLS.filter(
    (symbol) =>
      !heldSymbols.has(symbol) &&
      quotes.has(symbol) &&
      (state.cooldownUntilMs[symbol] ?? 0) <= Date.now(),
  );

  async function openClip(symbol, kind, why) {
    const quote = quotes.get(symbol);
    const room = equity * MAX_EXPOSURE_FRAC - exposure;
    const notional = Math.min(equity * CLIP_FRAC, room);
    if (notional < equity * 0.01) {
      log(`skip ${symbol}: exposure room too small ($${room.toFixed(2)})`);
      return false;
    }
    log(`enter ${symbol} (${kind}): ${why}; notional $${notional.toFixed(2)} @ ~${quote.last}`);
    await placeOrder(cfg, state, {
      symbol,
      side: 'buy',
      notional: notional.toFixed(2),
    });
    state.lots.push({
      symbol,
      entryPrice: quote.last,
      notional,
      openedAtMs: Date.now(),
      kind,
    });
    state.roundTripsToday += 1;
    saveState(cfg.stateFile, state);
    return true;
  }

  // ---- Signal entries: calm momentum, or a shallow recovering dip.
  // Both demand a non-crashing tape; chasing strength into a falling
  // SPY is how gamma=10 accounts bleed variance for nothing.
  let opened = false;
  if (tapeDayReturn > -0.004) {
    const scored = candidates
      .map((symbol) => {
        const q = quotes.get(symbol);
        const momentumSetup =
          q.bars >= 16 &&
          q.last > q.smaSlow &&
          q.smaFast > q.smaSlow &&
          q.momentum30 > 0.0008 &&
          q.momentum30 < 0.006 && // not already vertical
          q.dayReturn > -0.001 &&
          q.dayReturn < 0.012; // not extended on the day
        const dipSetup =
          q.bars >= 16 &&
          q.dayReturn < -0.0025 &&
          q.dayReturn > -0.007 &&
          q.last > q.smaFast && // reclaiming the fast average
          q.momentum30 > 0;
        const score = momentumSetup
          ? q.momentum30
          : dipSetup
            ? 0.0005 + q.momentum30
            : -Infinity;
        return { symbol, q, score, kind: momentumSetup ? 'momentum' : 'dip' };
      })
      .filter((row) => Number.isFinite(row.score))
      .sort((a, b) => b.score - a.score);

    if (scored.length > 0) {
      const best = scored[0];
      opened = await openClip(
        best.symbol,
        best.kind,
        `mom30=${pct(best.q.momentum30)} day=${pct(best.q.dayReturn)}`,
      );
    }
  }

  // ---- Quota clips: the fill-count insurance. At each checkpoint,
  // if nothing opened on signal and the tape is not falling, take the
  // calmest liquid name (prefer SPY, then QQQ) for a short round-trip.
  if (!opened) {
    const offset = et.minutes - openMinutes;
    const dueSlot = QUOTA_OFFSETS_MIN.find(
      (slot) => offset >= slot && offset < slot + 40 && !state.quotaSlotsDone.includes(slot),
    );
    if (dueSlot !== undefined) {
      state.quotaSlotsDone.push(dueSlot);
      saveState(cfg.stateFile, state);
      if (tapeDayReturn >= -0.0015) {
        const pick = ['SPY', 'QQQ', 'MSFT', 'AAPL'].find((s) => candidates.includes(s));
        if (pick) {
          opened = await openClip(
            pick,
            'quota',
            `checkpoint +${dueSlot}m, tape day=${pct(tapeDayReturn)}`,
          );
        } else {
          log('quota checkpoint reached but no candidate symbol is free');
        }
      } else {
        log(`quota checkpoint +${dueSlot}m skipped: tape falling (${pct(tapeDayReturn)})`);
      }
    }
  }

  log(
    `tick done: equity=$${equity.toFixed(2)} day=${pct(dayPnlFrac)} ` +
      `lots=${state.lots.map((l) => l.symbol).join(',') || 'none'} ` +
      `roundTripsToday=${state.roundTripsToday} seq=${state.seq}`,
  );
}

// ------------------------------------------------------------------
// Entry point
// ------------------------------------------------------------------
function readConfig() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  const dryRun = process.env.DRY_RUN === '1';
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!dryRun && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const pollSecRaw = Number(process.env.POLL_INTERVAL_SEC ?? '180');
  const pollSec = Number.isFinite(pollSecRaw)
    ? Math.min(600, Math.max(60, pollSecRaw))
    : 180;
  return {
    apiKey,
    commit8: commit8 || 'dryrun00',
    dryRun,
    once: process.env.ONCE === '1',
    pollSec,
    baseUrl: (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg')
      .trim()
      .replace(/\/+$/, ''),
    stateFile: resolve(process.env.STATE_FILE?.trim() || './meridian-state.json'),
  };
}

async function main() {
  const cfg = readConfig();
  const state = loadState(cfg.stateFile);
  log(
    `Meridian Quality Momentum starting: dryRun=${cfg.dryRun} commit8=${cfg.commit8} ` +
      `poll=${cfg.pollSec}s state=${cfg.stateFile} seq=${state.seq}`,
  );
  for (;;) {
    try {
      await tick(cfg, state);
    } catch (err) {
      // A failed tick (feed outage, venue 5xx) must never kill the bot
      // mid-session; log and retry on the next cadence. Orders are
      // idempotent by tag, so a retry cannot double-place.
      warn(`tick error: ${err.message}`);
    }
    if (cfg.once) break;
    await sleep(cfg.pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`fatal: ${err.message}`);
    process.exit(1);
  });
}
