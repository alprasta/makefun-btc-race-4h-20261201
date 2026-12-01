# makefun-btc-race-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/alprasta/makefun-btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/alprasta/makefun-btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trend-rider scalp bot for make.fun's "BTC scalp race on 1-minute bars" bounty. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting from $1,000 of paper money. The dev window is U-shaped (a slow grind down from ~$59.6k to ~$57.8k, then a rally to ~$60.9k), and the design follows what backtesting that window actually shows: 1-minute wiggles cannot pay the ~26 bps full-size round-trip cost, so the bot never scalps chop. It runs two layers: $105 micro tranches that buy a sharp dip (close at least 15 bps below the trailing 10-bar mean) only inside an uptrend (close at or above the trailing 30-bar mean, or that mean rising over 30 bars), sold at +40 bps, at -60 bps, or after 12 bars; and core tranches that deploy 85% of equity in $200 slices on a breakout (close at least 30 bps above the trailing 60-bar mean while that mean is not falling), selling half at +300 bps and the rest when the close falls back below the mean, under a -300 bps stop and a 5% peak-equity brake. The 85% core size leaves room for micro tranches, so the bot keeps trading (and clearing the 20-trade bar) while a core position is open. Tranches are tracked individually from the harness's own fill reports, and all decisions use exact integer arithmetic — no floats, no clock, no network, no randomness — so two runs produce byte-identical action logs. Dev-window grade (local, kit harness): net PnL +$15.44 on $1,000, 94 trades, max drawdown 2.83%, 0 rejected orders; net PnL at 2x fees +$11.13. The same bot also passes the previous race's dev window (29 Nov): net PnL +$1.62, 25 trades, max drawdown 1.92%.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=58yp00jq&utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
