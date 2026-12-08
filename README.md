# Pump.fun 6H Paper Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ukyo9k/pump-fun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ukyo9k/pump-fun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

An original deterministic paper-trading bot for the [make.fun "Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win" bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8). It trades 10 SOL of paper money on a live 6-hour pump.fun bonding-curve replay, scored strictly by net PnL. No real funds, no network, no randomness: every decision is a pure function of the replay batches the harness sends it.

## How it trades

The bot speaks the `agent-fun/replay/v2` protocol: it answers the `hello` handshake, then one reply per `batch` — the batch carries that slot's Create / Trade / Complete events, marks for held mints, the fills of orders decided two slots earlier (the 2-slot latency), and the account after those fills. All amounts are in lamports; prices come from each curve's virtual reserves.

**Surge entries.** A curve becomes a buy when its recent tape shows accelerating buy pressure: at least 3 SOL of net inflow over the last 60 slots, at least 8 distinct buyers, price up 12–60% inside the window, sitting at 97% of its window high and at its 500-slot high, with real SOL reserves growing at least 30% over the window. Fresh launches are refused (minimum age 800 slots) and so are curves whose creator has sold.

**Pyramiding.** The first buy is small (0.05 SOL). While the surge signal still holds and the price is at or above the last buy, the bot adds up to 0.4 SOL per add to a 4 SOL per-position cap — false starts cost little, runners get size. Every buy respects the 1%-of-real-reserve size cap and the 5-open-position cap.

**Exits.** A position is sold whole on a 10% stop loss, a trailing stop (armed at +5%, exits on a 20% pullback from the peak), a 1500-slot max hold, a creator dump of 0.5 SOL, or a single sell of 2 SOL or more. There is no fixed take-profit, so genuine runners are allowed to run; curves near completion (real SOL ≥ 60) are ridden past the time and trail exits because migration usually pays.

**Guardrail pacing.** The run must end with at least 20 distinct coins holding a round trip of ≥ 0.01 SOL. When round-tripped coins lag the pace implied by the slot clock, the bot opens one tiny probe round trip (0.02 SOL) on the most liquid recently-active curve and sells it as soon as the buy lands.

## Local grade (dev window)

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

Dev-window result for the submitted commit: **net PnL +0.66 SOL** (return +6.6%, max drawdown 5.8%), 254 fills over 100 coins, 109 round trips, guardrails met. House baselines on the same window: sniper −0.49 SOL, reversion −3.95 SOL, momentum fails the drawdown guardrail.

## Run it

```sh
node main.ts   # Node 22: reads agent-fun/replay/v2 lines on stdin, writes one reply per batch on stdout
```

The entrypoint is `main.ts` at the repo root; the protocol shim is vendored at `vendor/makefun-bot.ts` (the kit's own SDK file, byte for byte). No dependencies beyond Node 22, no environment secrets, no network access.

## Layout

- `main.ts` — the strategy: tape tracking, surge entries, pyramiding, exits, guardrail pacing.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim.
- `LICENSE` — MIT.
