# makefun-btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/RoadWIll69/makefun-btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/RoadWIll69/makefun-btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A BTC trading bot for make.fun's "Race a BTC trading bot live for 24 hours" bounty. It trades Coinbase Wrapped BTC (cbBTC) on 1-minute on-chain bars with a trend-following EMA gap core and a momentum scalp sleeve, long only, starting from $1,000 of paper money.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1: it reads one JSON line per minute (a 1-minute cbBTC bar) on stdin and answers with buy and sell orders on stdout. The kit's `grade-local` runs it against the frozen 24-hour dev window.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6qkceqf6&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
