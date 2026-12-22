# Idan 2000 (עידן 2000)

Toy store chain in Israel — task #130. BI chat agent + Aspect Intelligence, built to the bigud / hypertoy pattern (single crew, stateless per message, one tool `fetch_idan2000_data` running the NL→SQL→answer pipeline).

- **Slug / schema / chat URL:** `idan2000` — `/idan2000` on the client, schema `idan2000` in the data DB (same Cloud SQL instance as zer4u, hypertoy, bigud …).
- **Stores:** 35, under two brands — עידן 2000 and כפר השעשועים (`stores.store_group`).
- **Source:** the client's Qlik model ראשי, delivered as CSV in a Drive sub-folder "עידן 2000 - מודל ראשי - קבצי CSV". Drive → GCS (`idan2000/`, passthrough) → Postgres.

## Data (profiled 2026-12-21)

| File | Table | Rows | Notes |
|---|---|---|---|
| `Mechirot_CSV.csv` (1.28 GB) | `sales` | 8.76M | One row per receipt line, 2021-01-01 → now. Returns are negative-quantity lines (293K), so SUM is net. One row dated 2042-04-24 is deleted at Phase 2. |
| `Pritim_CSV.csv` | `products` | 166,584 | Code and name only — **no category, brand, department or supplier**. |
| `Sapakim_CSV.csv` | `suppliers` | 320 | Supplier is on only ~38% of sales lines. |
| `Zachyanim_CSV.csv` | `stores` | 35 | `store_key` = `<franchise code>~<name>`; two names occur under two keys. |
| `Dates_CSV.csv` | `calendar` | 2,152 | Runs to 2042; future days deleted at Phase 2. |

Not loaded: `Medadim`, `Memadim` (Qlik dashboard metadata), `Dates_Comparison` (comparison calendar).

Materialized views (Phase 2): `mv_sales_daily`, `mv_sales_daily_store`, `mv_sales_daily_item`, `mv_sales_daily_supplier`, `mv_sales_hourly` — same measure columns on all.

## What the data does NOT contain

Inventory / stock, targets, purchase orders, item categories or brands, customer identities or a loyalty club. The SQL rules (`services/schema-rules/idan2000.rules.js`) and the crew guidance tell the agent to say so instead of inventing columns.

## Import window

All history (`idan2000_import_months` = 0). A window is counted back from the file's latest date, which the 2042 row would push into the future.

## Go-live steps (as for bigud)

1. Deploy server code (cherry-pick onto the live deploy branch, not master) and the client.
2. `node scripts/seed-idan2000-agent.js` (proxy on 5432) — inserts the `agents` row.
3. Data Loader → Configuration: `idan2000_drive_folder_id` (the CSV sub-folder), `idan2000_gcs_folder` = `idan2000/`, `idan2000_import_months` = 0, `idan2000_reload_enabled` on; schedule.
4. Drive sync, then Phase 1 / Phase 2 (run by Kosta, not via API).
5. Enable the Intelligence dataset (admin API); verify chat + Intelligence.

## Open questions for the client

1. Customer column: real customer names anywhere? (328 distinct values, almost all generic labels or the chain's own stores.)
2. Item categories: will a file with categories follow?
3. The Google Sheet "זכיינים וריפון": what is it for?
4. A few items have negative profit on positive revenue (e.g. item code 3, "תיקוני אופניים") — services or cost anomalies?
