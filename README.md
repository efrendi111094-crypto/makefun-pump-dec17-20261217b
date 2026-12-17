# makefun-pump-dec17-20261217b

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/efrendi111094-crypto/makefun-pump-dec17-20261217b/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/efrendi111094-crypto/makefun-pump-dec17-20261217b/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

## Quiet Sniper

Pump.fun 6h paper sprint bot: strict early-momentum selection (10+ trades, 6+ distinct buyers, buy flow 1.7x sell flow, at least ~2.2 SOL real reserve), entry only after a small pullback from the coin's peak (never at the session high), a broad-flow regime gate, at most 3 concurrent positions and 36 buys total, 0.02-0.05 SOL stakes, half off at +45%, -18% hard stop, 22% trailing exit after +20%, and time stops. Two consecutive stops trigger a cooldown and smaller stakes. Thresholds loosen late only if needed to reach the 20-coin round-trip guardrail.

Deterministic, standard-library only, no network, no API keys. The vendored
SDK shim under `vendor/` is the make.fun kit's own file, copied unchanged;
the strategy in `main.ts` is original.

## Run it

```sh
node main.ts
```

It speaks the competition's line protocol on stdin/stdout.

Built for a make.fun bounty. Join make.fun with referral `tzrh51cg`:
https://make.fun/r/tzrh51cg
