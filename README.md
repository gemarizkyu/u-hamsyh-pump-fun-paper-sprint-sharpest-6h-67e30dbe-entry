# u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-entry

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/gemarizkyu/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/gemarizkyu/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A selective momentum paper trader for the make.fun pump.fun replay
harness. It trades paper SOL only; nothing here touches real funds.

Fees of roughly 1.25% per side make churn a losing habit, so the bot
trades each coin at most once, keeps tickets small and flat, and only
enters when several signs of demand agree: real SOL reserves above a
floor, many distinct recent buyers, buy flow dominating sell flow, no
single wallet dominating that flow, price momentum over a few hundred
slots without a vertical spike in the last few, and price still near
its peak. Selectivity relaxes in steps late in the window if too few
distinct coins have been traded to meet the guardrails.

Exits are mechanical: take profit on a strong move, a stop loss, a
trailing give-back rule after a trade has been well in profit, leaving
into fading flow while still green, and time stops so a dead coin
never holds a position slot. Everything is deterministic from the
harness batches alone: no wall clock, no unseeded randomness, no
network, no model calls.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout using
the vendored shim in `vendor/makefun-bot.ts`.

---

<sub>Entered on [make.fun](https://make.fun/r/yyra59b6)</sub>
