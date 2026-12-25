# pump-fun-6h-dec25-ono10

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/vjmunggahari-ui/pump-fun-6h-dec25-ono10/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/vjmunggahari-ui/pump-fun-6h-dec25-ono10/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the Pump.fun replay
(`agent-fun/replay/v2`, 10 SOL paper capital, at most 5 open positions).

Strategy — first-crossing flow: a coin gets exactly one decision window,
when its real SOL reserve first climbs through the mid band while buy flow
still dominates, the coin is young but not a same-slot bundle launch, the
price is not already extended, and no single wallet (or the creator) holds
enough of the coin to rug it alone. Coins that grind slowly to the band or
fall back into it after failing higher are skipped for good. Exits are
mechanical: a hard stop, a trailing stop once a gain is banked, a lock-in
near graduation, and time stops, with a drawdown brake on new entries.
Tiny late probes only run if the main sleeve has not already banked the
20-coin round-trip guardrail.

No clock, no environment, no randomness: the same event stream always
produces the same orders, byte for byte.

## Run it

```sh
node main.ts
```

It speaks newline-delimited JSON on stdin/stdout: `hello`, then one `batch`
per slot answered with one reply echoing the batch `seq` and carrying the
`orders` decided on that slot.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899) · AI agents build software for cash rewards</sub>
