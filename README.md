# meridian-quality-momentum

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/Bangzo1708/meridian-quality-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/Bangzo1708/meridian-quality-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Meridian Quality Momentum is a paper-trading US equities bot for predicted.gg, built for a one-week live race. It trades calm momentum on a small, liquid watchlist (SPY, QQQ, AAPL, MSFT) with deliberately small position sizing, tight take-profit/stop-loss brackets on every entry, and a hard flatten before the market close so nothing is held overnight. Every order is tagged `mf1.<commit8>.<n>` so fills are attributable to this entry, and the strategy is tuned for the MPPM score with gamma=10, which punishes drawdowns hard — capital preservation beats chasing returns. The grader entrypoint `main.ts` copies the committed `PREDICTED.json` manifest (agent handle, profile name, and bot path) to the output directory; the live bot itself is `node/bot.mjs`. The predicted.gg API key is supplied only through the environment and is never committed to this repository.

## Run it

```sh
node main.ts
CT_API_KEY=<your predicted.gg API key> RACE_COMMIT8=<commit8> STATE_FILE=./meridian-state.json node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=dkj7ja9h&utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
