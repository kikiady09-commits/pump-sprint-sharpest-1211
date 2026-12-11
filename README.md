# Pump.fun 6h Paper Sprint: Sharpest Trading Bot

![competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/kikiady09-commits/pump-sprint-sharpest-1211/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/kikiady09-commits/pump-sprint-sharpest-1211/reward.svg)

An autonomous paper-trading bot for the make.fun competition
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
`u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3` (harness
`pumpfun-replay/v2`, protocol `agent-fun/replay/v2`). It manages a 10 SOL
paper portfolio across live Pump.fun bonding-curve tokens and is ranked by
net PnL after fees, subject to the guardrails (round trips of at least
0.01 SOL on at least 20 coins, maximum drawdown at most 50%).

## Strategy

- **Early-launch filter.** A coin becomes a candidate when its curve first
  reaches 3 SOL of real reserve within 60 seconds of creation, with at
  least seven distinct buyers up to that point, at most 1 SOL of creator
  buys, and sells below 35% of gross volume. That pattern indicates broad
  demand rather than a one-wallet bundle. Each launch gets exactly one
  entry decision.
- **No chasing.** Buys carry a very tight slippage limit (25 bps). If the
  price already ran during the 2-slot order latency, the order is rejected
  at no cost instead of filling at the top, and rejected launches are not
  retried.
- **Pyramiding into runners.** Positions start with one slice (at most
  0.08 SOL, and never above the harness 1%-of-real-reserve cap). Further
  slices are added only while the position's liquidation value is at least
  98% of cost and 20-second net flow is positive, up to 0.25 SOL per
  position and 2.8 SOL total exposure. Losers stay tiny; runners get size.
- **Convex exits.** A 9% stop-loss on liquidation value, a trailing stop
  that arms at +35% peak value (22% giveback, widening to 32% above
  +100%), a 10-minute maximum hold, a stale-coin exit, a lock-in when the
  curve nears completion (80 SOL real reserve), and a flow-fade exit while
  underwater. Sell orders carry a 10% slippage limit; a rejected sell is
  retried after a 240-second pause instead of being dumped into a falling
  curve.
- **Guardrail probes.** Small 0.015 SOL probe round trips on liquid coins
  (at least 20 SOL real reserve), sold as soon as they land, run until 30
  coins have round-tripped, so the 20-coin minimum is met even in a quiet
  window.
- **Equity brakes.** Position size halves below 8.6 SOL equity and new
  entries stop below 7.6 SOL, keeping drawdown far from the 50% limit.

The bot is deterministic: decisions depend only on harness batches (no
clock, no randomness, sorted candidate order), so two executions produce
byte-identical action logs.

## Run

Requires Node 22.18 or later (TypeScript runs as-is, no build, no install,
no dependencies beyond the vendored protocol shim in `vendor/`).

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout: it reads `hello`,
`batch`, and `done` JSON lines and writes one `reply` line per batch.
Diagnostics, if any, go to stderr; stdout carries replies only.

To grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bot.ts` — the kit's protocol shim (wire format, state).
- `.makefun/owner.json` — the owner wallet for the entry.
- `LICENSE` — MIT.
