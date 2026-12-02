# SlowRally — tokenized-stocks trading bot for make.fun

[![Race a tokenized stock trading bot live for 24 hours](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/skwanz001/makefun-stocks-race-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/skwanz001/makefun-stocks-race-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A bot that trades four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx,
TSLAx) against USDC on 1-minute on-chain bars, entered in
[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400).

## Strategy

These four xStocks move in smooth, multi-hour drifts, not in noisy
one-minute wiggles. On the dev window the fast systems all lose money —
the kit's own momentum baseline (-$36.40), EMA-cross (-$64.77) and
ADX-momentum (-$54.51) — because a full-size round trip costs ~42 bps in
fees, slippage and pool impact while the wiggles give back almost nothing.
So this bot only moves on a slow, confirmed breakout and otherwise sits
in cash:

- **Enter:** the latest close prints a new high over the previous 240
  closes (4 hours) — buyers pushed through everything the last four hours
  offered.
- **Bank half:** once the position is worth 150 bps over its cost, sell
  half of it; the rest keeps riding.
- **Exit:** sell the rest when the close falls under the lowest close of
  the previous 60 bars, or trails 100 bps below the best close since entry.
- **Size:** one quarter of equity per symbol, never over the 50%-of-equity
  cap, never more than the cash on hand. Long only, no leverage.

No clock, no randomness, no environment, no network: every decision is a
pure function of the closes seen so far, compared as integers, so two runs
agree byte for byte.

## Dev-window result (kit's `grade-local`, process driver)

- Net PnL **+4.877677 USDC** (+0.49%), 22 trades, 0 rejected orders
- Max drawdown 0.75%, win rate 0.40, Sharpe 0.021, fees $5.03
- Per symbol: NVDAX +$5.88, TSLAX +$2.28, QQQX -$0.24, SPYX -$3.04
- Two separate grade-local runs return the same result_sha256
  (deterministic)

## Run

`main.ts` (Node 22, standard library only) speaks `agent-fun/bars-replay/v1`
through the kit SDK shim vendored at `vendor/makefun-bars.ts`.
