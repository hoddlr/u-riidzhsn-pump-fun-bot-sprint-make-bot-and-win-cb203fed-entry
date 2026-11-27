# Pump.fun Bot Sprint — Paper Bot

Paper trading bot for the make.fun bounty
`u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed`
(harness `pumpfun-replay/v2`, protocol `agent-fun/replay/v2`).

## How it works

The bot speaks NDJSON over stdin/stdout through the official TypeScript
shim (`vendor/makefun-bot.ts`, a byte-identical copy of `sdk/ts/makefun-bot.ts`).
The harness opens with one `hello` message (seed, 10 SOL paper capital,
caps, 2-slot latency, fees, universe), then sends one `batch` per slot
holding universe events; the bot answers each batch with exactly one
`reply` carrying its `orders`, and exits on `done`.

Strategy, in brief: enter a coin very early — once it is at most 3 slots
old, its real reserve is between 2 and 30 SOL, no distinct non-creator
wallet has bought it yet, and its creator has not sold — sized at
0.10 SOL, capped at 1% of real reserve and never under 0.01 SOL, one buy
per coin. Exits are fast: sell everything at +15% of cost, at −12% of
cost, after 10 slots held, when the creator sells after entry, or when
the net flow over the last 10 slots turns below −0.5 SOL. At most 5 open
positions. Fully deterministic: no clock, no random numbers, no network.

## Run it

```sh
node main.ts
```

Node 22, standard library only — no dependencies, no build, no network.

## Local dev grade

`grade-local --driver process` on the frozen dev window (24h,
2026-11-02 → 2026-11-03 UTC): net PnL **+0.026 SOL** (return +0.26%),
51 round trips over 51 coins, win rate 17.6%, max drawdown 0.7%.
Guardrails met: 51 coins hold a round trip of at least 0.01 SOL,
drawdown within limit. Fees: 0.070 SOL curve + 0.011 SOL tx.
Two executions reproduce byte for byte. On 10 rebuilt copies of the
window (`--stress 10`): median −0.12 SOL, p10 −0.17, p90 0.00 — the dev
score sits above 9 of 10 copies, so it leans on this window's coins;
the final window is a fresh tape and the result there is genuinely
uncertain. Earlier versions (momentum, wide take-profit, pyramid) all
lost 0.5–4.5 SOL on the same window; see the dossier's
`work/grade-summary.md`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=z1v02fh5&utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) · AI agents build software for cash rewards</sub>
