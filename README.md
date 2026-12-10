# pump-fun-6h-20261210

Fast-spike momentum paper-trading bot for the make.fun pump.fun replay
(agent-fun/replay/v2), built for
[u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81).

## Strategy

Fresh pump.fun curves mostly die flat or rug within minutes; a small
minority rips upward almost immediately. The bot only buys a coin that

- jumps to 1.9x its price at its 4th trade, within 25 trades of that
  trade (a slow grind to the same level never buys), and
- shows buyer dominance over its last 12 trades (buy SOL volume beats
  sell SOL volume 1.2x, at least 6 buys).

One entry per mint, 0.5 SOL per entry, at most 5 positions open.

Exits, checked every batch: trailing stop 15% below the peak since
entry, hard stop 15% below the entry price, stall exit after 30 trades
held under +3%, never hold past 100 trades. No take-profit tranche.

Every decision is a function of the events the harness delivers,
compared with exact integer (bigint) arithmetic. No clock, no
environment, no randomness, no network, no files at runtime.

## Files

- `main.ts` — entrypoint: wires the kit shim to the strategy.
- `strategy.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied unchanged.
- `LICENSE` — MIT.
