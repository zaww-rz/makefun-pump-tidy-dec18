# makefun-pump-tidy-dec18

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/zaww-rz/makefun-pump-tidy-dec18/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/zaww-rz/makefun-pump-tidy-dec18/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

Deterministic paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Trading Sprint](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5):
10 SOL of paper money on a 6-hour pump.fun bonding-curve replay
(`pumpfun-replay/v2`, protocol `agent-fun/replay/v2`), ranked by net PnL.

## Strategy: dip-pyramid door-exit, wide-field variant

The score is the highest forward net PnL that passes the guardrails, so the bot
optimises the right tail rather than the mean, with strict execution:
deterministic, no clock / random / network reads, every exit retried until it
lands, fees counted in every valuation, and positions valued at their
constant-product sell value into the curve (minus fees), never spot MTM.

This is a large field, so a paid place needs a bigger right tail — but two
more aggressive versions graded far worse on the dev window (stacking cost
earlier mainly stacked it into collapses, and a wider trailing door let the
winner give gains back). So the proven entry / pyramid / door parameters stay,
and the tail is widened only where it cannot hurt a collapsing coin: partial
take-profit at 4x / 8x, a 25-minute re-entry ban after a main exit, and a
22-mint qualification target for guardrail margin.

- **Main lane (max 3 positions):** entries on early-reserve coins (1.2–6 SOL
  real reserve) showing broad net inflow over ~90 seconds — at least 14 unique
  buyers, buy share at least 0.68, net inflow at least 0.35 SOL, average buy
  per buyer capped so one whale cannot fake breadth — at a shallow dip from
  the recent peak. Buys are sized at the per-batch cap (1% of real reserve).
  Pyramiding adds only into clear winners; it never averages down, and new
  risk halts after a large equity drawdown.
- **Door exits:** hard stop, inflow-reversal exit only while a position is not
  yet a winner, trailing exit from the sell-value peak once the position is a
  multiple of cost, partial take-profit at large multiples, and a time stop.
- **Qualification lane (max 2 positions):** ~0.0105 SOL round trips rotated
  over liquid coins so the guardrail (round trip ≥ 0.01 SOL on ≥ 20 mints,
  max drawdown ≤ 50%) is met with margin.
- **Schedule:** main entries stop at ~5.4h, qualification at ~5.55h, everything
  is exited from ~5.85h after the first event timestamp.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is, no dependencies).
- `vendor/makefun-bot.ts` — the official make.fun SDK shim, byte-identical to
  the kit's `sdk/ts/makefun-bot.ts`.
- `test.mjs` — protocol test: one reply per batch, caps respected, deterministic
  across two runs. Run with `node test.mjs`.

Paper money only; no real funds are traded.
