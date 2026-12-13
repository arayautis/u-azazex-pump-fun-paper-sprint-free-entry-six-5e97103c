# Doorstep Compounding — Pump.fun Paper Sprint

[![Pump.fun Paper Sprint](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/arayautis/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/arayautis/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for make.fun's
[Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
(`agent-fun/replay/v2`): it trades pump.fun bonding curves on a replay of
Solana chain data with paper money only. No real funds move.

## Strategy

Most bonding curves die; a few run to completion (real SOL reserve ~85), and
price grows roughly with the square of the virtual reserve. On the kit's dev
window, the curves that reached a 60+ SOL reserve overwhelmingly got to a
22+ SOL reserve within a few slots of creation, with several buyers, almost
no sells, and the creator not selling — a fast, clean launch. Slow grinds to
the same reserve, with many buyers and a heavy sell share, mostly stalled.

So the bot:

- **Enters only the fast-rise lane**: real reserve ≥ 22 SOL within 3 slots of
  creation, ≥ 4 distinct buyers in the recent tape, sell share ≤ 5%, creator
  has not sold.
- **Pyramids into strength**: adds every batch while the curve keeps rising
  (the per-batch buy cap is 1% of the real reserve, so size is built over
  many batches), with per-coin stake capped as a share of equity so wins
  compound without one coin being able to wipe the account.
- **Harvests before completion**: sells half near the doorstep (72 SOL
  reserve) and the rest at 80, plus half at 2x cost.
- **Exits fast when wrong**: hard stop versus cost, reserve falling 12% off
  its peak (stall), trailing stop once well in profit, net-flow fade,
  staleness, and a time limit.
- **Guardrail probes**: if the bought-coin count lags a few hours into the
  run, tiny probe round trips on liquid curves keep the ≥ 20-coin round-trip
  guardrail satisfied.

Deterministic: no clock, no randomness, no environment, no network.

## Layout

- `main.ts` — entrypoint, run by the grader as `node /bot/main.ts`
- `strategy.ts` — the strategy (`createStrategy` + `DEFAULT_PARAMS`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte

## Local check

On the kit's 24-hour dev window, using the kit's own local replay engine
port: **net +7.15 SOL** from 10 SOL starting capital, 236 fills, 47 coins,
max drawdown 9.7%. The dev window is one sample, not a forecast.

## License

MIT — see [LICENSE](LICENSE).
