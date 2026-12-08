# ביגוד (Bigud) — BI agent, main model

Task #118. ביגוד is a clothing retail chain (~55 stores). Reut delivered three
Qlik models — ראשי (main), מועדון (club), פיננסי (finance) — and each becomes its
own agent. This is the first one, ראשי. Club comes after it (Reut uploads the
club files later); finance after that.

Built to the hypertoy / thestock pattern: one crew, one tool
(`fetch_bigud_data`) running the NL → SQL → answer pipeline, a two-phase
zero-downtime reloader, MVs for the heavy aggregates.

## Data

| | |
|---|---|
| Drive folder (ראשי) | `1tiR7XIN5JcycvDcs6nhe1iLwMXA58hB6` |
| GCS folder | `aspect-clients-data/bigud/` (Drive sync, passthrough names) |
| Schema | `bigud` on aspect-data-db |
| Import window | `bigud_import_months` = 24 (Reut: "two years back") |

Loaded files (`FILE_TO_TABLE` in `scripts/reload-bigud.js`): Facts → `facts`,
Pritim → `products`, Snifim → `stores`, Machsanim → `warehouses`,
Taarichim → `calendar`, Mivtzaim_Pritim → `item_promotions`. Everything else in
the folder is Qlik metadata/helpers or club data; the reasons are in the
loader's header comment.

`facts` is one wide Qlik table with eight row kinds (sales, inventory snapshot,
item orders, main-warehouse stock, min/max levels, purchase orders, targets,
Qlik link rows) — see `services/schema-rules/bigud.rules.js` RULE 1.

## Privacy

Agreed with Reut 2026-12-08: no personal details. The club-member, birthday and
birthday-coupon files are not loaded and not even transferred by Drive sync
(`skipStems` in `services/drive-to-gcs.service.js`). Facts' two customer-name
columns are dropped at Phase 2 (`scripts/create-bigud-indexes.js`); the
customer code stays.

## Traps (measured, all handled in the rules)

- `warehouses` is a 15 warehouses × 74 stores cross product — never join facts to it.
- Six item codes repeat in `products` — join through `DISTINCT ON (item_code)`.
- `facts.main_warehouse_stock` repeats each item's rows on every store code — never used;
  main-warehouse stock comes from `products.main_warehouse_balance`.
- The club join (505) and renewal (989) fees are sold as items: excluded from item
  rankings, and item 505 is the actual club sign-up count against `club_signup_target`.
- Return lines are negative, so SUM is already net sales.
- The basket is incl. VAT (Reut's Qlik measure "סל ממוצע כולל מעמ"), and store targets are
  compared incl. VAT (86-99% attainment in normal months vs 54-84% ex VAT — to confirm with Reut).
- `stores` has ~70 rows but ~51 stores sell; the rest are head office, closed stores and code-only rows.
- Old targets and calendar rows (2022-2023) come as YYYY-MM-DD; the loader cannot
  parse them and they are deleted at Phase 2.

## Going live

1. Deploy server + client.
2. `node scripts/seed-bigud-agent.js` (agents row).
3. Data Loader → Configuration: `bigud_drive_folder_id`, `bigud_import_months` = 24,
   enable reload, schedule.
4. Drive sync, then Phase 1 + Phase 2 from the admin UI (check DB capacity first:
   two-phase reload keeps the old and new schema side by side).
5. Per-customer LLM keys (`bigud_*_api_key`) when Aspect creates them; until then
   the shared Aspect keys are used.
