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
//   still able to fill AND no journaled perp order without
//   authoritative venue terminal confirmation. A POST timeout, an
//   accepted/pending response, or an HTTP error that the venue list
//   does not yet show as terminal blocks flat, a fresh close, and
//   the next session's open (HOLD exit 6); an ambiguous outcome is
//   never rewritten as known-safe. A short (negative qty) is not
//   flat and is never sold further. The official resting bind order
//   (mf1: nonce) is tracked separately. A corrupt journal or a list
//   response without a valid, complete items array is a HOLD, never
//   treated as empty/reset.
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
  journalBlockers, reconcileJournal, classifyPostResponse,
  parseListResponse, parseJournalState, terminalStatusOf,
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
  // Fail-closed: a corrupt/malformed journal may hide unreconciled
  // sends, so HOLD for manual review; never reset it to empty.
  try { return parseJournalState(readFileSync(statePath, 'utf8')); }
  catch (err) { hold('journal state corrupt/malformed; not reset', String(err)); }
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
// Venue lists are fail-closed: a non-200, a network/timeout error, a
// body without a valid items array, malformed items, or incomplete
// pagination is a HOLD, never an empty list. An order the list does
// not show may still exist and fill later.
async function listVenue(path, what, requiredFields) {
  let res;
  try { res = await api(path); }
  catch (err) { hold(`${what} request failed; state unknown`, String(err)); }
  let items;
  try { items = parseListResponse(res.status, res.body, what); }
  catch (err) {
    hold(`${what} response invalid/incomplete; not treated as empty`,
      `${String(err)} body=${JSON.stringify(res.body).slice(0, 300)}`);
  }
  for (const item of items) {
    for (const f of requiredFields) {
      if (typeof item[f] !== 'string' || item[f] === '') {
        hold(`${what} item missing ${f}; state unknown`, item);
      }
    }
  }
  return items;
}
const listOrders = () => listVenue('/v1/orders', 'list orders', ['client_order_id', 'symbol']);
const listPositions = () => listVenue('/v1/positions', 'list positions', ['symbol']);

// Wait until no perp order can still fill (bind order excluded) AND
// every journaled perp order has authoritative venue terminal
// confirmation, or timeout/cutoff. Polling the venue list is also
// how a delayed-appearing order gets reconciled per ID. Returns the
// last orders list; caller HOLDs if blockers remain.
async function waitTerminal() {
  const deadline = Date.now() + TERMINAL_WAIT_MS;
  let orders = await listOrders();
  reconcileJournal(state.journal, orders); saveState(state);
  while (activePerpOrders(orders).length > 0
    || journalBlockers(state.journal, orders).length > 0) {
    if (Date.now() > deadline || pastCutoff()) break;
    await sleep(POLL_MS);
    orders = await listOrders();
    reconcileJournal(state.journal, orders); saveState(state);
  }
  return orders;
}

async function sendOrder(order, journalPhase) {
  if (state.journal[order.client_order_id]?.venue_terminal) {
    // Already authoritatively terminal: never resend, never overwrite
    // the recorded confirmation.
    log({ event: 'send_skipped_venue_terminal', phase: journalPhase, sessionDate, client_order_id: order.client_order_id });
    return true;
  }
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
      const cls = classifyPostResponse(status, body, order.client_order_id);
      if (cls.kind === 'retry') {
        await sleep(Math.min(30, Number(retryAfter) || attempt * 2) * 1000);
        continue; // same client_order_id: retry is idempotent
      }
      const entry = state.journal[order.client_order_id];
      entry.last_http = status;
      entry.last_code = cls.code ?? null;
      if (cls.kind === 'terminal_confirmed') {
        entry.status = cls.venue_status;
        entry.filled_qty = cls.filled_qty;
        entry.venue_terminal = {
          status: terminalStatusOf(body.order),
          filled_qty: cls.filled_qty,
          confirmed_at: new Date().toISOString(),
        };
        saveState(state);
        return true;
      }
      if (cls.kind === 'nonterminal_known') {
        // Accepted/pending: known to exist, still blocking until the
        // venue list shows it terminal. Not a success confirmation.
        entry.status = cls.venue_status;
        entry.filled_qty = cls.filled_qty;
        saveState(state);
        return true;
      }
      // Ambiguous (5xx, bare error code, malformed body): the order
      // may exist and fill later. Journal stays sent_unknown, never
      // rewritten as http_<status>/known-safe. Same-id retry only
      // where a retry could change the answer.
      entry.status = 'sent_unknown';
      saveState(state);
      if (cls.retryable && attempt < 3) { await sleep(attempt * 2000); continue; }
      console.error(order.client_order_id, `ambiguous POST outcome (http ${status}); journal stays sent_unknown and blocks flat/close/next open`);
      return false;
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

// Preflight + per-ID reconciliation of anything a previous run left
// unconfirmed. Entries the venue list does not show terminal stay
// blocking exactly as journaled.
const state = loadState();
let existing = await listOrders();
const preflightBlockers = reconcileJournal(state.journal, existing);
saveState(state);
if (preflightBlockers.length > 0) {
  log({ event: 'journal_blockers_preflight', phase, sessionDate, blockers: preflightBlockers });
}
const byClientId = new Map(existing.map((o) => [o.client_order_id, o]));

let positions = await listPositions();
const nonzero = positions.filter((p) => signedQty(p) !== 0);
let orders;
if (phase === 'open') {
  const plannedIds = planned.map((o) => o.client_order_id);
  // Any journaled perp order from an earlier session/phase without
  // venue terminal confirmation blocks this open. This session's own
  // planned ids are excluded here only so a same-id retry can
  // reconcile them; the post-run check still HOLDs if they end the
  // run unconfirmed.
  const oldJournal = journalBlockers(state.journal, existing, { excludeIds: plannedIds });
  if (oldJournal.length > 0) {
    hold('journaled perp order without venue terminal confirmation before open', oldJournal);
  }
  const oldActive = activePerpOrders(existing)
    .filter((o) => !plannedIds.includes(o.client_order_id));
  if (oldActive.length > 0) hold('active perp order before open', oldActive);
  const already = planned.filter((o) => byClientId.has(o.client_order_id));
  if (already.length === planned.length) {
    existing = await waitTerminal();
    const pending = journalBlockers(state.journal, existing);
    if (pending.length > 0) hold('open already sent but not venue-confirmed terminal', pending);
    console.log('open already sent and venue-confirmed terminal for this session; nothing to do');
    process.exit(0);
  }
  if (nonzero.length > 0 && already.length === 0) {
    hold('nonzero position before open (long or short)', nonzero);
  }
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
  const stillJournal = journalBlockers(state.journal, existing);
  if (stillJournal.length > 0) {
    hold('journaled perp order without venue terminal confirmation; no fresh sell sent', stillJournal);
  }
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

// Post-run reconciliation with timeouts + hard cutoff. The journal
// is part of flat verification: a sent_unknown/accepted order the
// venue list does not show terminal means state is unknown, even
// with zero positions and an empty-looking venue list.
existing = await waitTerminal();
positions = await listPositions();
const assessment = assessFlat(positions, existing, state.journal);
log({
  event: 'reconcile', phase, sessionDate, flat: assessment.flat,
  nonzero: assessment.nonzero,
  active: assessment.active.map((o) => o.client_order_id),
  journal_pending: assessment.journalPending,
  bind_orders: assessment.bind.map((o) => o.client_order_id),
});
console.log('reconcile flat:', assessment.flat,
  '| nonzero:', assessment.nonzero.map((p) => `${p.symbol}x${p.signed}`).join(' ') || 'none',
  '| active:', assessment.active.map((o) => o.client_order_id).join(' ') || 'none',
  '| journal pending:', assessment.journalPending.map((o) => o.client_order_id).join(' ') || 'none');
if (phase === 'open' && assessment.journalPending.length > 0) {
  hold('open order(s) without venue terminal confirmation after wait; state unknown, no success exit',
    assessment.journalPending);
}

if (phase === 'close') {
  // Emergency flatten, max 2 rounds, each round ONLY when every prior
  // order is terminal and no journal send is unreconciled. Otherwise
  // HOLD for manual review; never fire a fresh sell into uncertainty.
  for (let round = 1; round <= 2; round++) {
    existing = await waitTerminal();
    if (activePerpOrders(existing).length > 0) {
      hold('emergency blocked: order still pending/partial/unknown', activePerpOrders(existing));
    }
    const emergencyJournal = journalBlockers(state.journal, existing);
    if (emergencyJournal.length > 0) {
      hold('emergency blocked: journaled order without venue terminal confirmation', emergencyJournal);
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
  const final = assessFlat(positions, existing, state.journal);
  if (!final.flat) {
    hold('not flat after close/emergency (nonzero position, fillable order, or unconfirmed journal order remains)', final);
  }
  console.log('flat verified after close (bind order tracked separately:', 
    final.bind.map((o) => o.client_order_id).join(' ') || 'none', ')');
}
