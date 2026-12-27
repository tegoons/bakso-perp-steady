// Unit tests: node test.mjs (no network, no orders).
import assert from 'node:assert';
import {
  BASKET, SESSIONS, planOrders, planCloseOrders, tag,
  legsWithinCap, planEmergencyClose, windowBlockReason, MAX_LEG_NOTIONAL_USD,
} from './strategy.mjs';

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

console.log('all tests passed: tagging, 36 planned orders, perp-only, close=held, caps, emergency close, windows');
