# free-solana-bars-sprint

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Hellboys87/free-solana-bars-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Hellboys87/free-solana-bars-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

A buy-the-dip rotation bot for the make.fun bars-replay/v1 harness (hourly Solana
bars, 72h forward window, paper capital only — no real funds, no fees paid by the bot).

Strategy: buy an equal slice of all seven symbols on the first tradable batch, then
every 12 bars rotate into the three weakest names by trailing 24-bar return at the
25% weight cap each. If the median symbol is down more than 1% over 12 bars, target
weights halve (broad-downtrend gate); if it is up more than 2%, the target widens to
four names for full exposure. Sells are sent first and the matching buys staged to
the next batch, since sell proceeds only land at the next open. On the dev window's
rolling 72-bar backtests this beat the house buy-and-hold in about three quarters of
windows, while plain momentum rotation lost to it — these names mean-revert hourly.

## Run

The grader runs the bot directly with Node (erasable TypeScript, no build step):

```sh
node main.ts
```

It speaks the bars-replay/v1 protocol on stdin/stdout via the vendored SDK in
`vendor/makefun-bars.ts`. To grade it locally, use the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/free-solana-bars-sprint --driver process --worktree
```

Deterministic: no clock, randomness, network, or environment access.

<sub>Entered on [make.fun](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?ref=9xcq3bkm) · ref=9xcq3bkm</sub>
