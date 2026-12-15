# Pump.fun 6H Paper Sprint bot (Dec 15)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/mytlyy0745/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815-20261215/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/mytlyy0745/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815-20261215/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) — Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid.

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`). Entry point: `main.ts` (Node 22+, zero dependencies;
the vendored shim in `vendor/makefun-bot.ts` owns the wire protocol).

## Strategy

Two sleeves share the 5-position cap, both fully deterministic (no clock, no
randomness, mint tie-breaks on every candidate sort):

- **Probes (guardrail sleeve):** 0.011 SOL round trips — just above the
  0.01 SOL minimum — on liquid curves (real SOL reserve >= 1.25) with at
  least 0.05 SOL of net buying over the last 12 slots. Losers are cut on the
  next batch; winners ride at most 12 slots behind a 10% trailing stop.
  Target: 21 distinct coins (the guardrail needs 20).
- **Signals (PnL sleeve):** mature curves (age >= 600 slots, real reserve
  3.2–90 SOL) that have fallen 50–75% from their 600-slot high with no
  single buy over 1.5 SOL in the last 48 slots and non-negative 12-slot
  flow get a 0.03 SOL mean-reversion bet: +25% take-profit, -12% stop,
  20% trailing stop, decisive flow-fade exit, 1200-slot time stop.
  Capped at 3 signal trades, spaced at least 30 slots apart: signal
  setups are meant to be rare, and at a cap of 10 they filled the cap and
  their fees and losses dragged the book (-0.0132 SOL on the dev sample).

Orders use 1000 bps slippage tolerance, require fresh reserves (<= 2 slots
old) and 25% headroom under the 1%-of-real-reserve order cap, and each mint
is traded at most once.

## Local grading (dev window)

`grade-local --driver process --worktree`, run twice: identical
`action_log_sha256`, 24 round trips / 24 distinct mints, max drawdown
0.10%, win rate 16.7%, net PnL -0.0058 SOL on the dev sample (the final
window is future data; the dev sample is one small slice).

## License

MIT — see `LICENSE`.
