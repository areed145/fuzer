# Databricks oil & gas data model

Fuzer's register can be read as the [Databricks oil & gas industry data model](https://github.com/databricks-industry-solutions/lakehouse-industry-data-models/tree/main/data-models/oil_gas)
(v1, the Minimum Viable Model: 17 domains, 246 tables). The profile in
`src/fuzer/standards/databricks_oil_gas.yaml` says which of the model's tables the register fills, from which entity
kind, which golden field goes in which column, and which path of links gives each foreign key. Every kind is either
mapped to a table or listed with the reason the model has nothing for it.

- `fuzer lakehouse check` (and `GET /ontology/lakehouse`) reports, per table, its rows, how many of the model's columns
  the profile fills, the share of rows with a value in each mapped column and with each foreign key found; each kind's
  table or why it has none; and, per case type, how many cases are about an entity the model has a table for.
- `fuzer lakehouse export --out DIR` writes one `<table>.csv` per table for a Databricks job to load. Each row's
  `<table>_id` is the Fuzer ID, so rows trace back to the register and the foreign keys between files join. Columns the
  profile doesn't name are left out and load as null.
- `python scripts/check_databricks_profile.py <checkout>` checks every table, column, width and foreign key in the
  profile against a checkout of the model. The model's files are not copied into Fuzer: their licence covers use with
  Databricks services, so the check runs against a checkout rather than in CI.

## How the register fits (Ocant demo data, synthetic)

Measured on the Ocant seed bundle after ingest and rebuild (`tests/graph/test_lakehouse.py` builds the same register).
6,726 of 11,115 entities (61%) land in a model table; the profile fills 144 of the 892 columns those 18 tables have.

| Table | From kind | Fit | Rows | Columns filled | Lowest fill | Foreign keys found |
|---|---|---|---|---|---|---|
| `production_facility` | facility | exact | 3 | 7 of 48 | 33% | |
| `asset` | facility, area, tag, well, pipeline, pipeline segment | partial | 808 | 8 of 38 | 26% | parent 92% |
| `asset_facility` | area | partial | 31 | 7 of 51 | 97% | asset 100% |
| `production_well` | well | exact | 180 | 6 of 61 | 98% | |
| `well_asset` | well | exact | 180 | 8 of 57 | 98% | asset 100%, asset facility 100% |
| `pipeline_segment` | pipeline, pipeline segment | partial | 61 | 9 of 53 | 100% | asset 100% |
| `equipment` | equipment | partial | 248 | 6 of 52 | 1% | asset 92% |
| `work_order` | work order | exact | 320 | 12 of 57 | 88% | equipment 100%, asset 100% |
| `failure_report` | notification | partial | 157 | 11 of 51 | 100% | equipment 98%, asset 100%, work order 83% |
| `preventive_maintenance_plan` | maintenance plan | exact | 96 | 9 of 48 | 100% | equipment 100% |
| `downtime_event` | downtime | exact | 34 | 13 of 56 | 100% | well 59%, facility 41%, equipment 29% |
| `daily_production` | production day | exact | 730 | 7 of 55 | 100% | facility 100% |
| `well_test` | well test | partial | 4,176 | 7 of 46 | 100% | well 100% |
| `permit_to_work` | permit to work | exact | 77 | 8 of 53 | 100% | equipment 42% |
| `process_safety_event` | incident | partial | 11 | 7 of 55 | 100% | equipment 100% |
| `material_master` | material | exact | 57 | 6 of 40 | 100% | |
| `po_line_item` | purchase order | partial | 12 | 6 of 41 | 100% | material 100% |
| `customer_term_contract` | contract | exact | 0 | 7 of 30 | | |

## Where the model and Fuzer differ

- **Tags and equipment.** The model has one `asset` with a `tag` and a `serial_number`, and `equipment` with a `tag`
  column. Fuzer keeps the position (tag) and the item installed there (equipment) apart, joined by a dated
  `installed_at`; the export gives equipment the asset of the tag it is at now, and swap history is lost.
- **Classes and models are text.** The model has no equipment class or make-and-model table, so ISO 14224 classes and
  the failure history that rolls up through them flatten to text columns.
- **Incidents mean different things.** The model's `incident` is an HSE incident (injuries, recordables). A Fuzer
  incident is an operational upset grouped from downtime, notifications and logged events; the nearest table is
  `process_safety_event`.
- **Well tests.** The model's `well_test` is a pressure-transient test; Fuzer's is the routine production test the IOC
  allocates on. Water cut has no column.
- **What an IOC works from is not in the model.** Operator logs, historian points, alarms and process events,
  safeguards and bypasses, isolations, operator rounds, condition monitoring, documents, management of change, the
  flow and gas lift network and crews have no table (4,389 Ocant entities, led by 2,431 log entries and 1,134 time
  series). Neither do cases: the model is an analytics model of records, with `work_order` its only unit of work. What
  the check can say is whether a case is about an entity the model holds, so it could be filed against that row.
- **The model's operations tables Fuzer has no kind for**: separators and meter stations (tags of their class in
  Fuzer), fields, artificial lift installations, flare events, injection records and pressure surveys (measurements in
  Fuzer), inspection events, HSE incidents and corrective actions, emission sources and delivery points.
