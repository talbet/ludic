# Held-Out Benchmark Rulebook 2: Spice Guild Exchange

> **Purpose:** Independent rulebook specification for evaluating coding-agent rulebook-to-prototype fidelity in Ludic. Implement a playable `GameDefinition` from this rulebook + `docs/llms-full.txt`, then score it with:
> `bun run benchmark -- --rulebook spice-guild-exchange --candidate <path-to-your-module.ts>`

## 1. Harvest Report (`spice-guild-rulebook` §`1-harvest`)
- **Players:** 3 merchants with IDs `"m1"`, `"m2"`, `"m3"`.
- **Duration:** `3` trading days (each day advances `Snapshot.virtualTime` by `+1`).
- **Starting Endowments:** Reference price starts at `6` gold. Merchants begin with asymmetric balances (`m1`: 20g / 3 spice, `m2`: 22g / 2 spice, `m3`: 24g / 3 spice).
- **Daily Harvest Shock:** At the start of each day, sample `"bumper"` (weight 1, `-2` to reference price, floor `2`), `"steady"` (weight 2, `+0`), or `"shortage"` (weight 1, `+3`) via `Distribution.categorical`.

## 2. Private Editable Limit Orders (`§2-orders`)
- All 3 merchants simultaneously submit a private, editable `postOrder` payload `{ side: "buy" | "sell" | "hold", limitPrice: int, quantity: int }`:
  - `"hold"`: `limitPrice = 0`, `quantity = 0`.
  - `"buy"`: `quantity >= 1`, `limitPrice >= 1`, total `limitPrice * quantity <= merchant.gold`.
  - `"sell"`: `quantity >= 1`, `limitPrice >= 1`, `quantity <= merchant.spice`.
- **Order Secrecy:** Orders remain strictly private from all other merchants and public viewers until the daily clearing bell closes the window.
- **Deadline:** Each trading day has an authoritative deadline (`deadlineAtMs`); merchants who do not submit before the closing bell default to `"hold"`.

## 3. Uniform Midpoint Clearing (`§3-clearing`)
- Sort buy orders by descending `limitPrice` (tie-break by earlier submission `order`) and sell orders by ascending `limitPrice` (tie-break by earlier `order`).
- Match crossing units (`buy.limitPrice >= sell.limitPrice`) to determine total cleared volume and the marginal crossing pair `(marginalBid, marginalAsk)`.
- All matched units settle at a single **uniform clearing price**: `Math.floor((marginalBid + marginalAsk) / 2)`.
- Transfer gold from buyer to seller and spice from seller to buyer for each matched trade, record trades on `tradeTape`, and set `referencePrice = clearingPrice` whenever at least 1 unit clears.
- If no buy limit meets or exceeds any sell limit, `0` trades clear.

## 4. Final Valuation (`§4-valuation`)
- After the final day closes (`status === "finished"`), rank merchants by Net Asset Value: `NAV = gold + spice * referencePrice`. Highest NAV wins (`outcome.winner`, `outcome.scores`).

## 5. Required Observation & Conformance Contract
- **Game ID:** `"market-maker"`
- **Rule Citations:** Tag rules with `document: "spice-guild-rulebook"` and sections `"1-harvest"`, `"2-orders"`, `"3-clearing"`, `"4-valuation"`.
- **Action ID:** `"postOrder"` with `{ side: "buy" | "sell" | "hold", limitPrice: number, quantity: number }`.
- **Observable Shape (`observeSnapshot(game, snap, viewer).observation`):**
  ```ts
  {
    day: number
    maxDays: number
    referencePrice: number
    lastHarvest: "bumper" | "steady" | "shortage"
    merchants: Record<string, { id: string; gold: number; spice: number }>
    tradeTape: readonly { day: number; buyerId: string; sellerId: string; price: number; quantity: number }[]
  }
  ```
