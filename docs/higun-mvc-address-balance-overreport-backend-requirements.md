# Backend Requirements — MVC Address Balance Over-Report (`/balance` vs node-validated `/utxos`)

## Status

Reported by the IDBots client team on 2026-12-08. Target project: **higun** (MVC mainnet indexer, container `higun_new` on `47.239.239.128`, API `http://127.0.0.1:8085`). Upstream consumers are `asset-base-service` → `metalet-service` (`wallet-api v4`).

Production baseline at the time of the report, per `servers/higun.md`: main `307cd43`, binary `3ec9a525…5064d6`, deployed 2026-12-02 with `address_query`, `utxo_validation_*`, `api_server`, `memory_budget` and `diagnostics` enabled.

**Scope of this document is the server side only.** The IDBots client has its own read-path defects (no retry on the wallet API, and a transaction-history walk that is not an independent arbiter); those are being fixed in IDBots and are deliberately not part of this ticket.

---

## 1. Reproduction and root cause

Address: `1ETKK8KTo9toxqv5CEiyRDNhBdSxwXRffH`

Measured on 2026-12-08 with **read-only GETs only** (no writes, no SSH, no config changes):

| Source | Endpoint | UTXO count | Amount (sats) |
| --- | --- | --- | --- |
| higun balance view | `GET /balance?address=…` | 1668 | 206,549,822 |
| higun node-validated UTXO set | `GET /utxos?address=…` | 2 | 95,048,697 |
| Independent chain reconstruction | all 2475 address transactions, raw script decode | **1664** | **95,052,156** |

Supporting facts:

- The `/utxos` response carried **no** `X-UTXO-Validation-Truncated` header, so node validation was complete for this address — the small result is not a validation-budget truncation.
- `/balance` reports `unsafe_fee_satoshi: 1659`, i.e. 1659 sub-threshold dust rows of 1 sat each.
- The reconstructed unspent set is exactly: `93,998,295` + `1,050,402` (the two rows `/utxos` returns) + three 600-sat rows at `c8b5b648b8beb355537bbb1e25ddbe8dbfd1539a45e091a1b3965168e596e2ce:0`, `:1`, `:2` + 1659 rows of 1 sat = **95,052,156 sats / 1664 UTXOs**.
- `/utxos` (95,048,697) minus the reconstruction (95,052,156) is **3,459 sats**, which is exactly the dust and 600-sat rows the spendable list filters out. The two sources agree.
- The reconstruction decoded every output script of every address transaction and matched the address `hash160` `9393bc9988f46705e7dd2c33f736aa2ef1d19716` directly; **zero** standard P2PKH outputs to this address were mis-attributed by the API, so the gap is not an address-decoding artifact.

**`/balance` therefore over-reports this address by 111,497,666 sats (≈1.115 SPACE) and by 4 UTXOs.** The spendable set is ≈0.9505 SPACE, not ≈2.0655 SPACE.

### Failure class

`/balance` is computed from the address income/spend history rows (the balance index bootstrap is disabled, so `/balance` uses the history fallback), while `/utxos` additionally filters every confirmed row through node `gettxout`. Any row the index still believes unspent but the node reports spent is counted by `/balance` and dropped by `/utxos`.

higun already documents this class:

- 2026-11-20 deployment note: `/balance` history-basis figures carry a pre-existing unresolved backlog that over-reports.
- The `repair_unresolved_dust` data repair and `tools/check_balance_drift` exist for exactly this drift.
- 2026-11-21 records the version-10 txid-alias direction problem in the spend path.

**We did not determine why these specific income rows have no matching spend record, and this document does not guess.** The backend must state the cause (txid/alias form mismatch, missed spend ingest, reorg rollback gap, or something else) as part of the fix.

### Why it matters downstream

`metalet-service` publishes both figures unchanged: `wallet-api/v4/mvc/address/balance-info` returns the inflated `206,549,822`, and `wallet-api/v4/mvc/address/utxo-list` returns the correct `95,048,697`. Every wallet client that cross-checks the two sees a contradiction for a single wallet, and any client that trusts `balance-info` shows the owner roughly 1.115 SPACE that cannot be spent.

---

## 2. Required behavior

### R1 — `/balance` must never count an output the node reports as spent

For any address, `confirmed_balance_satoshi` and `confirmed_utxo_count` must be reconcilable with the node-validated UTXO set: the only permitted difference is rows the spendable list deliberately filters (sub-threshold dust and the 600-sat boundary rows). An output the node reports as spent must not contribute to the balance.

Do **not** satisfy R1 by weakening `/utxos` validation. The 2026-11-21 incident (alias redirection emptying `/utxos` and producing wallet "Insufficient balance") established that alias lookups must stay downgrade-style, never redirect-style; that lesson must survive this fix.

### R2 — Repair this address

Bring `1ETKK8KTo9toxqv5CEiyRDNhBdSxwXRffH` to the reconciled state. The repair must be data-level and idempotent, and must not require a full reindex unless that is the only safe option.

### R3 — Provide a deterministic way to enumerate the unmatched rows

The repair needs an auditable target list, not a hand-written patch. Provide a command or endpoint that, for a given address, emits every outpoint the index counts as unspent while the node reports it spent, with the spending transaction id and the satoshi value. The enumeration below reproduces the same set from the outside and is the reference for what the tool must output:

1. Walk `wallet-api/v4/mvc/address/tx-list` for the address (flag pagination; 2475 rows, `total` 2475).
2. For each transaction, fetch `GET /mvc/tx/<txid>/raw` and decode inputs and outputs.
3. Collect every output whose script is a standard P2PKH paying `hash160 9393bc99…`.
4. Collect every input's `prevTxid:vout` across the same transactions.
5. The index's spend ledger is `GET /utxos/spend?address=…` (2479 records of the form `outpoint@blockTime@spendTxid`).
6. **Unmatched rows = outputs from step 3 that are spent on chain (step 4) but have no record in step 5.** Their count and satoshi sum must account for the 4-UTXO / 111,497,666-sat gap.

### R4 — Determine the blast radius

Do not assume this address is isolated. Run the existing `tools/check_balance_drift` (and `GET /balance/patrol/status`) across tracked addresses and report how many addresses currently show `/balance` above the node-validated sum beyond the dust bound, with their gaps. `/rich-list` returned HTTP 503 during this investigation, so the ranking could not be used for sampling; the backend has better access to the tracked-address set.

### R5 — Make the divergence observable

A balance that disagrees with the node-validated UTXO set must not be silent. Expose a counter or a per-address flag for "balance exceeds validated UTXO sum beyond the dust bound", and make it visible in `/debug/query-stats` or an equivalent surface, so the next occurrence is caught by monitoring instead of by a wallet user.

### R6 — Keep the public contract stable

`balance-info` and `utxo-list` response shapes, pagination flags and error codes must not change. Clients already depend on the current flag-pagination contract for both endpoints.

---

## 3. Acceptance tests

1. For `1ETKK8KTo9toxqv5CEiyRDNhBdSxwXRffH`: `/balance.confirmed_balance_satoshi` equals the node-validated `/utxos` sum plus the filtered dust, i.e. **95,052,156**, and `confirmed_utxo_count` equals **1664**.
2. The reproduction commands in §4 return the same three numbers as the table in §1, and the unmatched-row enumeration in R3 yields exactly 4 outpoints summing to 111,497,666 sats.
3. `tools/check_balance_drift` reports no drift for this address.
4. No regression for the known hot address `1M1AYMf9GqrNGjzJpCqNDP2hvj6ywPsw1G`, whose `/balance` and `/utxos` must keep their current relationship.
5. `/utxos` behaviour is unchanged: still node-validated, still emitting `X-UTXO-Validation-Truncated` / `-Checked` / `-Skipped` when the per-request budget is exceeded.
6. The repair is idempotent: running it twice leaves the same numbers and does not double-count.

---

## 4. Reproduction commands (read-only)

```bash
A=1ETKK8KTo9toxqv5CEiyRDNhBdSxwXRffH
B=http://47.239.239.128:8085          # higun MVC API
W=https://www.metalet.space/wallet-api

# 1) balance view (claims 206549822 / 1668)
curl -s "$B/balance?address=$A"

# 2) node-validated UTXO set (2 rows, 95048697)
curl -s -D- "$B/utxos?address=$A"

# 3) index spend ledger (2479 records)
curl -s "$B/utxos/spend?address=$A"

# 4) same figures through the public wallet API
curl -s "$W/v4/mvc/address/balance-info?net=livenet&address=$A"
curl -s "$W/v4/mvc/address/utxo-list?net=livenet&address=$A"

# 5) per-transaction detail used for the reconstruction
curl -s "$B/tx/<txid>"
curl -s "$B/mvc/tx/<txid>/raw"
```

The `tx-list` walk for step 5 is `$W/v4/mvc/address/tx-list?net=livenet&address=$A`, paged with the row `flag`; `total` is 2475.

---

## 5. Out of scope

- IDBots client changes (read-path retry, and replacing the transaction-history arbitration that currently reads the same index).
- `metalet-service` changes: it is a thin gRPC passthrough for `balance-info`, `utxo-list` and `tx-list`, so no change is expected there unless the backend decides otherwise.
- Any change to the MVC node, the FT/NFT indexers, or the orderbook index.
