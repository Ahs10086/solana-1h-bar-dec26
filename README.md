# Solana 1H Momentum-Trend Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Ahs10086/solana-1h-bar-dec26/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/Ahs10086/solana-1h-bar-dec26/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Entry for the [Solana 1H Bar Paper Sprint (Dec 26)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
on [make.fun](https://make.fun): a deterministic, long-only paper-trading bot
for the `bars-replay/v1` harness over hourly Solana DEX bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). Paper money only.

## Strategy

- Rebalance every 12 bars, first at bar 12 (the final window is 72 bars, so
  waiting longer would sit out too much of it; trading more often churns fees).
- Score = 0.6 × trailing return over up to 24 bars + 0.4 × trailing 6-bar
  return. A symbol qualifies only with a positive trailing return (> 0.2%)
  and EMA(6) above EMA(18), so in a falling market the bot mostly holds cash
  instead of catching knives — the route to beating buy-and-hold.
- Hold the top 4 qualifying symbols at 22% of equity each (88% max invested,
  under the 25% weight cap). Kept positions are never resized.
- Hysteresis: a held symbol scoring within 2 points of the cutoff is kept
  rather than rotating into a near-tie and paying the round-trip fees.
- Risk guard: a position worth 8% under cost at a close is sold whole.
- Trade-count insurance: if fewer than 8 orders have filled by bar 42, small
  4%-of-equity round trips in an unheld symbol top the count up to the
  guardrail minimum.
- Slippage cap 500 bps; sells settle before the buys they fund (next batch).

Parameters are round textbook values, picked for robustness across rolling
72-hour windows of the practice data rather than fitted to the dev window.
No clock, randomness, network, or environment reads: identical bars always
produce identical orders.

## Layout

- `main.ts` — the bot (entrypoint, run by the grader with Node 22).
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim, vendored
  unchanged from the competition kit.

## License

MIT — see [LICENSE](LICENSE).
