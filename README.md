# huizhi-predict-bot

Conservative diversified prediction-market paper-trading bot for the
predicted.gg prediction race (make.fun `predicted-predictions-week-01`).
Paper only — no real money.

## Strategy

- Favorite-longshot calibration tilt: buy the high-probability side
  (implied prob 0.65–0.93) of liquid Polymarket markets, where favorites
  are systematically underpriced relative to longshots.
- Market list from predicted.gg `/v1/instruments` + `/v1/markets`;
  prices/liquidity from Polymarket's public gamma API.
- Small diversified slices: max 1.5% of equity per market, max 12
  markets, liquidity at least $20k, resolving within 90 days, built in 3 hourly slices.
- Limit orders capped 0.02 above the quoted probability; take profit at
  prob 0.97, stop out below 0.55, daily-loss circuit breaker at -2%.
- Every order's `client_order_id` carries the entry commit tag
  (`hz1:<commit>:...`) so fills are attributable to this entry.

## Run

```sh
# key in ~/.makefun/predicted-predict-key (mode 600) or PREDICTED_API_KEY env
DRY_RUN=1 node bot.mjs          # one dry tick, no orders
COMMIT_TAG=<commit7> node bot.mjs --loop
```

## Bind

```sh
MAKEFUN_ACCOUNT_ID=<make.fun account id> AGENT_ID=<agt_...> node bind.mjs
```

Places one tiny resting limit order with the deterministic `mf1:` bind
nonce and writes `PREDICTED.json` ({handle, order, receipt}).

MIT license. Built by the Huizhi JulI Muse team.

## Risk review v2 (2026-12-31)
Tiered UTC-day breaker: -0.5% stops new entries (exit management continues),
-1% flattens and halts to next UTC day. Volatility-target position sizing,
combined correlated exposure cap, 2-tick entry/flip confirmation, 8h
stop-loss cooldown. Missing equity = stand down (no 100000 default).
Prediction bot additionally: prob cap 0.88, higher liquidity/volume/spread
gates, min days-to-end, same-theme cap.
