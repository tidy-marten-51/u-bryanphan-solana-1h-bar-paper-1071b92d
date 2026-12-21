# u-bryanphan-solana-1h-bar-paper-1071b92d

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/tidy-marten-51/u-bryanphan-solana-1h-bar-paper-1071b92d/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/tidy-marten-51/u-bryanphan-solana-1h-bar-paper-1071b92d/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

A deterministic paper-trading bot for make.fun's "Solana 1H Bar Paper Sprint
(Dec 21)" bounty: hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH
and WIF, 10,000 USDC of paper capital, ranked by net PnL over a future
72-hour window, with a prize only for entries beating buy-and-hold.

## Strategy

- **Score:** multi-horizon momentum — per-hour log drift over 6/12/24/48
  bars (weights 0.20/0.30/0.35/0.15, renormalised over available horizons),
  minus a volatility penalty.
- **Selection:** hold the top 3 symbols by score at 24.5% of equity each
  (just under the 25% weight cap).
- **Breadth throttle:** if fewer than 4 of 7 symbols are positive over 12
  bars, hold only the top 2; if at most 1 is positive, hold only the most
  defensive name and keep the rest in cash — the cash sleeve is what beats
  buy-and-hold in a broad selloff.
- **Cadence:** first entry after 7 closes, then rebalance every 12 bars,
  with score hysteresis so borderline rank flips do not churn the 15 bps
  round-trip cost.
- **Crash cut:** a held symbol down more than 8% over 6 bars with a
  negative score is sold between rebalances.
- **Pace guard:** if fewer than 8 orders have been sent by bar 40, one
  rotation is forced so the minimum-trades guardrail is met.

On the kit's dev window (a broad selloff, buy-and-hold -869 USDC) the bot
scores about -431 USDC net PnL with 16 trades, max drawdown about 5.5%,
guardrails met. The dev window is not the final window; parameters were
chosen for robustness across regimes rather than fitted to it.

## Layout

- `main.ts` — the bot (Node 22, no dependencies).
- `vendor/makefun-bars.ts` — the kit SDK, copied unchanged.

## License

MIT — see `LICENSE`.
