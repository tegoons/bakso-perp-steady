// Unit tests: node test.mjs (no network, no orders).
import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASKET, SESSIONS, planOrders, planCloseOrders, tag,
  legsWithinCap, planEmergencyClose, windowBlockReason, MAX_LEG_NOTIONAL_USD,
  signedQty, assessFlat, closeBlockers, activePerpOrders,
  existingExposureUsd, sessionArgError, journalBlockers,
  reconcileJournal, classifyPostResponse, parseListResponse,
  parseJournalState,
} from './strategy.mjs';
import { acquireLock } from './runner.mjs';

assert.equal(tag('abcd1234', 7), 'mf1.abcd1234.7');
assert.throws(() => tag('XYZ', 1));
assert.throws(() => tag('abcd1234', 0));

// Six sessions, 3 open + 3 close planned orders each = 36 planned,
// ids unique and monotonic across the whole race.
const ids = [];
for (const date of SESSIONS) {
  for (const phase of ['open', 'close']) {
    const orders = planOrders(phase, 'abcd1234', date);
    assert.equal(orders.length, 3);
    for (const o of orders) {
      assert.equal(o.asset_class, 'crypto');
      assert.match(o.symbol, /-PERP\.HYPERLIQUID$/); // perp only, no spot
      assert.equal(o.side, phase === 'open' ? 'buy' : 'sell');
      assert.equal(o.type, 'market');
      ids.push(o.client_order_id);
    }
  }
}
assert.equal(ids.length, 36);
assert.equal(new Set(ids).size, 36);
assert.equal(ids[0], 'mf1.abcd1234.1');
assert.equal(ids[35], 'mf1.abcd1234.36');

// Close sells exactly held qty (partial fills), skips flat legs.
const close = planCloseOrders('abcd1234', SESSIONS[0], [
  { symbol: 'BTC-PERP.HYPERLIQUID', qty: '0.02' },
  { symbol: 'ETH-PERP.HYPERLIQUID', qty: '0' },
  { symbol: 'SOL-PERP.HYPERLIQUID', qty: '25' },
]);
assert.equal(close.length, 2);
assert.equal(close[0].qty, '0.02');
assert.equal(close[1].qty, '25');
assert.equal(planCloseOrders('abcd1234', SESSIONS[0], []).length, 0);

// Notional cap: legs priced over the cap or unpriced are skipped.
const mids = {
  'BTC-PERP.HYPERLIQUID': 49247.5, // 0.03 -> ~1477 ok
  'ETH-PERP.HYPERLIQUID': 1577.85, // 1 -> ~1578 ok
  'SOL-PERP.HYPERLIQUID': 59.7595, // 25 -> ~1494 ok
};
assert.equal(legsWithinCap(mids).length, 3);
assert.equal(legsWithinCap({ ...mids, 'BTC-PERP.HYPERLIQUID': 200000 }).length, 2);
assert.equal(legsWithinCap({}).length, 0);
for (const leg of BASKET) {
  assert.ok(mids[leg.symbol] * Number(leg.qty) <= MAX_LEG_NOTIONAL_USD);
}

// Window guard: open 02:00-10:00 UTC, close 14:00-23:00 UTC, race days only.
assert.equal(windowBlockReason('open', new Date('2026-12-28T02:00:00Z')), null);
assert.ok(windowBlockReason('open', new Date('2026-12-28T01:00:00Z')));
assert.ok(windowBlockReason('open', new Date('2026-12-27T02:00:00Z')));
assert.equal(windowBlockReason('close', new Date('2027-01-02T14:00:00Z')), null);
assert.ok(windowBlockReason('close', new Date('2027-01-02T23:30:00Z')));

// Total cap: all legs under per-leg cap but sum over $6,000 drops the last.
const rich = { 'BTC-PERP.HYPERLIQUID': 80000, 'ETH-PERP.HYPERLIQUID': 2400, 'SOL-PERP.HYPERLIQUID': 96 };
assert.equal(legsWithinCap(rich).length, 2); // 2400+2400 ok, +2400 over total

// Emergency close: fresh tagged ids, exact held qty, perp only.
const em = planEmergencyClose('abcd1234', SESSIONS[0], [
  { symbol: 'SOL-PERP.HYPERLIQUID', qty: '12.5' },
], 1);
assert.equal(em.length, 1);
assert.equal(em[0].qty, '12.5');
assert.equal(em[0].side, 'sell');
assert.match(em[0].client_order_id, /^mf1\.abcd1234\.\d+$/);
assert.ok(Number(em[0].client_order_id.split('.')[2]) > 36);

// --- Mock venue scenarios for the emergency-close audit fixes ---
const BTC = 'BTC-PERP.HYPERLIQUID';
const bindOrder = {
  client_order_id: 'mf1:noncebind', symbol: 'BTC-USD', side: 'buy',
  qty: '0.0001', filled_qty: '0', status: 'accepted',
};

// Short detection: negative qty (or side=short) is never flat, and
// close/emergency never sell a short leg further.
assert.equal(signedQty({ symbol: BTC, qty: '-0.01' }), -0.01);
assert.equal(signedQty({ symbol: BTC, qty: '0.01', side: 'short' }), -0.01);
assert.equal(assessFlat([{ symbol: BTC, qty: '-0.01' }], [bindOrder]).flat, false);
assert.equal(planCloseOrders('abcd1234', SESSIONS[0], [{ symbol: BTC, qty: '-0.01' }]).length, 0);
assert.equal(planEmergencyClose('abcd1234', SESSIONS[0], [{ symbol: BTC, qty: '-0.01' }], 1).length, 0);

// Flat requires zero positions AND no fillable perp order; the resting
// bind order alone does not block flat.
assert.equal(assessFlat([], [bindOrder]).flat, true);
assert.equal(assessFlat([{ symbol: BTC, qty: '0' }], [bindOrder]).flat, true);

// Delayed fill: a pending sell blocks any fresh emergency sell.
const pendingSell = {
  client_order_id: 'mf1.abcd1234.4', symbol: BTC, side: 'sell',
  qty: '0.03', filled_qty: '0', status: 'pending',
};
assert.equal(assessFlat([{ symbol: BTC, qty: '0.03' }], [bindOrder, pendingSell]).flat, false);
assert.equal(closeBlockers(BTC, [pendingSell]).length, 1);

// Partial pending, then full fill: blocker clears only at terminal.
const partialSell = { ...pendingSell, filled_qty: '0.01', status: 'partially_filled' };
assert.equal(closeBlockers(BTC, [partialSell]).length, 1);
const filledSell = { ...pendingSell, filled_qty: '0.03', status: 'filled' };
assert.equal(closeBlockers(BTC, [filledSell]).length, 0);
assert.equal(activePerpOrders([filledSell, bindOrder]).length, 0);
assert.equal(assessFlat([], [bindOrder, filledSell]).flat, true);
// Unknown status is conservatively still fillable.
assert.equal(closeBlockers(BTC, [{ ...pendingSell, status: 'weird_new_status' }]).length, 1);

// API timeout: journaled sent_unknown with no venue record blocks a
// fresh sell for that symbol until reconciled.
const journal = {
  'mf1.abcd1234.4': { status: 'sent_unknown', order: { symbol: BTC, side: 'sell' } },
};
assert.equal(closeBlockers(BTC, [bindOrder], journal).length, 1);
assert.equal(closeBlockers(BTC, [pendingSell], journal).length, 1); // venue knows it

// Cap on restart: existing position/order exposure counts toward the
// total and per-leg caps, so a fresh basket cannot stack on an old one.
const exposure = existingExposureUsd(
  [{ symbol: BTC, qty: '0.03' }],
  [{ client_order_id: 'mf1.abcd1234.2', symbol: 'ETH-PERP.HYPERLIQUID', side: 'buy', qty: '1', filled_qty: '0', status: 'pending' }],
  mids,
);
assert.ok(exposure.total > 3000);
assert.equal(legsWithinCap(mids, exposure).length, 1); // only SOL fits under caps
assert.equal(legsWithinCap(mids, { total: 6000, bySymbol: {} }).length, 0);

// Session arg must be today's UTC date for live runs.
assert.equal(sessionArgError('2026-12-28', new Date('2026-12-28T02:00:00Z')), null);
assert.ok(sessionArgError('2026-12-27', new Date('2026-12-28T02:00:00Z')));

// Single-runner lock: overlap refused, release frees, dead-pid stale
// lock broken, live holder never broken.
const dir = mkdtempSync(join(tmpdir(), 'perp-lock-'));
const lockPath = join(dir, 'bot.lock');
const first = acquireLock(lockPath);
assert.equal(first.ok, true);
const overlap = acquireLock(lockPath, { pid: 999999 }); // other runner
assert.equal(overlap.ok, false);
first.release();
assert.equal(acquireLock(lockPath).ok, true);
writeFileSync(lockPath, JSON.stringify({ pid: 999999, started_at: new Date().toISOString() }));
assert.equal(acquireLock(lockPath).ok, true); // dead pid: stale broken

// --- Fail-closed journal flat verification (final3 audit) ---
// Mock flow helper mirroring bot.mjs: journal-before-send, classify
// the POST outcome, reconcile against the venue list, then decide
// flat/HOLD exactly as assessFlat + journalBlockers do.
function mockSend(journal, order, postOutcome) {
  journal[order.client_order_id] = { status: 'sent_unknown', order };
  if (postOutcome === 'timeout') return journal; // no response at all
  const cls = classifyPostResponse(postOutcome.status, postOutcome.body, order.client_order_id);
  const entry = journal[order.client_order_id];
  if (cls.kind === 'terminal_confirmed') {
    entry.status = cls.venue_status;
    entry.venue_terminal = { status: cls.venue_status, filled_qty: cls.filled_qty };
  } else if (cls.kind === 'nonterminal_known') {
    entry.status = cls.venue_status;
  } else if (cls.kind === 'ambiguous_unknown') {
    entry.status = 'sent_unknown'; entry.last_http = cls.status; entry.last_code = cls.code;
  }
  return journal;
}
const sellOrder = {
  client_order_id: 'mf1.abcd1234.4', symbol: BTC, side: 'sell', qty: '0.03',
};

// POST timeout, venue list empty, positions zero: NOT flat, HOLD.
// (The exact final3 blocker: sent_unknown could fill later.)
let j = mockSend({}, sellOrder, 'timeout');
assert.equal(assessFlat([], [bindOrder], j).flat, false);
assert.equal(journalBlockers(j, [bindOrder]).length, 1);
assert.equal(closeBlockers(BTC, [bindOrder], j).length, 1);

// POST accepted (non-terminal) but absent from venue list: still
// blocking flat/close/next open, whatever the journal status says.
j = mockSend({}, sellOrder, {
  status: 201, body: { order: { client_order_id: sellOrder.client_order_id, status: 'accepted', filled_qty: '0' } },
});
assert.equal(j[sellOrder.client_order_id].status, 'accepted');
assert.equal(assessFlat([], [bindOrder], j).flat, false);
assert.equal(journalBlockers(j, []).length, 1);
assert.equal(closeBlockers(BTC, [], j).length, 1);
// Accepted and present-but-pending in venue list: still blocking.
assert.equal(journalBlockers(j, [pendingSell]).length, 1);
assert.equal(assessFlat([], [bindOrder, pendingSell], j).flat, false);

// HTTP 5xx / bare error code: ambiguous, journal stays sent_unknown
// (never http_500/known-safe), blocks until venue confirms terminal.
for (const outcome of [
  { status: 500, body: { code: 'internal' } },
  { status: 502, body: { raw: 'bad gateway' } },
  { status: 400, body: { code: 'validation' } },
  { status: 200, body: { code: 'weird' } },
]) {
  j = mockSend({}, sellOrder, outcome);
  assert.equal(j[sellOrder.client_order_id].status, 'sent_unknown');
  assert.equal(assessFlat([], [bindOrder], j).flat, false);
  assert.equal(journalBlockers(j, [bindOrder]).length, 1);
}
assert.equal(classifyPostResponse(503, {}, sellOrder.client_order_id).kind, 'retry');
assert.equal(classifyPostResponse(429, {}, sellOrder.client_order_id).kind, 'retry');

// Delayed appearance: order shows up later pending (still blocking),
// then terminal filled in the venue list (clears, flat verified).
j = mockSend({}, sellOrder, 'timeout');
assert.equal(reconcileJournal(j, [bindOrder]).length, 1);
assert.equal(reconcileJournal(j, [bindOrder, pendingSell]).length, 1);
assert.equal(j[sellOrder.client_order_id].status, 'pending');
assert.equal(reconcileJournal(j, [bindOrder, filledSell]).length, 0);
assert.equal(assessFlat([], [bindOrder, filledSell], j).flat, true);
// Recorded venue_terminal snapshot survives a later list that omits
// the old order; without that snapshot the same omission blocks.
assert.equal(assessFlat([], [bindOrder], j).flat, true);
const jNoSnap = { [sellOrder.client_order_id]: { status: 'filled', order: sellOrder } };
assert.equal(assessFlat([], [bindOrder], jNoSnap).flat, false);

// Terminal POST response is authoritative confirmation on its own.
j = mockSend({}, sellOrder, {
  status: 201, body: { order: { client_order_id: sellOrder.client_order_id, status: 'filled', filled_qty: '0.03' } },
});
assert.equal(assessFlat([], [bindOrder], j).flat, true);

// Next-session open exclusion: old journal blocker blocks, planned
// same-session ids can be excluded for same-id retry reconciliation.
j = mockSend({}, sellOrder, 'timeout');
assert.equal(journalBlockers(j, [], { excludeIds: ['mf1.abcd1234.7'] }).length, 1);
assert.equal(journalBlockers(j, [], { excludeIds: [sellOrder.client_order_id] }).length, 0);

// Venue list validation: no items array / invalid items / incomplete
// pagination / non-200 all throw (HOLD), never read as empty.
assert.deepEqual(parseListResponse(200, { items: [] }, 'orders'), []);
assert.throws(() => parseListResponse(200, {}, 'orders'));
assert.throws(() => parseListResponse(200, { items: 'nope' }, 'orders'));
assert.throws(() => parseListResponse(200, { items: [null] }, 'orders'));
assert.throws(() => parseListResponse(200, null, 'orders'));
assert.throws(() => parseListResponse(500, { items: [] }, 'orders'));
assert.throws(() => parseListResponse(200, { items: [], has_more: true }, 'orders'));
assert.throws(() => parseListResponse(200, { items: [], has_more: true, next_cursor: 1 }, 'orders'));
assert.throws(() => parseListResponse(200, { items: [], next_cursor: 'abc' }, 'orders'));
// Live venue shape 28 Dec 2026: has_more=false is authoritative complete
// even with next_cursor echoing the count; total still guards.
assert.equal(parseListResponse(200, { items: [bindOrder], has_more: false, next_cursor: 1 }, 'orders').length, 1);
assert.throws(() => parseListResponse(200, { items: [bindOrder], has_more: false, next_cursor: 1, total: 5 }, 'orders'));
assert.throws(() => parseListResponse(200, { items: [bindOrder], total: 5 }, 'orders'));
assert.equal(parseListResponse(200, { items: [bindOrder], total: 1 }, 'orders').length, 1);

// Corrupt journal: throws (HOLD), never silently reset to empty.
assert.throws(() => parseJournalState('{not json'));
assert.throws(() => parseJournalState('[]'));
assert.throws(() => parseJournalState('{}'));
assert.throws(() => parseJournalState('{"journal":[]}'));
assert.throws(() => parseJournalState('{"journal":{"x":{"status":"sent_unknown"}}}'));
assert.deepEqual(parseJournalState('{"journal":{}}'), { journal: {} });
assert.equal(parseJournalState(JSON.stringify({ journal: j })).journal[sellOrder.client_order_id].status, 'sent_unknown');

console.log('all tests passed: tagging, 36 planned orders, perp-only, close=held, caps, emergency close, windows,');
console.log('  mock: delayed/partial fill blockers, short-not-flat, timeout journal, cap restart, session date, lock overlap/stale,');
console.log('  fail-closed journal: timeout/accepted/5xx absent-from-list blocks flat, delayed terminal clears, list/journal validation HOLD');
