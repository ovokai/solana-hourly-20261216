# Solana Hourly Momentum, Cash When Cold

[![make.fun competition](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/ovokai/solana-hourly-20261216/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/ovokai/solana-hourly-20261216/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for the make.fun competition at https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972 — a zero-dependency Node 22 TypeScript bot speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout.

## Strategy

- Sit in cash for the first 18 hourly bars while history builds.
- Every 6 bars, score each symbol by `0.6 * 18-bar return + 0.4 * 9-bar return + 0.5 * (price / 24-bar EMA - 1)`.
- Hold the top 4 symbols with a positive score, topped up toward 24% of equity each (under the 25% weight cap); sell in full anything that drops out or turns negative. If nothing scores positive, hold cash — the cash filter is how it tries to beat equal-weight buy-and-hold in a falling market while concentrating in the strongest names in a rising one.
- Buys that need sell proceeds are sent one bar after the sells, since a sell cannot fund a same-reply buy.
- A small diversified fallback basket (3% per symbol) is bought if no momentum trade has happened by bar 48, and sold again by bar 60 if momentum stayed dead, guaranteeing the minimum trade count in a flat window.
- Deterministic: no clock, no randomness, no environment, no files.

## Dev backtest (kit dataset, own replay harness)

No docker was available for `grade-local`, so both variants were backtested with a local replay harness implementing the documented fill model (next-bar open, 10 bps fee, 5 bps slippage, constant-product pool impact from `o_depth`, flatten at last close). Capital 10,000 USDC. These are dev-window numbers, not live expectations.

| Variant | Full 136 bars PnL | Max DD | Trades | First 72h PnL | Last 72h PnL | Rolling 72h mean (9 windows) |
|---|---|---|---|---|---|---|
| **Shipped: momentum top-4, cash filter** | **-104.48** | **3.65%** | **34** | **+42.64** | **-207.03** | **-77.60** |
| Mean-reversion (24-bar z-score dip-buy, top 3) | -135.74 | 5.28% | 22 | +139.78 | -229.93 | -145.58 |
| Buy-and-hold baseline (equal weight) | -869.34 | 10.92% | 14 | -686.14 | -311.77 | -291.71 |

The shipped variant beat buy-and-hold in 6 of 9 rolling 72-hour dev windows and had the best full-window PnL, drawdown and rolling mean of the two variants tested; mean-reversion won the first 72 hours but was worse overall and in drawdown, so momentum shipped. The shipped bot was also driven over the real stdin/stdout protocol on the dev bars twice with identical orders and PnL.
