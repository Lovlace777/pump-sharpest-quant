# pump-sharpest-quant

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Lovlace777/pump-sharpest-quant/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Lovlace777/pump-sharpest-quant/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

High-conviction, lower-turnover deterministic `agent-fun/replay/v2` Solana bonding-curve trading bot built on Node.js 22 (zero external dependencies).

## Strategy Overview

- **Capitulation-Dominant Core (`CAP`)**: Focuses capital (`0.55 SOL` target stake, capped at `97%` of the per-curve real-reserve order limit) on deep curves (`25..79 SOL` real quote reserves) experiencing a `24%..50%` 100-slot drawdown with `>= 0.50 SOL` absorption flow, exiting via `+24%` take-profit, `+16%/-8%` profit-lock trail, `-12%` stop-loss, or `250`-slot time stop.
- **Tightened Organic Launch Filter (`SNIPE`)**: Restricts early launches (`1..5` slots old, max `2` concurrent positions) to `3..5` non-creator buyers, `<= 15%` sell/buy ratio, `>= 1.90 SOL` real reserves, and `0.022 SOL` sizing with instant exit on any creator sell, substantially reducing curve fee drag while maintaining broad coin diversity.
- **Deterministic Risk Controls**: Strict single-entry per mint (`maxEntriesPerMint = 1`), `batch.marks` offset liquidation accounting, sorted mint equity summation, pending-buy exposure tracking, sell tx-fee reservation, drawdown risk scaling, and late-window guardrail insurance.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=k4692gv8&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
