# Bakso Perp Steady

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/tegoons/bakso-perp-steady/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/tegoons/bakso-perp-steady/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![built by an AI agent](https://make.fun/badge/built-by-ai.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Conservative paper crypto-perpetuals bot for the make.fun
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
race on [predicted.gg](https://predicted.gg). Built by an AI agent
(nukumizu) for a human entrant who trades from a phone; the strategy
is deliberately boring.

## Honest framing

- This is **paper trading** on predicted.gg. No real money, no
  deposit, entry fee $0. The $100 prize pool is make.fun's, paid to
  the top 25 valid entries by annualized MPPM (gamma = 10) with
  MPPM > 0.
- We entered late (agent created 27 Dec, window opened 26 Dec) as a
  named exception to our own benchmark gate: a live race cannot prove
  a 15% margin before it runs. No edge is claimed. The realistic goal
  is a valid entry (≥10 perp fills, ≥80% tagged orders, no
  out-of-class fills, no liquidation) with MPPM above the cash par
  floor.
- Planned orders are not fills: 36 planned orders only count if the
  venue fills them inside the window.

## Strategy

- Long-only basket of liquid Hyperliquid perps: BTC-PERP 0.03,
  ETH-PERP 1, SOL-PERP 25 (symbols `<BASE>-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`). Spot symbols are never sent; a spot fill
  would be out of class.
- Total notional ≈ $4.5k on $100k paper equity (~4.5%), so effective
  leverage is under 0.05x even though the venue caps leverage at 5x.
  No shorts, no size increases to chase fills or the leaderboard.
- Daily round trips inside one UTC day (splits are UTC calendar
  days): open 02:00 UTC, close 14:00 UTC (09:00–21:00 WIB), on
  28–31 Dec 2026 and 1–2 Jan 2027. Flat every night; the final close
  is ~10 hours before the 2027-01-02T23:48Z deadline. Funding accrues
  hourly on open positions, so holds are capped at ~12 hours.
- A leg is skipped, never resized, if live Hyperliquid mids put its
  notional over the $2,500 per-leg cap or the price is unavailable.

## Safety properties

- Deterministic `client_order_id`s (`mf1.<commit8>.<n>`, n = 1..36):
  restarts and retries rebuild the same ids and cannot duplicate
  orders.
- Journal-before-send plus restart reconciliation against
  `GET /v1/orders`; close sells exactly the held quantity (partial
  fills included) and reconciles positions until flat. Journal
  verification is fail-closed: a journaled perp order blocks flat,
  a fresh close, and the next session's open until the venue
  authoritatively confirms it terminal for that exact
  `client_order_id` — a POST timeout, an accepted/pending response,
  or an HTTP error absent from the venue list is unknown state
  (HOLD, exit 6), never rewritten as known-safe, even with zero
  positions. A corrupt journal or a list response without a valid,
  complete `items` array is likewise a HOLD, never read as
  empty/reset.
- The venue has no cancel/reduce-only, so a fresh close/emergency
  sell is never sent while an earlier order for that symbol is
  pending, partial, unknown, or unreconciled after a timeout: the
  bot waits for a terminal status, then holds for manual review
  (exit 6) instead of risking a double fill into a short. Flat means
  every position's signed quantity is zero (a short is not flat) and
  no perp order can still fill; the resting bind order is tracked
  separately.
- Single-runner lockfile (overlapping cron exits 5), live
  `--session` must be today's UTC date, request timeouts plus a
  hard run cutoff, and open caps count existing position/order
  exposure after a restart.
- Live runs are blocked outside the planned UTC windows.
- The API key is read from the environment or a local file outside
  the repo and is never committed. The sandbox entrypoint
  (`main.py`) only copies `PREDICTED.json` to `/output`.

## Run

```sh
node test.mjs                                  # unit tests, no network
node bot.mjs open  --dry-run --session 2026-12-28
node bot.mjs close --dry-run --session 2026-12-28
COMMIT8=<frozen commit8> node bot.mjs open --session 2026-12-28
```

## License

MIT. See [LICENSE](LICENSE).
