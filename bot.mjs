#!/usr/bin/env node
// Runner: node bot.mjs <open|close> [--dry-run] [--session YYYY-MM-DD]
// API key comes from PREDICTED_API_KEY env or ../agent-credentials.json
// (local only, never committed). Logs every order + receipt to ../logs/.
//
// Safety properties:
// - Single-runner lock (../bot.lock): overlapping cron/restart runs
//   exit HOLD (5) instead of trading concurrently; a stale lock is
//   broken only when its pid is provably dead.
// - Deterministic client_order_ids per session/phase/leg; journal-
//   before-send + restart reconciliation against GET /v1/orders.
// - No cancel/reduce-only at the venue: a fresh close/emergency sell
//   is NEVER sent while an earlier order for that symbol is pending,
//   partial, unknown, or journaled-but-unreconciled. We wait for a
//   terminal status with a timeout, then HOLD for manual review
//   (exit 6) instead of firing a new order that could open a short.
// - Flat = every position signed qty exactly zero AND no perp order
//   still able to fill. A short (negative qty) is not flat and is
//   never sold further; it is a manual-review HOLD. The official
//   resting bind order (mf1: nonce) is tracked separately.
// - Live runs are blocked outside the planned UTC windows (no
//   override env), --session must be today's UTC date, every request
//   has a timeout, and the whole run has a hard cutoff.
// - Open caps count existing position/order exposure (restart-safe).
import {
  readFileSync, appendFileSync, mkdirSync, existsSync, writeFileSync, renameSync,
} from 'node:fs';
import { execSync } from 'node:child_process';
import {
  planOrders, planCloseOrders, planEmergencyClose, windowBlockReason,
  utcParts, legsWithinCap, BASKET, signedQty, assessFlat, closeBlockers,
  activePerpOrders, existingExposureUsd, sessionArgError,
} from './strategy.mjs';
import { acquireLock } from './runner.mjs';

const REQUEST_TIMEOUT_MS = 10_000;
const TERMINAL_WAIT_MS = 120_000; // wait for pending orders to settle
const POLL_MS = 5_000;
const HARD_CUTOFF_MS = 10 * 60_000; // whole run, then HOLD
const startedAt = Date.now();
const pastCutoff = () => Date.now() - startedAt > HARD_CUTOFF_MS;

const phase = process.argv[2];
const dry = process.argv.includes('--dry-run');
const sessionArg = (() => {
  const i = process.argv.indexOf('--session');
  return i >= 0 ? process.argv[i + 1] : null;
})();
if (!['open', 'close'].includes(phase)) {
  console.error('usage: bot.mjs <open|close> [--dry-run] [--session YYYY-MM-DD]');
  process.exit(2);
}

let commit8 = process.env.COMMIT8;
if (!commit8) {
  try {
    commit8 = execSync('git rev-parse --short=8 HEAD', {
      cwd: new URL('.', import.meta.url).pathname,
    }).toString().trim();
  } catch { commit8 = '00000000'; }
}
if (!/^[0-9a-f]{8}$/.test(commit8) || commit8 === '00000000') {
  if (!dry) { console.error('COMMIT8 must be the frozen repo commit (8 hex, non-zero)'); process.exit(2); }
  commit8 = 'abcd1234'; // dry-run placeholder only, never sent
}

const sessionDate = sessionArg || utcParts().date;
const planned = planOrders(phase, commit8, sessionDate);
console.log(JSON.stringify({ phase, sessionDate, commit8, dry, planned }, null, 2));
if (dry) process.exit(0);

const sErr = sessionArgError(sessionArg);
if (sErr) { console.error(`blocked: ${sErr}`); process.exit(3); }
const block = windowBlockReason(phase);
if (block) { console.error(`blocked: ${block}`); process.exit(3); }

mkdirSync(new URL('../logs', import.meta.url).pathname, { recursive: true });
const lockPath = new URL('../bot.lock', import.meta.url).pathname;
const lock = acquireLock(lockPath);
if (!lock.ok) {
  console.error(`HOLD: another runner holds the lock (pid ${lock.holder?.pid ?? '?'}, since ${lock.holder?.started_at ?? '?'}); exiting without trading`);
  process.exit(5);
}
process.on('exit', () => lock.release());

let key = process.env.PREDICTED_API_KEY;
if (!key) key = JSON.parse(readFileSync(new URL('../agent-credentials.json', import.meta.url), 'utf8')).api_key;
const H = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
const base = 'https://api.predicted.gg';
const logPath = new URL('../logs/orders.jsonl', import.meta.url).pathname;
const statePath = new URL('../state.json', import.meta.url).pathname;

function log(obj) {
  appendFileSync(logPath, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');
}
function loadState() {
  if (!existsSync(statePath)) return { journal: {} };
  try { return JSON.parse(readFileSync(statePath, 'utf8')); }
  catch { return { journal: {}, corrupt_backup: true }; }
}
function saveState(state) {
  const tmp = statePath + '.tmp';
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, statePath); // atomic replace
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function hold(reason, detail) {
  log({ event: 'hold_manual_review', phase, sessionDate, reason, detail });
  console.error(`HOLD manual review: ${reason}`, detail ?? '');
  process.exit(6);
}

async function api(path, opts = {}) {
  const r = await fetch(base + path, {
    headers: H, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...opts,
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  return { status: r.status, body, retryAfter: r.headers.get('retry-after') };
}
async function listOrders() {
  const { status, body } = await api('/v1/orders');
  if (status !== 200) throw new Error(`list orders ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body.items || [];
}
async function listPositions() {
  const { status, body } = await api('/v1/positions');
  if (status !== 200) throw new Error(`list positions ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  return body.items || [];
}

// Wait until no perp order can still fill (bind order excluded), or
// timeout/cutoff. Returns the last orders list; caller decides HOLD.
async function waitTerminal() {
  const deadline = Date.now() + TERMINAL_WAIT_MS;
  let orders = await listOrders();
  while (activePerpOrders(orders).length > 0) {
    if (Date.now() > deadline || pastCutoff()) break;
    await sleep(POLL_MS);
    orders = await listOrders();
  }
  return orders;
}

async function sendOrder(order, journalPhase) {
  state.journal[order.client_order_id] = {
    phase: journalPhase, sessionDate, order, status: 'sent_unknown',
    sent_at: new Date().toISOString(),
  };
  saveState(state); // journal BEFORE send: crash here is recoverable
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (pastCutoff()) hold('hard cutoff during send', order.client_order_id);
    try {
      const { status, body, retryAfter } = await api('/v1/orders', {
        method: 'POST', body: JSON.stringify(order),
      });
      log({ event: 'order', phase: journalPhase, sessionDate, http: status, attempt, order, response: body });
      console.log(order.client_order_id, order.symbol, order.side, status,
        body?.order?.status || body?.code || '');
      if (status === 429 || status === 503) {
        await sleep(Math.min(30, Number(retryAfter) || attempt * 2) * 1000);
        continue; // same client_order_id: retry is idempotent
      }
      state.journal[order.client_order_id].status =
        body?.order?.status || body?.code || `http_${status}`;
      state.journal[order.client_order_id].filled_qty = body?.order?.filled_qty ?? null;
      saveState(state);
      return true;
    } catch (err) {
      // Timeout/network: outcome unknown. Same-id retry is idempotent
      // at the venue; if it never confirms, journal stays sent_unknown
      // and blocks any fresh opposite order until reconciled.
      log({ event: 'order_error', phase: journalPhase, sessionDate, attempt, order, error: String(err) });
      console.error(order.client_order_id, 'request failed/timeout, retrying same id', String(err));
      await sleep(attempt * 2000);
    }
  }
  console.error(order.client_order_id, 'still unknown after retries; journal kept, no fresh order will be sent for this symbol');
  return false;
}

// Preflight + reconciliation of anything a previous run left unknown.
const state = loadState();
state.journal ||= {};
let existing = await listOrders();
const byClientId = new Map(existing.map((o) => [o.client_order_id, o]));
for (const [id, entry] of Object.entries(state.journal)) {
  if (entry.status === 'sent_unknown' && byClientId.has(id)) {
    entry.status = byClientId.get(id).status || 'known';
    entry.reconciled_at = new Date().toISOString();
    log({ event: 'reconciled', client_order_id: id, venue_status: entry.status });
  }
}
saveState(state);

let positions = await listPositions();
const nonzero = positions.filter((p) => signedQty(p) !== 0);
let orders;
if (phase === 'open') {
  const already = planned.filter((o) => byClientId.has(o.client_order_id));
  if (already.length === planned.length) {
    console.log('open already sent for this session; nothing to do');
    process.exit(0);
  }
  if (nonzero.length > 0 && already.length === 0) {
    hold('nonzero position before open (long or short)', nonzero);
  }
  const blockers = BASKET.flatMap((b) => closeBlockers(b.symbol, existing, state.journal))
    .filter((o) => !planned.some((p) => p.client_order_id === o.client_order_id));
  if (blockers.length > 0) hold('active/unknown perp order before open', blockers);
  orders = planned.filter((o) => !byClientId.has(o.client_order_id));
  if (orders.length > 0) {
    const mids = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'allMids' }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).then((r) => r.json()).catch(() => null);
    const prices = {};
    for (const leg of BASKET) {
      const coin = leg.symbol.match(/^(.+)-PERP\.HYPERLIQUID$/)?.[1];
      if (mids && coin) prices[leg.symbol] = Number(mids[coin]);
    }
    // Restart-safe cap: existing positions/orders already count.
    const exposure = existingExposureUsd(positions, existing, prices);
    const allowed = new Set(legsWithinCap(prices, exposure));
    for (const o of orders.filter((x) => !allowed.has(x.symbol))) {
      log({ event: 'leg_skipped_over_cap', phase, sessionDate, order: o, mid: prices[o.symbol] ?? null, exposure });
      console.error(`skipped ${o.symbol}: over cap (incl. existing exposure $${exposure.total.toFixed(0)}) or unpriced`);
    }
    orders = orders.filter((o) => allowed.has(o.symbol));
  }
} else {
  // Close: first wait for any earlier order (open buys, prior close
  // sells) to reach terminal. Never stack a fresh sell on a pending one.
  existing = await waitTerminal();
  const stillActive = activePerpOrders(existing);
  if (stillActive.length > 0) hold('perp order still pending/partial/unknown after wait; no fresh sell sent', stillActive);
  positions = await listPositions();
  const shorts = positions.filter((p) => signedQty(p) < 0);
  if (shorts.length > 0) hold('short position detected; not flat, no further sell', shorts);
  const freshById = new Map(existing.map((o) => [o.client_order_id, o]));
  orders = planCloseOrders(commit8, sessionDate, positions)
    .filter((o) => !freshById.has(o.client_order_id));
  for (const o of orders) {
    const b = closeBlockers(o.symbol, existing, state.journal);
    if (b.length > 0) hold(`close blocked for ${o.symbol} by pending/unknown order`, b);
  }
  if (orders.length === 0) console.log('nothing to close (flat or close already terminal)');
}

for (const order of orders) await sendOrder(order, phase);

// Post-run reconciliation with timeouts + hard cutoff.
existing = await waitTerminal();
positions = await listPositions();
const assessment = assessFlat(positions, existing);
log({
  event: 'reconcile', phase, sessionDate, flat: assessment.flat,
  nonzero: assessment.nonzero,
  active: assessment.active.map((o) => o.client_order_id),
  bind_orders: assessment.bind.map((o) => o.client_order_id),
});
console.log('reconcile flat:', assessment.flat,
  '| nonzero:', assessment.nonzero.map((p) => `${p.symbol}x${p.signed}`).join(' ') || 'none',
  '| active:', assessment.active.map((o) => o.client_order_id).join(' ') || 'none');

if (phase === 'close') {
  // Emergency flatten, max 2 rounds, each round ONLY when every prior
  // order is terminal and no journal send is unreconciled. Otherwise
  // HOLD for manual review; never fire a fresh sell into uncertainty.
  for (let round = 1; round <= 2; round++) {
    existing = await waitTerminal();
    if (activePerpOrders(existing).length > 0) {
      hold('emergency blocked: order still pending/partial/unknown', activePerpOrders(existing));
    }
    positions = await listPositions();
    const shorts = positions.filter((p) => signedQty(p) < 0);
    if (shorts.length > 0) hold('short position detected; not flat, no further sell', shorts);
    const longs = positions.filter((p) => signedQty(p) > 0);
    if (longs.length === 0) { console.log('flat verified'); break; }
    const emergency = planEmergencyClose(commit8, sessionDate, positions, round);
    for (const o of emergency) {
      const b = closeBlockers(o.symbol, existing, state.journal);
      if (b.length > 0) hold(`emergency blocked for ${o.symbol} by pending/unknown order`, b);
    }
    console.error(`emergency flatten round ${round}:`, emergency.map((o) => `${o.symbol}x${o.qty}`).join(' '));
    for (const order of emergency) await sendOrder(order, 'emergency_close');
    if (pastCutoff()) hold('hard cutoff after emergency round', round);
  }
  existing = await waitTerminal();
  positions = await listPositions();
  const final = assessFlat(positions, existing);
  if (!final.flat) {
    hold('not flat after close/emergency (nonzero position or fillable order remains)', final);
  }
  console.log('flat verified after close (bind order tracked separately:', 
    final.bind.map((o) => o.client_order_id).join(' ') || 'none', ')');
}
