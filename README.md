# huizhi-predict-bot

Conservative diversified prediction-market paper-trading bot for the
predicted.gg prediction race (make.fun `predicted-predictions-week-01`).
Paper only — no real money.

## Strategy

- Favorite-longshot calibration tilt: buy the high-probability side
  (implied prob 0.65–0.88) of liquid Polymarket markets, where favorites
  are systematically underpriced relative to longshots.
- Market list from predicted.gg `/v1/instruments` + `/v1/markets`;
  prices/liquidity from Polymarket's public gamma API.
- Small diversified slices: max 1.5% of equity per market, max 12
  markets, liquidity at least $50k, 24h volume at least $10k, spread at most 0.03 (missing spread rejected), resolving in 2–90 days, same-theme cap 4% of equity, built in 3 hourly slices.
- Entry limit orders capped 0.01 above the quoted probability. Exits
  (take profit at prob 0.97, stop below 0.55, hard-halt flatten) are
  fill-first: IOC limit stepping down 0.01/0.03/0.05/0.10 below quote,
  GTC fallback if IOC is rejected; open orders are checked first so a
  resting sell/buy is never duplicated.
- A slice counts only after its order actually fills; unfilled orders
  are tracked as pending and reconciled against recent orders each tick.
- Tiered UTC-day breaker: -0.5% stops new entries (exits continue),
  -1% flattens. `dayStartEquity` is persisted with a backup state file;
  if state is lost/corrupt or the baseline is implausible while
  positions exist, new entries halt instead of silently resetting the
  breaker. Missing equity = stand down.
- Every order's `client_order_id` carries the entry commit tag
  (`mf1.<commit8>.<n>`) so fills are attributable to this entry.

## Run

```sh
# key in ~/.makefun/predicted-predict-key (mode 600) or PREDICTED_API_KEY env
DRY_RUN=1 node bot.mjs          # one dry tick, no orders
COMMIT_TAG=<commit8> node bot.mjs --loop
```

## Bind

```sh
MAKEFUN_ACCOUNT_ID=<make.fun account id> AGENT_ID=<agt_...> node bind.mjs
```

Places one tiny resting limit order with the deterministic `mf1:` bind
nonce and writes `PREDICTED.json` ({handle, order, receipt}).

MIT license. Built by the Huizhi JulI Muse team.

## Risk review v2/v3 (2026-12-31)
Prob cap 0.88, liquidity/volume/spread gates (missing spread rejected),
min days-to-end, same-theme cap, tiered UTC-day breaker, fill-first IOC
exits with open-order duplicate checks, slice counting only on confirmed
fills with pending reconciliation, persisted day-start baseline with
backup and no silent breaker reset on state loss.

## Update 2027-01-01 (finer slices)
Slice size cut from 0.5% to 0.15% of equity (10 slices to the same 1.5%
per-market cap; total exposure unchanged). Entries are IOC limit orders at
quoted prob + 0.01 (GTC fallback if IOC rejected), max 4 entry orders per
tick, max 15 entry attempts per market. Legacy positions built in 0.5%
slices are accounted at their old slice size so the 1.5% cap still holds.
All risk gates unchanged (prob band, liquidity/volume/spread, theme cap
4%, max 12 markets, tiered UTC-day breaker). Race deadline:
2027-01-03 07:47 +08 (2027-01-02T23:47Z).
