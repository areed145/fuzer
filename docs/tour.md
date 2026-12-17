# A tour of the app

What each part of the web UI is for, shown on the Ocant demo. The screenshots were taken in December 2026 from the
live demo deployment, signed in as the view-only demo account, on a desktop (1440 by 900), an iPad and a phone.
Ocant is a fictional field and its data is synthetic; its sample crew works the queue on today's clock, so the work
on the screens is live, and the people are not real.

The menu holds nine destinations, in this order: **Tower**, **Work**, **Plan**, **Explore**, **Ops IQ**,
**Reports**, **Sources**, **Jobs** and **Settings**. On a desktop or iPad they are a grid of tiles in the panel at
the top left, and each opens a row of tabs for its pages. On a phone the bottom bar keeps Tower, Work, Explore and
Reports in thumb reach and **Menu** opens the rest. **Search or ask Ops IQ**, under the logo (the round button at the
top left on a phone, or press `/`), is app search: one box for pages, their tabs and records, and a question typed
there is sent to Ops IQ. The foot of the panel names the facility.

```mermaid
flowchart TB
  home["Tower<br><small>the field map and<br>what needs you</small>"]
  home --> work["Work<br><small>My work, List,<br>Board, Master data</small>"]
  home --> plan["Plan<br><small>Plan, Portfolio, Schedules,<br>Resources, Logistics</small>"]
  home --> explore["Explore<br><small>Browse, entity pages<br>with Map, 3D, Connections</small>"]
  home --> iq["Ops IQ<br><small>Ops IQ, Skills,<br>Knowledge, Evals</small>"]
  home --> reports["Reports<br><small>Reports, Downtime, Incidents,<br>Metrics, Regulatory,<br>Lessons learned, Studies</small>"]
  home --> sources["Sources<br><small>Sources, Ontology</small>"]
  home --> jobs["Jobs"]
  home --> settings["Settings<br><small>Application settings, Users,<br>Routing, Workflows</small>"]
  work <-.->|"plan for a day,<br>planned work holds back findings"| plan
  work -.->|"the asset a case is about"| explore
  reports -.->|"draft work"| work
  sources -.->|"loads and rebuilds"| explore
```

[Where work goes](work-map.md) follows a piece of work through these pages from the system that raised it to its
close. The [guides by role](guides/index.md) do each role's jobs step by step.

## Tower

**Tower** is the first page: the field map takes the whole screen, and everything else floats over it.

- **The figures** across the top: To dispatch, With the field, Back from the field, Open work and Steps late, each a
  link to the List showing the same number. Tap the strip to open the **map layers** under it: **Open work**,
  **Crews**, **Incidents**, **Network** and **Charts**, then which places to show (**All open**, **High**,
  **Overdue**, **Unassigned**).
- **Open work** is drawn at the places it is about, a circle per place sized by how much is open and coloured by
  its most urgent band; a clock marks overdue work. Places that would overlap at this zoom are drawn as one, led by
  the most urgent. Purple diamonds are recorded incidents, and triangles are crews.
- **Needs you**, on the right (a sheet at the foot on a phone), is My work: what waits on you, most urgent first.
  The pin on a row rings the place it is about on the map.
- Choosing a place opens it at the top of Needs you: its open, overdue and unassigned counts, its most urgent work,
  **Open in All work** (the List filtered to it) and its **Asset page**.
- The buttons on the map's right switch the basemap (map or satellite), fit **All** the work in view, find your
  location, go full screen and zoom.

Register housekeeping for the data steward is counted, not placed, since it is nowhere to send anyone. With an empty
register, Tower points to the Sources setup wizard instead.

![Tower: open work at the places it is about, the figures over it and Needs you beside it](assets/screens/home.png){ loading=lazy }

=== "A place chosen"

    ![Ocant Satellite 1 chosen on the map: its counts and most urgent work at the top of Needs you](assets/screens/guides/tower-place-desktop.png){ loading=lazy }

=== "Charts layer"

    ![The Charts layer: production efficiency and the system bottleneck over the map](assets/screens/guides/tower-charts-desktop.png){ loading=lazy }

=== "iPad"

    ![Tower on an iPad](assets/screens/guides/ioc-home-ipad.png){ loading=lazy }

=== "Phone"

    ![Tower on a phone, layers folded](assets/screens/guides/ioc-home-phone.png){ loading=lazy width="300" }
    ![Map layers open](assets/screens/guides/tower-layers-phone.png){ loading=lazy width="300" }
    ![Needs you pulled up](assets/screens/guides/tower-needs-you-phone.png){ loading=lazy width="300" }

On a phone the figures fold to one row so the map has the room; tap them for the layers. Needs you waits folded at
the foot of the map: pull it up, or tap its header.

## Work

**Work > List** (titled **All work**) is the IOC's one list, one row per event however many systems reported it. Its presets follow work
through its life: **All open work**, **To dispatch**, **Back from the field**, **Overdue** and **Data questions**,
and the same picker opens **My work**, **Shift handover**, **Team workload** and **How the work is running** (how
fast work is triaged and closed, what each detector's cases turned out to be, and rounds done and missed per shift).
One filter bar (kind of work, stage, holder, team, source, place, words) is shared by the List and the **Board** and
kept in the link. **Plan > Backlog by value** ranks everything outstanding by what it is worth.

![All work: everything open, one row per event](assets/screens/all-work.png){ loading=lazy }

A row's title opens its **case**: what it is waiting on and who holds it, what each source found, the asset's
trend with the event marked, the alarms and log entries around the event, how the case was routed, and its
history.

![A case: what it waits on, what was found, and the asset's trend](assets/screens/case.png){ loading=lazy }

**Work > My work** is what waits on you: jobs the IOC sent you, steps assigned to you, what is unclaimed in your roles'
queues, this shift's rounds and planned work you are booked on. A field operator reports **On site**, **Done** or
**Could not do** from a job's card here. A step opens as a page with its form, its evidence and the case history.

![My work for the ops lead](assets/screens/my-work.png){ loading=lazy }

![A step: triage of an upset the detectors found](assets/screens/task.png){ loading=lazy }

**Settings > Workflows** lists each BPMN workflow with its health, and opens Overview, Running, Model, Monitor and SLAs &
routing. Task forms are edited here too.

![Workflows: each workflow with its health](assets/screens/workflows.png){ loading=lazy }

**Work > Master data** holds the register's questions for a person: possible matches, conflicting values, schema changes,
held loads, references on open work that matched nothing, and gaps. Each answer is kept and applied on every
rebuild.

![Master data: the register's questions](assets/screens/master-data.png){ loading=lazy }

## Plan

**Plan** puts every planned activity from every source on one timeline by area: SAP work orders and maintenance
plans, inspections, turnaround and project schedules, and work the IOC chose to plan for a day. Flags mark a clash,
a chance to bundle a job into a shutdown, and parts that are short.

![Plan: one timeline by area](assets/screens/plan.png){ loading=lazy }

**Portfolio** is every level work is grouped at, from the business plan down to a package, as one tree.
**Logistics** reads the plan day by day: each crew's jobs, the seats and beds they take, the cranes, vessels and deck
space booked, and the parts to send. **Schedules** lists the turnarounds, projects and campaigns, including the ones a planning system such as
Primavera P6 delivers. Each opens as a Gantt board with its logic and critical path, and the other planned work in
its span underneath. **Resources** sets every shared resource's demand against its capacity, day by day.

![A schedule as a Gantt board, with the other planned work in its span](assets/screens/schedule.png){ loading=lazy }

![Resources: demand against capacity](assets/screens/guides/resources-desktop.png){ loading=lazy }

## Explore

**Explore** (Browse) searches tags, wells, PI points, serials and descriptions, with counts per kind. Every result opens an
**asset page**: its status now, the work open on it, the golden value of each field with the system it came from
(**why?** traces it to the record, mapping version and rule), its trends, documents and drawings, and where it
sits in the flow.

![The asset page for compressor 20-K-2300A](assets/screens/entity.png){ loading=lazy }

![The Timeline tab on well OK-J12-02: its readings over time, grouped by measure](assets/screens/well-measurements.png){ loading=lazy }

Explore has one page in the menu; the plant-wide views open from an entity's tabs and from links, and keep their
own addresses. **Map** (`#/map`) shows located wells, platforms and pipelines, with a chip per pipeline service to
show or hide it. **Network** (`#/network`) shows Energy Components allocation, gas lift and P&ID piping as of a date.
**3D** (`#/3d`) draws a facility or an area as generic shapes (vessels as cylinders, machines as
blocks, jackets on lattice frames) with the links as pipe runs. It is a schematic laid out from flow order, not a
model of the plant. Shapes are coloured by open work, alarms sounding and downtime; a picked item lights its path
upstream or downstream, and "If this trips" estimates what goes down with it and the production at risk. Where a
device cannot draw 3D, the same scene is drawn flat. **Find** picks an entity by name; the panel beside the drawing
then opens its page, graphs from it, and lights **Upstream**, **Downstream** or **If this trips**.

![Network: allocation and piping as of a date](assets/screens/network.png){ loading=lazy }

=== "Map"

    ![Map: located wells, platforms and pipelines, a chip per service](assets/screens/guides/map-desktop.png){ loading=lazy }

=== "Map on a phone"

    ![The map on a phone](assets/screens/guides/map-phone.png){ loading=lazy width="390" }

=== "3D"

    ![3D: the gas gathering and compression platform drawn as a schematic, coloured by status](assets/screens/scene-3d.png){ loading=lazy }

=== "3D, one picked"

    ![3D with compressor 20-K-2300A picked: Open, Graph from here, Upstream, Downstream, If this trips](assets/screens/guides/3d-picked-desktop.png){ loading=lazy }

=== "3D on iPad"

    ![3D on an iPad](assets/screens/guides/3d-ipad.png){ loading=lazy }

=== "3D on a phone"

    ![3D on a phone, the pickers behind Options](assets/screens/guides/3d-phone.png){ loading=lazy width="390" }

## Ops IQ and Reports

**Downtime** ranks lost production by equipment, class and reason. **Incidents** groups downtime records, log
events and notifications on the same plant within a few days into one upset.

![Downtime ranked by equipment, class and reason](assets/screens/downtime.png){ loading=lazy }

![Incidents, newest first](assets/screens/incidents.png){ loading=lazy }

**Ops IQ**, its own destination, is the operations agent: suggested questions per domain, the specialists and what
they cannot do, and a prompt. Beside it, **Skills** are the procedures its specialists follow, **Knowledge** the
facts, lessons and skill drafts waiting for a person, and **Evals** how well it answers. It answers only from loaded evidence, cites every fact and never gives operating instructions. It needs
an AI provider configured by the owner, and each question is a deliberate, metered call.

![The Ops IQ page](assets/screens/ask.png){ loading=lazy }

**Reports** lists the report packs for each audience (Data health, Daily operations, Plan against actual,
Production and deferment, Safety and integrity, Work and dispatch), and **My reports** keeps your own copies.
**Daily operations** opens on the last production day: its figures, then the day's narrative, fixed sections built
from the day's records, every line citing them, with checks for uncited lines and numbers that are not in the facts,
and Publish or Send back in its header. Regulatory reports are reviewed on **Regulatory**. **Metrics** lists every KPI, defined once, with its value now and its drill-down. **Lessons
learned** and **Studies** keep what closed cases and deeper analyses found.

![The daily report for a production day](assets/screens/daily-report.png){ loading=lazy }

![Metrics: each KPI defined once](assets/screens/metrics.png){ loading=lazy }

## Sources, Jobs and Settings

**Sources** owns connecting, testing, loading and recovering source data: every dataset with its health, last run,
owner and schedule, and **+ Add a source** ([walkthrough](extend.md#from-the-ui)). **Ontology**, beside it, shows
the data model the sources map onto, with circles sized by how many entities of each kind are loaded.

![The Sources page](assets/screens/sources.png){ loading=lazy }

![The Ontology graph](assets/screens/ontology.png){ loading=lazy }

**Jobs** shows each scheduled job's schedule or sensor, recent runs and data checks, read from Dagster.

![Jobs: each scheduled job and its recent runs](assets/screens/jobs.png){ loading=lazy }

**Settings** holds your appearance preference (saved in your browser) and the application configuration, with
**Detection** for switching and tuning each detector. **Users** is where owners approve accounts and assign
workflow roles. **Routing** shows the routing table and dry-runs an intake.

![Settings > Detection: every detector, what it needs and what it raised](assets/screens/detection.png){ loading=lazy }

![Settings > Routing: the routing table](assets/screens/routing.png){ loading=lazy }

## The guided introduction

The guided tour and the Ocant investigation are no longer in the menu. They still open at `#/demo` and
`#/investigate/ocant`: a five-step introduction, and one train B compressor issue followed from the asset to its
source records and a cited finding. Neither generates data, calls a model or changes work when a page loads.

![The Ocant investigation, step 1 of 4](assets/screens/investigation.png){ loading=lazy }
