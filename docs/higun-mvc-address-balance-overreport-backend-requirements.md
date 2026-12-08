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

### The four unmatched rows, identified

Comparing the chain-side spend set (decoded inputs of all 2475 address transactions) against the index spend ledger `GET /utxos/spend?address=…` (2479 records) yields exactly **four** outputs that are spent on chain but have **no spend record in the index**:

| # | Unspent-per-index outpoint | Sats | Spent by transaction | Index spend record |
| --- | --- | --- | --- | --- |
| 1 | `070eec73fdad83ba2c278fe394dcfaee6db608dccec4bb874886ec09ac9b1d41:2` | 28,076,565 | `be45ff5f99dcdb546ddaf08da22d84e2779e65902fd37412fd1fbd00d9dab936` | MISSING |
| 2 | `3a4694d8d8fb6fd16c1d5b294c202130d2fbc7348ddc5cac2c6e4b542b3d059d:2` | 27,829,517 | `4fc847d26c14881d67742d7bbeed32e3c558e53c8af2c8bd8b7b675164c97105` | MISSING |
| 3 | `207c4eab2dae74a9304287e2465c43e3462eb5be63ddb2920ec1fa0210705d74:2` | 27,807,748 | `eeec6a758c77b8daeb8cd83ac822c044a33b260cc551a359e70ea06991b150d4` | MISSING |
| 4 | `d22d0e1957f6ffd7bbc1466b14698319a5f22deafbbd8a604b5c482d8f316033:2` | 27,783,836 | `df1cf078a1cb772433a1054623b61e5b8e51f1998704f866c728f8d0f7b6e2f8` | MISSING |
| | **total** | **111,497,666** | | |

The reconciliation is exact:

```
chain-truth unspent   95,052,156 sats / 1664 utxos
+ unmatched rows     111,497,666 sats /    4 utxos
= index /balance     206,549,822 sats / 1668 utxos
```

There is **no error in the opposite direction**: zero outputs carry an index spend record while being unspent on chain.

### Observed pattern (evidence, not a concluded cause)

- All four unmatched outpoints sit at **output index 2** of their creating transaction, and all four creating transactions are **MVC version-10** transactions (raw version bytes `0a000000`) that expose a `legacyTxid` different from the indexed txid.
- All four **spending** transactions are also version-10 with a distinct `legacyTxid`, are mined (12,367–13,811 confirmations), and **do appear in the address's `tx-list`** — the index knows these transactions — yet they have no record in the spend ledger.
- Each spending transaction is a self-transfer: it spends our vout-2 output and pays this same address again at vout 2 with a near-identical amount, plus a 1-sat output at vout 0.

This is consistent with the version-10 txid-alias class already recorded in `servers/higun.md` (2026-11-20 / 2026-11-21), but **the backend must confirm the actual mechanism** — whether the spend key failed to match the income key, whether the spend ingest was skipped, or something else — as part of the fix.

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

The repair needs an auditable target list, not a hand-written patch. For this address the four targets are already enumerated in §1. Provide a command or endpoint that, for **any** address, emits every outpoint the index counts as unspent while the node reports it spent, with the spending transaction id and the satoshi value. The enumeration below reproduces the same set from the outside and is the reference for what the tool must output:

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
2. The reproduction commands in §4 return the same three numbers as the table in §1, and the R3 enumeration reproduces exactly the four outpoints listed in §1, summing to 111,497,666 sats, with no rows in the opposite direction.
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
