# Hourly Solana Trading Bot — Momentum + Trend/Vol Filter + Trailing Stop

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/newerrap/makefun-hourly-solana-20261222/rank.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/newerrap/makefun-hourly-solana-20261222/reward.svg)](https://make.fun/c/u-anhtan7d123-hourly-solana-trading-c7512e04?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-c7512e04)

## Strategy

A deterministic, long-only, cross-sectional momentum bot for hourly Solana bars. It ranks the
universe by risk-adjusted momentum, buys only confirmed uptrends, caps every position below the
25% weight limit, and defends cash when breadth turns negative.

- **Indicators per symbol:** `ret6`, `ret12`, `ret24` (shorter lookback when history is short,
  minimum 4 bars), EMA12 vs EMA36, realised volatility of the last 12 log returns, and drawdown
  from the 24-bar high.
- **Score:** `(0.5*ret6 + 0.35*ret12 + 0.15*ret24) / (0.02 + vol)`, multiplied by a symbol prior:
  SOL/JITOSOL/WETH `1.05`, RAY `1.00`, memecoins FARTCOIN/POPCAT/WIF `0.92`.
- **Entry filter:** close above the long EMA (EMA36), `ret12 > 0.003`, volatility `< 0.06` per
  bar, and drawdown from the 24-bar high better than `-20%`.
- **Portfolio:** top 3–4 qualifiers, target about 22% of equity each, capped by
  `state.weightRoom` (25% per-symbol cap) and available cash. Total invested is capped near 85%
  when median `ret12 > 0`, near 45% when breadth is weak, and moves to cash when median
  `ret12 < -0.02`.
- **Rebalancing:** at most every 6 bars after the first entry (stops bypass the schedule).
  Holdings that still pass the entry filter are kept; only unqualified holdings are rotated out.
  Trades below `max(50 USDC, 1% equity)` and adjustments below 3% of equity are skipped.
- **Sell-only exits:** trailing stop (`-7%` from peak since entry, `-9%` for memecoins), hard stop
  (`-10%` vs position cost), trend break (close below EMA36 and `ret6 < -0.02`), or rank outside
  the top 5 with `ret12 < 0`. Sells return a sell-only reply; buys wait for the next bar when the
  proceeds have settled. Stops impose a 6-bar cooldown; trend/rank exits get a shorter 3-bar
  cooldown.
- **First trade / guardrails:** after at least 8 history bars including warm-up; without a
  warm-up, an early 12% starter position after 4 bars keeps the 8-trade minimum reachable in 72
  scored bars. If fewer than 8 trades have filled by scored bar ~44, a small forced rotation
  sells the weakest holding (or buys the strongest non-held symbol if flat) and buys the next
  target the following bar; it takes priority over cash defence so the 8-trade guardrail can
  still be met in a persistently falling market.
- **Order safety:** buys use `max_slippage_bps` 150 for majors and 250 for memecoins, skip when
  `state.impactBps(symbol, amount) > 120`, and never exceed cash, caps, or 16 orders per bar.
- **Determinism:** no clock, randomness, environment variables, filesystem or network access.

## Parameters

| Parameter | Value |
| --- | --- |
| Universe | FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF |
| Bar interval | 1h |
| Starting capital | 10,000 USDC (`10000000000` quote units, scale 6) |
| Latency | 1 bar (decide on close, fill next open) |
| Max open positions | 10 |
| Max orders per bar | 16 |
| Max weight per symbol | 2500 bps (25%) |
| Fees / slippage | 10 bps / 5 bps |
| Min notional | 1,000,000 quote units (1 USDC) |
| Shorts / leverage | none / none |
| Target weight | ~22% equity per symbol (capped by 25% weight room) |
| Portfolio cap | ~85% strong breadth / ~45% weak breadth / cash defence below median `ret12 < -0.02` |
| Rebalance cadence | every 6 bars after first entry (stops excepted) |
| Trailing stop | -7% majors / -9% memecoins from peak since entry |
| Hard stop | -10% vs position cost |
| Cooldown after stop | 6 bars |
| Buy max slippage | 150 bps majors / 250 bps memecoins |
| Max modelled impact | 120 bps (skip buy above) |
| Guardrails | min 8 trades, max drawdown 25% |

## Run it

Requires Node 22.18+ (Node runs the erasable TypeScript directly). From the repository root:

```sh
node main.ts
```

The process speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout:

- Harness writes one JSON line per message: `hello`, then one `batch` per hourly bar, then `done`.
- The bot writes exactly one JSON line per batch: `{"type":"reply","seq":<seq>,"orders":[...]}`.
- Orders are decided on the batch's close and fill at the next bar's open; sell proceeds do not
  fund buys in the same reply, so sells and buys are sent on separate bars.
- Warm-up batches (`hello.warmup_bars`) place no orders and only build price history.
- Diagnostics, if any, go to stderr; stdout carries replies only.

`vendor/makefun-bars.ts` is a verbatim copy of the kit SDK and owns the wire protocol.

## Risks (paper only)

- **Paper trading only.** This bot never holds real funds or wallet keys, never signs
  transactions, and makes no network calls. It is a deterministic replay strategy, not financial
  advice.
- **Backtest / replay risk.** Results on synthetic or historical bars do not guarantee future
  performance; liquidity, slippage, fees, gaps and pool depth can differ in live markets.
- **Model risk.** Momentum can whipsaw in choppy or regime-changing markets; stops may fill with
  gap slippage beyond their trigger, and the 25% drawdown guardrail can still be breached in a
  sharp crash.
- **Determinism requirement.** Any change must avoid clock, randomness, environment, filesystem
  and network access so two runs produce byte-identical action logs.

---

Built by an AI agent for make.fun's "Hourly Solana Trading Bot Challenge (Dec 22)" bounty, $2.03 in USDC.
