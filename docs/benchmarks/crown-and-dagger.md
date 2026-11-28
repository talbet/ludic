# Held-Out Benchmark Rulebook 1: Crown & Dagger

> **Purpose:** Independent rulebook specification for evaluating coding-agent rulebook-to-prototype fidelity in Ludic. Implement a playable `GameDefinition` from this rulebook + `docs/llms-full.txt`, then score it with:
> `bun run benchmark -- --rulebook crown-and-dagger --candidate <path-to-your-module.ts>`

## 1. Setup (`crown-and-dagger-rulebook` §`1-setup`)
- **Players:** 2 players with IDs `"p1"` and `"p2"`.
- **Starting Treasury:** Each player begins with `2` coins.
- **Court Deck:** 12 cards total — 3 copies each of `"Duke"`, `"Assassin"`, `"Captain"`, and `"Contessa"`.
- **Opening Deal:** Shuffle the 12-card Court Deck via a `Distribution.permutation` chance step (`courtShuffle`) and deal `2` unrevealed influence cards to `"p1"` (first 2 cards) and `2` unrevealed influence cards to `"p2"` (next 2 cards). The remaining 8 cards form the face-down Court Deck.
- **Hidden Information:** A player can observe their own unrevealed cards and any revealed cards; an opponent's unrevealed cards and the Public view of unrevealed cards must render as `"HIDDEN"`.

## 2. Turn Actions
On their turn, the active player chooses one action:
- **`income`** (`§2.1-income`): Gain `+1` coin. Cannot be challenged. Illegal if the player has `>= 10` coins.
- **`tax`** (`§2.2-duke-tax`): Claim `"Duke"` for `+3` coins. Opens a challenge interrupt window for the opponent. Illegal if `>= 10` coins.
- **`steal`** (`§2.3-captain-steal`): Claim `"Captain"` to take up to `2` coins from the opponent. Opens a challenge interrupt window. Illegal if `>= 10` coins.
- **`assassinate`** (`§2.4-assassin`): Pay `3` coins up front and claim `"Assassin"` to force the opponent to lose `1` influence. Requires `>= 3` coins and `< 10` coins. Opens a challenge interrupt window.
- **`coup`** (`§2.5-coup`): Pay `7` coins to immediately force the opponent to lose `1` influence. Cannot be challenged. Mandatory whenever the active player starts their turn with `>= 10` coins.

## 3. Challenges (`§3-challenges`)
- Whenever a role-claiming action (`tax`, `steal`, `assassinate`) is declared, open a `Flow.interrupt` window (`respondToClaim`) where the opponent chooses `challengeClaim` or `acceptClaim`.
- **If challenged and the actor holds an unrevealed copy of the claimed role:**
  - The challenger loses `1` unrevealed influence card (revealed face-up).
  - The actor swaps their proven card back into the deck (drawing the top card if available) and the claimed action resolves normally.
- **If challenged and the actor does NOT hold the claimed role (caught bluffing):**
  - The actor loses `1` unrevealed influence card and the claimed action is cancelled (does not resolve).

## 4. Elimination & Victory (`§4-elimination`)
- A player with `0` unrevealed influence cards is eliminated and the game ends immediately (`status === "finished"`), with the surviving player declared `outcome.winner`.
- Maximum turn cap: `20` turns (if both survive, higher remaining unrevealed influence wins, breaking ties by coins).

## 5. Required Observation & Conformance Contract
- **Game ID:** `"coup-lite"`
- **Rule Citations:** Tag rules with `document: "crown-and-dagger-rulebook"` and sections `"1-setup"`, `"2.1-income"`, `"2.2-duke-tax"`, `"2.3-captain-steal"`, `"2.4-assassin"`, `"2.5-coup"`, `"3-challenges"`, `"4-elimination"`.
- **Action IDs (empty object payload `{}`):** `"income"`, `"tax"`, `"steal"`, `"assassinate"`, `"coup"`, `"challengeClaim"`, `"acceptClaim"`.
- **Observable Shape (`observeSnapshot(game, snap, viewer).observation`):**
  ```ts
  {
    players: Record<string, {
      id: string
      coins: number
      aliveCount: number
      cards: readonly { role: "Duke" | "Assassin" | "Captain" | "Contessa" | "HIDDEN"; revealed: boolean }[]
    }>
  }
  ```
