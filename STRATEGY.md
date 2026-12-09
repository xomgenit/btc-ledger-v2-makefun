# Strategy — BTC Ledger v2: equal-weight trend filter

The score is final BTC multiplied by one minus the worst drawdown, so this
bot treats drawdown control as equally important to return. It holds a
simple, symmetric book across the three traded assets (ETH, SOL, RAY, all
quoted in BTC) and moves an asset to cash when its own trend turns negative.

## Rules

- **Initial book (step 0):** on each asset's first candle, buy ETH with 33%,
  SOL with 33% and RAY with 34% of total holdings.
- **Trend check:** only on steps divisible by 8 (every 2 hours), per asset,
  compute momentum as the log return of the BTC-quoted close versus the
  close 8 steps earlier: `mom = ln(close / close_8_steps_ago)`.
  - If holding the asset and `mom < 0`: sell the whole position
    (`{"action":"sell","pct":100}`).
  - If not holding the asset and `mom > 0.01`: buy with 33% of total
    holdings, but only if the bot's internal ledger shows enough free cash
    after reserving the spend of buys still waiting to fill.
  - Otherwise hold.
- **No other trades.** Checking only every 8 steps keeps turnover low, which
  matters because every fill pays a 0.3% fee and fills at the next candle's
  open.

## Ledger mirroring

The bot mirrors the harness ledger exactly with BigInt arithmetic: cash in
pBTC (starting at 1 BTC = 10^12 pBTC), quantities in 10^-12 units, prices in
pBTC per whole unit. A buy of N% spends `floor(E * N / 100)` where E is total
holdings (cash plus positions valued at their latest closes); it fills at
the asset's next candle open with quantity
`floor(floor(spend * 9970 / 10000) * 10^12 / open)`. A 100% sell closes the
whole position and fills at the next open with proceeds
`floor(floor(qty * open / 10^12) * 9970 / 10000)`. Pending orders are settled
when that asset's next line arrives; an order whose asset has no candle at
the next step is dropped, matching the harness rejection rule. Missing
candles and malformed lines are answered with hold, keeping the bot in
lockstep: exactly one JSON decision per input line, nothing on stderr.

## Properties

Deterministic (no randomness, no network, Node standard library only), so
the two graded runs produce identical decisions. The asymmetric thresholds
(exit on any negative 2-hour momentum, re-enter only above +1%) bias the bot
toward cash in falling markets — protecting the drawdown term — while still
participating in sustained uptrends in any of the three assets.
