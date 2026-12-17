# Data model and ontology

The entity kinds, how they link and the tables that hold them.

## The ontology is data (#241)

Entity kinds and link types are declared in the database (`ontology_kind`, `ontology_relation`), not only
implied by what the mappings happen to produce. Fuzer ships its model in `src/fuzer/core/ontology.yaml`
(status `core`), seeded whenever the schema is applied; a person's edit to a core kind or link type is kept
over a later change to the file. A project adds its own (`custom`), and a kind made while writing a mapping,
before anyone has described it, is a `draft`.

Each kind has a label, description, group and colour; each link type a label, description, view, whether it
is dated, and the kinds allowed at each end (none listed means any). `GET /ontology` returns the register's
kinds and links next to what is declared, and what needs a definition: kinds and link types nobody declared,
and links between kinds their link type doesn't allow. Every change is kept in `ontology_audit` with who and
why. Renaming a custom kind rewrites the register (Fuzer IDs stay) and gives each mapping that makes it a new
approved version; core kinds are used by name in the code and are renamed in a release.

![The Ontology page: every kind and link type, sized by how many are loaded](assets/screens/ontology.png){ loading=lazy }
*Explore → Ontology on the Ocant demo. **Kinds & link types** is where the model is edited.*

## Tags are not equipment
A **tag** (functional location, e.g. `20-P-1001B`) is a position in the process.
**Equipment** is the physical item installed there (the pump with serial
`SN40123`). Pumps get swapped; the tag stays. Fuzer keeps them as separate
entities joined by an `installed_at` edge with dates. Mixing these up is the
most common cause of bad merges.

## Equipment classes and models (ISO 14224, CFIHOS)
`standards/iso14224.yaml` holds the ISO 14224 categories, equipment classes and
types, each with its CFIHOS class name (CFIHOS IDs to be filled from the RDL).
The asset pack's `classification` rules map local signals onto it: ISA function
letters, PI AF templates and description words to a class or type, plus
manufacturer spellings to one name. Packs can add classes (e.g. fired heaters
downstream) or point at another taxonomy file, without code changes.

After golden values are chosen, each tag is `classified_as` a class; equipment
takes the class of the position it's installed at and is an `instance_of` an
`equipment_model` (manufacturer + model), which `is_a` class. Facility, area,
tag and equipment carry their ISO 14224 taxonomy level and ISA-95 level. Models
and classes are where manuals, procedures and failure history attach.

Entity pages and agent tools return at most 100 (50 for agents) links per
relationship with the true total, so hubs like "Pumps" stay fast; members of a
class (including subtypes) or a model are listed with paging.

## Maintenance history (ISO 14224 reliability codes)
SAP PM notifications and work orders become `notification` and `work_order`
entities that `concerns` the equipment (by SAP equipment number) and the tag;
work orders link `for_notification`. The standards file holds ISO 14224 failure
modes, failure mechanisms, failure causes and maintenance activities; the pack's
`maintenance_codes` is the fallback for site catalogs loaded as reference datasets.
A notification on
a tag within 3 days of a logged event on that tag is linked `related_to` it (one
set-based statement). Failure history rolls up from a tag or piece of equipment
to every instance of its model and every member of its class.

## Downtime and daily reports (Energy Components)
EC downtime / deferment records become `downtime` entities that `affects` a well
or the facility and are `caused_by` the tags named in their comment (rules, then
Claude), with duration and lost oil / gas. Loaded EC reason-code datasets take
precedence over the pack's default names and categories; a record whose comment names equipment but whose reason is in
another category is flagged (`reason_check`, a Dagster check, a list in the UI).
Lost oil is ranked by causing tag, by the class of the causing equipment and by
reason. DAY001 daily reports become `production_day` entities with their figures,
`reports_on` the facility and `mentions` what their comments name. Claude's text
reader covers operator logs, daily report comments and downtime comments, each
cached per record.

## Project schedules

A schedule export (Primavera P6, MS Project) lands as `activity` entities: a project is a top-level activity
and the rest are `part_of` their parent. Each activity is `located_at` the tag, area, facility or well it is
planned on (the location column, read as a FLOC) and `executes` its SAP work order when it names one. The
built-in `p6` source reads `p6_activities.csv` this way (`mappings/p6_activity.yaml`; the Ocant data carries one),
and a schedule kept elsewhere is mapped from the Sources page (`tests/sources/test_schedule_activities.py` has a
complete mapping). After each register build, and at every deploy, each project with activities under it becomes a
schedule on Plan (`ops/schedule.py: sync_activities`).

## Business plan

A business plan export lands as `plan_line` entities, each `located_at` the facility or area it plans work on, with
its plan, program, work kind, period and the hours and cost it estimates. The built-in `business_plan` source reads
`business_plan_lines.csv` this way (`mappings/business_plan_line.yaml`; the demo data carries one, written by
`fakeplant business-plan` from the folder's SAP exports). After each register build each line is an intent line
under its program and plan containers, matched to the cases whose jobs are on that plant in its period
(`ops/business_plan.py: sync`), and Plan against actual reads it. Without any line, plan against actual is unknown
("no business plan loaded"), never 0.

## Customers and contracts

A customer and contract register lands as `contract` entities, each `delivers_at` the delivery point (a meter or a
tank's tag) it receives or delivers at, with its customer (a shipper, a utility), what it buys, its daily volume
(bbl/d), its rate ($/bbl) and the dates it runs. The built-in `contracts` source reads `customer_contracts.csv` this
way (`mappings/customer_contract.yaml`; Harrier's data carries one). An outage on the plan hits a contract whose
delivery point it takes down, or leaves with no feed on the flow network, while the contract runs
(`ops/outages.py`). A site that exports none has outages that hit no customer.

## Incidents
Logged events (`involves`), downtime (`caused_by`) and notifications (`concerns`)
are signals on a tag; instrument tags roll up to the equipment tag they're
`part_of`. Signals on a unit within 3 days of each other form a group, and a
group with downtime or at least two kinds of signal becomes an `incident`
(`about` the unit, `includes` each signal) with lost oil, failure modes and
event types. Similar past incidents come from the same unit or class, ranked by
shared failure modes and event types. Teams threads will join as another
signal kind.

## Documents
An EDMS-style export (manifest + files) is read into one `document` entity per
revision (number, revision, type, status, effective date) and one
`document_section` per section (heading, page, text), split on Markdown headings
or numbered PDF headings with page numbers kept; PDFs without a text layer are
flagged for OCR. Revisions link `supersedes`. EDMS metadata gives the first
links: an OEM manual `applies_to` its equipment model (manufacturer spellings
folded as for equipment), a procedure to its class, a guide to the tags it
references; sections `mentions` the tags in their text. A SharePoint / EDMS
connector replaces the folder later.

## Gas lift network
Energy Components network edges carry a `service`. Lift gas edges become `lift_gas_to` links, separate
from production `flows_to`, so a production trace never wanders into the lift gas system. The mapping
language's `when` / `unless` can test a column's value for this. Network nodes with a `site` are
`located_at` it (a jacket's production and gas lift manifolds sit on the jacket).
- **What each edge carries** (P2.7, #205, `graph/products.py`). Every `flows_to` and `lift_gas_to` edge has
  `props.product` (gas, liquid, multiphase, water or lift_gas) and `props.product_basis`, re-worked after every
  rebuild. A source's `service` is taken as it says. Otherwise the product is worked out from the nodes' process
  types: what leaves a well is what the well makes, what feeds a compressor or flare is gas and a tank or pump is
  liquid, a manifold, header, meter, compressor, tank or sales point passes its product on both ways, and a
  separator fed only gas puts out gas while one whose outlets are all liquid takes liquid in. A separator outlet
  nothing explains is left without a product instead of guessed (seven edges on Ocant, none on Kestrel). The link
  types stay apart; a traversal that follows a product across separators is later work.
- **Ocant's layout.** GGCP compression feeds the GGCP lift gas header, which feeds the ST1 and ST2
  headers and NWP. Each jacket belongs to its nearest hub. It is piped through a neighbouring jacket
  when that saves a lot of pipe, so its lift gas and oil pass through that jacket's manifolds. Each gas
  lift manifold feeds its jacket's gas lifted wells. Well tests follow a gas lift performance curve
  per well, so each well's response to lift gas can be measured.
- **What sees it.** `trace_flow(network="lift_gas")` and the Network page's Gas lift view.
  `gas_lift_network` (operations.py, MCP) gives:
  - per header: jackets, wells, lift gas and oil
  - per well: supply path, oil per lift gas, and response to more gas (slope of rate on injection,
    decline removed)
  - least and most responsive wells, and wells lifting mostly water
- **Agents.** The `gas-lift` skill explains the method; the troubleshooting
  skill traces a dead well's lift gas supply.

## Data model (Postgres)

| Table | What it holds |
|---|---|
| `source_system`, `source_connection`, `source_dataset` | The source catalog: systems of record, how to reach them, each dataset and its load state ([sources](sources.md)) |
| `mapping_version` | What each source table's columns mean, versioned; the latest approved one is in use |
| `source_run`, `source_profile`, `source_check`, `source_check_result` | Load history, a profile per load, data-quality checks and their results |
| `source_match_stat`, `source_rule`, `source_audit` | Per-source coverage and match statistics after rebuilds; survivorship and match rules; every catalog change |
| `source_record` | Raw records as received (JSON; a system's number and date formats read), keyed by source + type + key |
| `source_record_history` | Previous versions of changed or removed source records |
| `entity` | One row per Fuzer ID, with kind and `merged_into` |
| `crosswalk` | Source record → Fuzer ID, with how it was matched |
| `entity_key` | Canonical keys (tag key, serial, well key) → Fuzer ID |
| `assertion` | Reviewer choices (per-source values are re-derived from records on demand) |
| `golden` | The chosen value per entity and field, and why |
| `edge` | Typed links with dates, sources and confidence |
| `measurement` | Landed readings (well tests, lab results, wall thickness) on the entity they were taken on, in stored units |
| `point_limit` | Alarm limits and IOWs per PI point, dated, from their source record, in stored units |
| `point_normal` | Normal ranges learned per point and operating mode of its unit |
| `excursion` | Times a point was outside a limit while its unit ran, and any work item opened for them |
| `review_item` | Open/decided match and conflict questions |
| `pinned_link` | Reviewer must-link / cannot-link decisions |
| `id_event` | Mint / merge / split history |

The register can also be read as the Databricks oil & gas industry data model: [Databricks oil & gas data model](lakehouse.md).
