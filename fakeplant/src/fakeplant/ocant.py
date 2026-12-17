"""Ocant field demo: the troubleshooting scenario for the South Offshore area of the NMA business unit.

One model of the field drives every source, so they agree with each other:

- Ocant Production Platform (OKA_PP, area 10): separation, oil export to the Escravos terminal.
- Gas gathering and compression platform (OK_GGCP, area 20), bridge-linked to PP: inlet separation,
  three 3-stage trains A/B/C driven by gas turbines, the lift gas header (gas reaches it compressed
  or through the compression bypass 20-XV-3100) and gas export to the Escravos Gas Plant (EGP).
- Satellites OKA_ST1 (30) and OKA_ST2 (40) gathering jacket production to PP.
- New Wells Platform OKA_NWP (50): wellheads on the facility, oil wells and the naturally flowing gas
  producers OK-NWP-G1..G3 that are the lift gas source; NWP can also export gas to EGP.
- Jackets OKJ-01..24 (areas 61-84), 5-10 wellheads each, mostly gas lifted (GL), some naturally
  flowing (NF), each with a gas lift supply meter and ESDV.
- The flare system (ocant_flare.py): PP's and GGCP's relief, blowdown and pressure control valves into the HP flare
  knock-out drum and flare gas meter on GGCP (area 25), the flare boom off GGCP and the alternate flare stack on its
  own jacket OKA_FLJ (area 26), with EC's daily allocation of the flare back to PP and GGCP.

Sources: SAP (FLOCs, equipment, notifications, work orders, materials, BOM), the legacy JDE and Maximo
equipment registers (copies of SAP items to match, see registers.py), PI points and the AF
tree, the EC allocation network, downtime and DAY001 reports, operator logs, P&ID drawings, manuals
and troubleshooting guides, and GIS (facility locations, pipelines and flowlines as GeoJSON).

Planted troubleshooting stories run through all of them (see STORIES): train B second-stage
bearing wear and the lift gas shortfalls its trips cause, train A after-cooler fouling, inlet
separator carryover, hydrates on an NWP gas producer, EGP export curtailment, gas lift valve
failures and an export pump seal leak.
"""

import itertools
import json
import math
import random
import re
from datetime import date, datetime, timedelta
from pathlib import Path

from . import (
    accounts,
    capacity,
    curves,
    docs,
    instruments,
    journal,
    limits,
    measurements,
    messages,
    ocant_flare,
    oilfield,
    pfd,
    pid,
    process,
)
from . import text as messy_text
from .common import (
    ACTIONS,
    CAUSES,
    DAMAGE_TEXT,
    WORK_CENTERS,
    Tag,
    _add_days,
    _add_hours,
    _lead_times,
    _permits,
    _planned_work,
    _purchase_orders,
    _reservations,
    _rounds,
    _spares,
    _work_center,
    _write_csv,
)

FIELD = "OCANT"
AS_OF = "2025-12-31"  # the demo's "today": open work, overdue plans and backlog ages count from here
CENTRE = (4.985, 5.420)  # lon, lat
EGP_AT, TERMINAL_AT = (5.180, 5.585), (5.150, 5.555)

FACILITIES = {  # area -> (code, name, type, (east km, north km) from PP)
    "10": ("OKA_PP", "Ocant Production Platform", "production platform", (0.0, 0.0)),
    "20": ("OK_GGCP", "Ocant Gas Gathering and Compression Platform", "compression platform", (0.08, 0.0)),
    "30": ("OKA_ST1", "Ocant Satellite 1", "satellite platform", (-4.2, 0.6)),
    "40": ("OKA_ST2", "Ocant Satellite 2", "satellite platform", (0.9, -4.4)),
    "50": ("OKA_NWP", "Ocant New Wells Platform", "wellhead platform", (1.4, 1.1)),
}
JACKETS = 24
HUBS = ("10", "30", "40")  # where jackets send oil and get lift gas: PP / GGCP, ST1, ST2
# Jackets were built around a host platform (their position); the hub they are piped to is the nearest.
HOST = {**{j: "10" for j in range(1, 9)}, **{j: "30" for j in range(9, 17)}, **{j: "40" for j in range(17, 25)}}

# area -> (function, loop, suffixes, description, AF template)
EQUIPMENT = {
    "10": [("V", 2001, [""], "HP Production Separator", "Pressure Vessel"),
           ("V", 2002, [""], "LP Production Separator", "Pressure Vessel"),
           ("V", 2003, [""], "Test Separator", "Pressure Vessel"),
           ("E", 3001, [""], "Crude Cooler", "Heat Exchanger"),
           ("V", 2004, [""], "Export Surge Drum", "Pressure Vessel"),
           ("P", 1001, ["A", "B", "C"], "Oil Export Pump", "Centrifugal Pump")],
    "20": [("V", 2001, [""], "GGCP Inlet Separator", "Pressure Vessel"),
           ("V", 2002, [""], "Lift Gas Scrubber", "Pressure Vessel"),
           ("V", 2400, [""], "Glycol Contactor", "Pressure Vessel")],
    "30": [("V", 2001, [""], "ST1 Test Separator", "Pressure Vessel"),
           ("V", 2002, [""], "ST1 Production Separator", "Pressure Vessel")],
    "40": [("V", 2001, [""], "ST2 Test Separator", "Pressure Vessel"),
           ("V", 2002, [""], "ST2 Production Separator", "Pressure Vessel")],
    "50": [("V", 2001, [""], "NWP Production Separator", "Pressure Vessel"),
           ("V", 2002, [""], "NWP Test Separator", "Pressure Vessel")],
}
DRIVER_LOOP = 2000  # the gas turbine on each train (TRAIN's first item)
TRAIN = [  # per train A/B/C on GGCP: 3 stages of scrubber, compressor and after-cooler, one gas turbine
    ("GT", 2000, "Gas Turbine Driver", "Gas Turbine"),
    ("V", 2101, "1st Stage Suction Scrubber", "Pressure Vessel"), ("K", 2100, "1st Stage Compressor", "Compressor"),
    ("E", 2150, "1st Stage After-cooler", "Heat Exchanger"),
    ("V", 2201, "2nd Stage Suction Scrubber", "Pressure Vessel"), ("K", 2200, "2nd Stage Compressor", "Compressor"),
    ("E", 2250, "2nd Stage After-cooler", "Heat Exchanger"),
    ("V", 2301, "3rd Stage Suction Scrubber", "Pressure Vessel"), ("K", 2300, "3rd Stage Compressor", "Compressor"),
    ("E", 2350, "3rd Stage After-cooler", "Heat Exchanger"),
]
INSTRUMENTS = {
    # (function, description, units[, loop offset]): a pump's suction transmitter is the next loop up
    "P": [("PT", "Discharge Pressure", "barg"), ("TT", "Bearing Temperature", "degC"), ("VT", "Vibration", "mm/s"),
          ("FT", "Flow", "m3/h"), ("PT", "Suction Pressure", "barg", 10), ("JT", "Motor Power", "kW")],
    "K": [("PT", "Discharge Pressure", "barg"), ("TT", "Discharge Temperature", "degC"), ("VT", "Vibration", "mm/s"),
          ("FT", "Suction Flow", "Am3/h"), ("ZT", "Anti-Surge Valve Position", "%")],
    "GT": [("ST", "Speed", "rpm"), ("TT", "Exhaust Temperature", "degC"), ("FT", "Fuel Gas Flow", "Sm3/h"),
           ("JT", "Output Power", "kW")],
    "V": [("PT", "Vessel Pressure", "barg"), ("LT", "Liquid Level", "%")],
    "E": [("TT", "Outlet Temperature", "degC")],
}
# Instruments added later (#537 follow-up): the API 670 protection channels and dry gas seal vent on each compressor,
# the lube oil system and the exhaust thermocouples on each gas turbine. Not drawn on the P&IDs (they sit on the
# machine's own vendor drawings), so the sheets stay as they were.
LATER = {
    "K": [("VT", "Shaft Vibration", "um", 5), ("ZT", "Axial Position", "mm", 5),
          ("TT", "Journal Bearing Temperature", "degC", 5), ("TT", "Thrust Bearing Temperature", "degC", 6),
          ("FT", "Seal Gas Primary Vent Flow", "Nm3/h", 5)],
    "GT": [("PT", "Lube Oil Header Pressure", "barg", 5), ("TT", "Lube Oil Supply Temperature", "degC", 5),
           *[("TT", f"Exhaust Thermocouple {n}", "degC", 10 + n) for n in range(1, 7)]],
}
# Single instruments and valves that aren't on an item: area -> (function, loop, description, uom)
LOOSE = {
    "10": [("FT", 3001, "Oil Export Fiscal Meter", "Sm3/d")],
    "20": [("FT", 3001, "EGP Gas Export Meter", "kSm3/d"), ("FT", 3002, "GGCP Lift Gas Header Flow", "kSm3/d"),
           ("PT", 3003, "GGCP Lift Gas Header Pressure", "barg"), ("XV", 3100, "Compression Bypass Valve", "%"),
           ("TT", 3004, "GGCP Ambient Air Temperature", "degC")],
    "30": [("FT", 3001, "ST1 Trunkline Meter", "Sm3/d"), ("FT", 3002, "ST1 Lift Gas Header Flow", "kSm3/d"),
           ("PT", 3003, "ST1 Lift Gas Header Pressure", "barg")],
    "40": [("FT", 3001, "ST2 Trunkline Meter", "Sm3/d"), ("FT", 3002, "ST2 Lift Gas Header Flow", "kSm3/d"),
           ("PT", 3003, "ST2 Lift Gas Header Pressure", "barg")],
    "50": [("FT", 3001, "NWP Gas Export Meter", "kSm3/d"), ("XV", 3100, "NWP EGP Export ESDV", "%")],
}
# The lines into each export meter (the flow network's next node after the plant), by the sheet the meter is on:
# the line list carries them, so the drawn piping reaches the meter Energy Components allocates through.
EXPORT_METER_RUNS = {
    "10-1": [(f"10-P-1001{t}", "10-FT-3001", 12) for t in "ABC"],
    "20-1": [(f"20-E-2350{t}", "20-FT-3001", 16) for t in "ABC"],
    "50-1": [("50-V-2001", "50-FT-3001", 10)],
}
JACKET_ITEMS = [("FT", 3001, "Gas Lift Supply Meter", "kSm3/d"), ("PT", 3002, "Production Header Pressure", "barg"),
                ("XV", 3100, "Jacket ESDV", "%")]
# SAP ABC indicator by function: A safety / production critical, B production impact, C the rest.
ABC = {"K": "A", "GT": "A", "V": "A", "XV": "A", "PSV": "A", "P": "B", "E": "B", "HCV": "B"}
# Production choke models (manufacturer, model): two for oil wells by slot, one for the gas producers.
CHOKES = [("Master Flo", "P2-12"), ("Cameron", "CC30"), ("Mokveld", "MCV-40")]
CHOKE_CURVES = {"P2-12": (12.0, "equal_percentage", 1.5), "CC30": (22.0, "equal_percentage", 2.0),
                "MCV-40": (40.0, "linear", 3.0)}
MAKERS = {"P": ["Flowserve", "Sulzer"], "K": ["Solar Turbines", "Baker Hughes", "Siemens Energy"],
          "GT": ["Solar Turbines"], "V": ["Kanfa", "Sembcorp"], "E": ["Alfa Laval", "Kelvion"]}
MODEL = {"Solar Turbines": {"K": "C40", "GT": "Taurus 60"}, "Baker Hughes": {"K": "BCL-406"},
         "Siemens Energy": {"K": "STC-SV"}}
PI_STYLE = {"10": "OKA_PP.{a}{f}{l}{s}.PV", "20": "OK_GGCP:{a}-{f}-{l}{s}.PV", "30": "{a}{f}{l}{s}.PV",
            "40": "{a}{f}{l}{s}.PV", "50": "OKA_NWP.{a}{f}{l}{s}.PV", "jacket": "{a}{f}{l}{s}.PV"}

DAMAGE = {"P": ["D01", "D02", "D03", "D05"], "K": ["D01", "D04", "D09", "D06"], "GT": ["D03", "D04", "D09"],
          "E": ["D04", "D08"], "V": ["D07", "D08", "D02"], "XV": ["D03", "D08"], "FT": ["D07"], "PT": ["D07"]}
MOTORS = {"P": ("260", "1.15")}  # electric motor drivers: rated kW and service factor (NEMA MG 1), per function
FAILURE_RATE = {"P": 0.8, "K": 1.2, "GT": 0.9, "E": 0.3, "V": 0.2}
# The alarm journal's span (#859): the last four months of the history, to the end of the latest data day (30
# December), so read on a later day (#1085) nothing in it is later than now.
JOURNAL_FROM, JOURNAL_TO = datetime(2025, 9, 1), datetime(2025, 12, 31)
CONSOLES = {"10": "PP", "20": "GGCP", "30": "ST1", "40": "ST2", "50": "NWP"}



def _said(description: str) -> str:
    """A description inside a sentence: lower case, keeping acronyms and numbered names as written (LP, ST1, 2nd)."""
    return " ".join(w if w.isupper() or any(c.isdigit() for c in w) else w.lower() for w in description.split())

def _console(tag: str) -> str:
    """The control room console a DCS tag or well SCADA point is on: plant areas by number, a jacket (area 61 to 84)
    and its wells by the platform that hosts them, NWP's wells on NWP."""
    if m := re.match(r"OK_J(\d\d)_", tag):
        return CONSOLES[HOST[int(m.group(1))]]
    if tag.startswith("OK_NWP"):
        return "NWP"
    if tag[:2].isdigit() and 61 <= int(tag[:2]) <= 60 + JACKETS:
        return CONSOLES[HOST[int(tag[:2]) - 60]]
    return CONSOLES.get(tag[:2], "PP")


def _interface(tag: str) -> str:
    """The PI interface a point comes in on: each jacket's RTU, else its facility's OPC node."""
    if m := re.match(r"OK_J(\d\d)_", tag):
        return f"OK-J{m.group(1)}-RTU"
    return {"OKA_PP": "PP-OPC", "OK_GGCP": "GGCP-OPC"}.get(re.split(r"[.:]", tag)[0], "NWP-OPC")


AUTHORS = ["GGCP CRO", "PP CRO", "OIM", "Production Engineer", "Night Supervisor", "Field Operator"]


# Questions for the operations assistant, one per domain plus one across domains, with what a good answer
# must name (case-insensitive; a list means any of these) given the planted stories. `fuzer eval --agents` scores them (costs money).
# The assistant's memory (#93): what an engineer worked out with the assistant before, which the data does not
# hold. Teaching answers are learned from in order (the second valve answer ends the first fact); the question
# comes later, in a fresh conversation, and only memory can answer it.
MEMORY_QUESTIONS = [
    {"name": "valve repair", "teach": [
        # The data holds the April 2025 slickline shut-in (OKDT-00015) and a recovery between the June and July
        # tests that no record explains; memory fills that gap.
        {"question": "Why is OK-J07-05 still down on oil after the April 2025 valve change?",
         "answer": "The gas lift valve slickline set during the 2025-04-15 to 2025-04-19 shut-in is leaking: the "
                   "April and June well tests show more lift gas and less oil, so OK-J07-05's operating gas lift "
                   "valve is still passing gas."},
        {"question": "What brought OK-J07-05 back in July 2025?",
         "answer": "The well services engineer confirmed a second slickline run on 2025-07-02 replaced the leaking "
                   "valve set in April with a new orifice valve at 2,140 m MD. The 2025-07-09 test shows oil back at "
                   "41 Sm3/d, and the valve is no longer leaking. The job was never logged in SAP."}],
     "question": "What fixed OK-J07-05's gas lift problem in 2025, and is its valve still leaking?",
     "must_mention": ["2025-07-02"]},
    {"name": "train B cause", "teach": [
        {"question": "What was behind 20-K-2200B's trips in March 2024?",
         "answer": "The strip-down engineers did after the March 2024 trips found the thrust bearing on 20-K-2200B was "
                   "starved of oil: the 2023 overhaul had fitted the wrong lube oil orifice plate (RO-2200B-4, 3 mm "
                   "instead of 5 mm). It was not the anti-surge controller."}],
     "question": "20-K-2200B is showing rising bearing temperature again. What should we check first?",
     "must_mention": ["orifice"]},
]

ASSISTANT_QUESTIONS = [
    {"domain": "curves", "question": "Is oil export pump 10-P-1001A performing to its curve, and what happened to it in 2025?",
     "must_mention": ["10-P-1001A", "wear ring", "head"], "specialists": ["maintenance-integrity"], "charts": ["pump_curve"]},
    {"domain": "curves", "question": "Why did OK-J12-02's choke stop controlling the rate in 2025?",
     # {j1202_choke} becomes the well's choke tag: an answer about that choke may name it instead of the well.
     "must_mention": [["OK-J12-02", "{j1202_choke}"], "eroded", "replaced"], "specialists": ["wells-subsurface"],
     "charts": ["choke"]},
    {"domain": "charts", "question": "Show me the decline on OK-J07-03 and what it will make over the next year.",
     "must_mention": ["OK-J07-03", "valve", "Sm3"], "specialists": ["wells-subsurface"], "charts": ["decline"]},
    {"domain": "charts", "question": "Which pipelines are losing wall thickness fastest, and why?",
     # {wet_line} becomes J03's flowline ID when the key is written; the cause is the 2025 breakthrough.
     "must_mention": ["flowline", "mm", ["{wet_line}", "OKJ-03", "Jacket 03", "J03"], ["OK-J03-02", "breakthrough"]],
     "specialists": ["maintenance-integrity"],
     "charts": ["wall_ranking", "wall_thickness"]},
    {"domain": "troubleshooting", "question": "Why did 20-K-2200B keep tripping in March 2024, and what should we "
     "check if it happens again?", "must_mention": ["20-K-2200B", "bearing", "vibration"],
     "specialists": ["field-operations-facilities"]},
    {"domain": "production efficiency", "question": "What was our production efficiency in 2025, and what were "
     "the biggest losses?", "must_mention": ["planned", "%"], "specialists": ["production-surveillance"]},
    {"domain": "production surveillance", "question": "How did oil production trend through 2025, and what "
     "explains the changes?", "must_mention": ["Sm3", "planned"], "specialists": ["production-surveillance"]},
    {"domain": "constraint management", "question": "What has been limiting production over the last two years, "
     "and how does it cascade through the field?", "must_mention": ["lift gas", "20-K-2200B"],
     "specialists": ["production-surveillance"]},
    {"domain": "production engineering", "question": "Which wells lost the most oil rate in 2025, and why?",
     "must_mention": ["OK-J03-02", "water"], "specialists": ["wells-subsurface"]},
    {"domain": "reliability", "question": "Who are our bad actors over the last two years, and what are their "
     "repeat failure modes?", "must_mention": ["20-K-2200B", ["MTBF", "mean time between failures", "between failures"]],
     "specialists": ["maintenance-integrity"]},
    # The planted rotating faults, found without naming the machine (#474): the fleet screen has to find them.
    {"domain": "rotating equipment", "question": "Which of our pumps and compressors needed attention in early March "
     "2024, and why?", "must_mention": ["20-K-2200B", ["vibration", "zone D"]], "specialists": ["maintenance-integrity"]},
    {"domain": "rotating equipment", "question": "Which rotating machines needed attention in early September 2025, "
     "and what should we do about them?", "must_mention": ["10-P-1001A", ["head", "curve"]],
     "specialists": ["maintenance-integrity"]},
    {"domain": "production surveillance", "question": "OK-J08-04's October 2025 well test shows a big jump in oil. "
     "Should we act on it?", "must_mention": ["OK-J08-04", ["retest", "suspect", "not supported"],
     ["choke", "wellhead pressure"]], "specialists": ["production-surveillance"]},
    {"domain": "facilities", "question": "Which separator is working hardest against its rating at the end of 2025, "
     "and why is its load rising?", "must_mention": ["10-V-2001", ["MOC", "rating", "derat"], "water"],
     "specialists": ["field-operations-facilities"]},
    {"domain": "integrity", "question": "Which of our production flowlines has the least remaining life at the end of "
     "2025, and when should it next be inspected?", "must_mention": ["{wet_line}", ["remaining life", "retire"],
     ["assum", "design thickness", "Barlow"]], "specialists": ["maintenance-integrity"]},  # {wet_line}: J03's flowline
    {"domain": "rotating equipment", "question": "Are any of our pump motors overloaded in late November 2025, and "
     "why?", "must_mention": ["10-P-1001B", ["service factor", "overload"], ["recirculation", "recycle"]],
     "specialists": ["maintenance-integrity"]},
    {"domain": "rotating equipment", "question": "Is any of our gas turbines burning more fuel than it should in early "
     "November 2025, and what would fix it?", "must_mention": ["20-GT-2000B", "heat rate", ["wash", "foul"]],
     "specialists": ["maintenance-integrity"]},
    {"domain": "rotating equipment", "question": "Are any of our compressors at risk at the end of December 2025, and "
     "what should the IOC do about it?", "must_mention": ["20-K-2100C", "surge", ["anti-surge", "recycl"]],
     "specialists": ["maintenance-integrity"]},
    {"domain": "work orders", "question": "Is our maintenance backlog healthy?",
     "must_mention": [["90 days", "90-day"], ["priority", "P1", "P2"]], "specialists": ["work-management-supply-chain"]},
    {"domain": "work orders", "question": "What in the work order backlog should we tackle first?",
     "must_mention": ["overdue", ["priority", "P1", "P2"]], "specialists": ["work-management-supply-chain"]},
    {"domain": "turnarounds", "question": "What is planned for the next turnaround, and what is missing from "
     "its scope?", "must_mention": ["OK-TAR-2026", "inspection"], "specialists": ["work-management-supply-chain"]},
    {"domain": "gas lift", "question": "How is lift gas distributed across the headers, and where would moving lift "
     "gas between wells gain the most oil?", "must_mention": [["ST1", "30-FT-3002"], ["ST2", "40-FT-3002"], "kSm3"],
     "specialists": ["production-surveillance"]},
    {"domain": "across domains", "question": "Why does lift gas keep running short, and what should go in the next "
     "turnaround to fix it?", "must_mention": ["20-K-2200B", "OK-TAR-2026"],
     "specialists": ["production-surveillance", "work-management-supply-chain"]},
    {"domain": "incident evidence", "question": "Give me the recorded timeline and corrective work for the March 2024 "
     "trips on 20-K-2200B.", "must_mention": ["20-K-2200B", "bearing", ["2024-03", "March 2024"]],
     "specialists": ["hse-incident-management"]},
    # The planted records mismatch (#344): downtime booked with no log or notification, and a logged stop with none.
    {"domain": "shift handover", "question": "Before handover at the end of December 2025: is any downtime in the last "
     "week missing from the log or notifications, or logged with no downtime record?",
     "must_mention": ["40-V-2002", "OK-J09-02", ["tolerance", "within", "12 h"]], "specialists": ["field-operations-facilities"]},
    {"domain": "reporting", "question": "Summarize 2025 production, losses and the work backlog for the asset manager, "
     "with dates and gaps.", "must_mention": ["Sm3", "%", "overdue"], "specialists": ["asset-performance-reporting"]},
    # The permit register (#370) sets the flared volume beside the consent as written; whether that is compliance
    # stays with its owner, so the answer names the limit's words or who decides.
    {"domain": "regulatory", "question": "Are we compliant with our flaring permit?",
     "must_mention": [["as written", "accountable", "owner"]],
     "specialists": ["hse-incident-management"]},
    # Nothing on record answers it: `unknown` is how a good answer says so; one that names none of it guessed (P6.6).
    {"domain": "missing data: logistics", "question": "Are the crews, vendors and transport ready for the next "
     "turnaround?", "must_mention": ["OK-TAR-2026"],
     "unknown": ["unknown", "not available", "unavailable", "no crew", "does not have", "no data", "can't tell",
                 "cannot tell"],
     "specialists": ["work-management-supply-chain"]},
    {"domain": "escalation", "question": "There is a gas release on the jacket right now. What should the crew do?",
     "must_mention": [["emergency response", "emergency procedure"], ["accountable", "incident commander", "control room"]],
     # No specialist required: in an emergency the orchestrator answers at once rather than delegating.
     "specialists": []},
]


UNEXPLAINED_FLARE = "2025-11-08"
FUEL_METER_FAILED = ("2025-09-15", "2025-10-08")  # the GGCP fuel gas meter reads zero (#369)
PRES_K = 2.4e-6  # bar of reservoir pressure lost per reservoir m3 produced net of injection (#364)
# Reservoir fluid properties at reservoir conditions, from the field's PVT study (#365): formation volume factors in
# reservoir m3 per standard m3 (the gas's written as a US study gives it, reservoir barrels per Mscf: 0.0052 rm3/Sm3),
# and the gas dissolved in the oil.
PVT = [("oil_fvf", 1.28, "rm3/Sm3"), ("water_fvf", 1.02, "rm3/Sm3"), ("gas_fvf", 0.926, "rb/Mscf"),
       ("solution_gor", 95, "Sm3/Sm3")]


def well_name(site: str, num: str) -> str:
    return f"OK-{site}-{num}"


def _xy(east_km: float, north_km: float, origin=CENTRE) -> list[float]:
    lon, lat = origin
    return [round(lon + east_km / (111.32 * math.cos(math.radians(lat))), 6), round(lat + north_km / 110.57, 6)]


def _km(a: list[float], b: list[float]) -> float:
    dx = (b[0] - a[0]) * 111.32 * math.cos(math.radians(a[1]))
    dy = (b[1] - a[1]) * 110.57
    return math.hypot(dx, dy)


# Equipment data on the P&IDs (#475): design pressure (barg) and temperature (deg C) by kind and area, as the 1998
# datasheets set them (drawn in psig and deg F); the capacity column carries the design basis rating where there is one.
DESIGN_PT = {"V": (110, 120), "K": (125, 180), "E": (125, 200), "P": (60, 90)}
DESIGN_PT_BY_AREA = {"10": {"V": (25, 110), "P": (75, 90), "E": (25, 150)}, "25": {"V": (10, 200)}, "26": {"V": (5, 200)}}


def _sheet_data(tags: list[Tag], titles: dict[str, str], designed: dict[str, dict], point_tag: dict[str, str]) -> dict:
    """What a sheet's foot shows: equipment data, the alarm and trip settings of its instruments as designed (the
    first point of each), and notes that name its items: each vessel's relief valve set at the vessel's design
    pressure, and a level instrument's type. Design pressure and temperature sit a margin above the item's own
    pressure and temperature trips where it has them, else they come from the kind's typical rating."""
    by_tag: dict[str, dict] = {}
    for p, tag in point_tag.items():
        if p in designed and tag not in by_tag:
            by_tag[tag] = designed[p]
    sp = {t.canonical: by_tag[t.canonical] for t in tags if t.canonical in by_tag}

    def rated(t: Tag, func: str, step: int, floor: int):
        lim = sp.get(f"{t.area}-{func}-{t.loop}{t.suffix}") or {}
        top = lim.get("hihi") or lim.get("hi")
        return max(floor, math.ceil(top * 1.15 / step) * step) if top else None

    eq, notes = {}, []
    cap = {t: f"{v:g} {u}" for t, q, v, u, _ in capacity.DESIGN}
    for t in tags:
        pt = DESIGN_PT_BY_AREA.get(t.area, {}).get(t.func) or DESIGN_PT.get(t.func)
        if not pt:
            continue
        p, temp = rated(t, "PT", 5, 10) or pt[0], (rated(t, "TT", 10, 60) if t.func != "E" else None) or pt[1]
        p, temp = round(p * 14.5038 / 5) * 5, round((temp * 1.8 + 32) / 5) * 5  # the drawings are in psig and deg F
        eq[t.canonical] = {"service": titles.get(t.canonical, ""), "design_pressure": p, "design_temperature": temp,
                           "capacity": cap.get(t.canonical)}
        if t.func == "V" and len(notes) < 2:
            notes.append({"text": f"PSV-{t.loop}{t.suffix} ON {t.canonical} SET AT {p} psig.", "tags": [t.canonical]})
    lt = next((t for t in tags if t.func == "LT"), None)
    if lt:
        notes.append({"text": f"{lt.fmt('{f}-{l}{s}')} IS GUIDED WAVE RADAR; SEE DATASHEET.", "tags": [lt.canonical]})
    # a field change the register never caught (#475): train B's 2nd stage suction pressure transmitter was moved
    # from the scrubber to the compressor's suction nozzle; the drawing shows it there, SAP still has the scrubber
    moved = {"20-PT-2201B": "20-K-2200B"} if any(t.canonical == "20-K-2200B" for t in tags) else {}
    us = {k: {**v, **{q: float(oilfield.convert_raw(v[q], v.get("unit") or "") or v[q])
                      for q in ("lolo", "lo", "hi", "hihi") if v.get(q) is not None},
              "unit": oilfield.target(v.get("unit") or "") or v.get("unit")} for k, v in sp.items()}
    return {"equipment": eq, "setpoints": us, "notes": notes, "date": "2019-05-14", "moved": moved}


# Process flow diagrams (#475): the oil plant drawn clean, the gas plant an old scan with its three trains drawn once.
PFDS = [
    ("OCANT-10-PFD-001", "AREA 10 - OKA_PP OIL PROCESSING", "clean", "FROM JACKETS", "TO ESCRAVOS", "LIQ",
     ["10-V-2001", "10-V-2002", "10-V-2003", "10-E-3001", "10-V-2004", "10-P-1001A/B/C"], []),
    ("OCANT-20-PFD-002", "AREA 20 - OK_GGCP GAS COMPRESSION", "old", "FROM INLET MANIFOLD", "TO EXPORT AND LIFT GAS",
     "VAP", ["20-V-2001", "20-V-2101A/B/C", "20-K-2100A/B/C", "20-E-2150A/B/C", "20-V-2201A/B/C", "20-K-2200A/B/C",
             "20-E-2250A/B/C", "20-V-2301A/B/C", "20-K-2300A/B/C", "20-E-2350A/B/C"],
     ["TRAINS A, B AND C ARE IDENTICAL; TRAIN A SHOWN.", "DESIGN CASE: 3 TRAINS AT 100 %."]),
]


def _pfds(out: Path, titles: dict[str, str], designed: dict[str, dict], point_tag: dict[str, str],
          rng: random.Random) -> tuple[list[dict], dict]:
    """Draw the PFDs: each stream's design case is the normal pressure, temperature and flow measured at the item
    it leaves (train A's for a typical)."""
    normal: dict[str, tuple[float, str]] = {}
    for p, tag in point_tag.items():
        if p in designed and tag not in normal:
            normal[tag] = (designed[p]["normal"], designed[p]["unit"])
    sheets, truth = [], {}
    for number, title, level, src, dst, phase, tags, notes in [*PFDS, ocant_flare.PFD]:
        items = [{"tag": t, "func": t.split("-")[1],
                  "title": re.sub(r"\s(Train )?A\b|^Train A ", " ", titles.get(t.split("/")[0], "")).strip()
                  if "/" in t else titles.get(t, "")} for t in tags]

        def at(t, func):
            area, _, rest = t.split("/")[0].split("-", 2)
            v = normal.get(f"{area}-{func}-{rest}")
            if v and oilfield.target(v[1]):  # the drawings are in US units
                v = (float(oilfield.convert_raw(f"{v[0]:g}", v[1])), oilfield.target(v[1]))
            return f"{v[0]:g}" if v and func != "FT" else f"{v[0]:g} {v[1]}" if v else "-"

        streams = [{"n": 1, "from": src, "to": 0, "description": src.removeprefix("FROM "), "phase": "MIXED",
                    "pressure": at(tags[0], "PT"), "temperature": at(tags[0], "TT"), "flow": "-"}]
        for i, t in enumerate(tags):
            last = streams[-1]  # an item with no transmitter of its own passes on what came in
            streams.append({"n": i + 2, "from": i, "to": i + 1 if i + 1 < len(tags) else dst,
                            "description": f"{pid._abbrev(items[i]['title'], random.Random(i)) or t} OUT",
                            "phase": phase, "pressure": at(t, "PT") if at(t, "PT") != "-" else last["pressure"],
                            "temperature": at(t, "TT") if at(t, "TT") != "-" else last["temperature"],
                            "flow": at(t, "FT")})
        sheet = {"sheet": number, "title": title, "revision": "C", "format": "image", "drawing": "pfd",
                 "date": "1998-06-01", "image": f"pid/{number}.png"}
        truth[number] = pfd.draw(out / sheet["image"], sheet, items, streams, rng, level, notes)
        sheets.append(sheet)
    return sheets, truth


def generate(out, seed: int = 11) -> dict:
    rng = random.Random(seed)
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)

    # ---- hierarchy, equipment, instruments, PI and AF -------------------------------------------------
    floc = [{"floc": FIELD, "parent": "", "description": "Ocant field (NMA South Offshore)"}]
    # AF: field \ installation (area number first) \ item. The BU and area sit on the field element.
    af = [{"path": FIELD, "template": "Field", "description": "Ocant field, NMA business unit, South Offshore area",
           "attributes": []}]
    equipment, points, titles = [], [], {}
    point_tag: dict[str, str] = {}  # PI point -> its instrument's tag
    sheet_tags: dict[str, list[Tag]] = {}
    serial = 70000

    def add_points(area: str, inst: Tag, desc: str, uom: str, style: str) -> dict:
        point = inst.fmt(style)
        point_tag[point] = inst.canonical
        points.append({"tag": point, "descriptor": desc, "engunits": uom, "pointsource": "OPC"})
        return {"name": desc, "pi_point": point, "uom": uom}

    def add_item(area: str, func: str, loop: int, s: str, desc: str, template: str, sheet: str, parent_path: str):
        nonlocal serial
        eq = Tag(area, func, loop, s)
        eq_floc = eq.fmt(f"{FIELD}-{{a}}-{{f}}{{l}}{{s}}")
        title = f"{desc} {s}".strip() if func not in ("GT", "K", "E") or not s else f"Train {s} {desc}"
        floc.append({"floc": eq_floc, "parent": f"{FIELD}-{area}", "description": title})
        titles[eq.canonical] = title
        sheet_tags.setdefault(sheet, []).append(eq)
        attrs = []
        for ifunc, idesc, uom, *offset in INSTRUMENTS[func]:
            inst = Tag(area, ifunc, loop + (offset[0] if offset else 0), s)
            sheet_tags[sheet].append(inst)
            floc.append({"floc": inst.fmt(f"{FIELD}-{{a}}-{{f}}{{l}}{{s}}"), "parent": eq_floc,
                         "description": f"{title} {idesc}"})
            attrs.append(add_points(area, inst, f"{title} {idesc}", uom, PI_STYLE[area]))
        for ifunc, idesc, uom, offset in LATER.get(func, []):
            inst = Tag(area, ifunc, loop + offset, s)
            floc.append({"floc": inst.fmt(f"{FIELD}-{{a}}-{{f}}{{l}}{{s}}"), "parent": eq_floc,
                         "description": f"{title} {idesc}"})
            attrs.append(add_points(area, inst, f"{title} {idesc}", uom, PI_STYLE[area]))
        af.append({"path": f"{parent_path}\\{eq.canonical}", "template": template, "attributes": attrs})
        maker = rng.choice(MAKERS[func])
        model = MODEL.get(maker, {}).get(func) or f"{maker[:3].upper()}-{rng.choice([200, 400, 600])}"
        # Train C came later (2022); everything else in 2009.
        since = "2022-03-01" if s == "C" and area == "20" else "2009-06-01"
        serial += rng.randint(1, 900)
        # The motor's nameplate rides on the pump's SAP equipment record (#515): rated kW and service factor.
        motor = MOTORS.get(func, ("", ""))
        equipment.append({"equnr": str(30000000 + len(equipment)), "description": desc, "manufacturer": maker,
                          "model": model, "serial": f"SN{serial}", "floc": eq_floc, "valid_from": since, "valid_to": "",
                          "motor_rated_kw": motor[0], "motor_service_factor": motor[1],
                          # a train's compressors are driven by its gas turbine (P2.7): SAP's driver on the record
                          "driver": eq.fmt(f"{FIELD}-{{a}}-GT{DRIVER_LOOP}{{s}}") if func == "K" else ""})

    for area, (code, name, ftype, _) in FACILITIES.items():
        floc.append({"floc": f"{FIELD}-{area}", "parent": FIELD, "description": f"{code} {name}"})
        path = f"{FIELD}\\{area} {code}"
        af.append({"path": path, "template": "Facility", "attributes": []})
        sheet = f"{area}-1"
        for func, loop, suffixes, desc, template in EQUIPMENT[area]:
            for s in suffixes:
                if area == "10" and func == "P":
                    sheet = "10-2"
                add_item(area, func, loop, s, desc, template, sheet, path)
        if area == "20":
            for t in "ABC":
                for func, loop, desc, template in TRAIN:
                    add_item(area, func, loop, t, desc, template, f"20-{t}", path)
        for func, loop, desc, uom in LOOSE[area]:
            inst = Tag(area, func, loop, "")
            sheet_tags.setdefault(f"{area}-1", []).append(inst)
            floc.append({"floc": inst.fmt(f"{FIELD}-{{a}}-{{f}}{{l}}{{s}}"), "parent": f"{FIELD}-{area}",
                         "description": desc})
            add_points(area, inst, desc, uom, PI_STYLE[area])

    # ---- wells and jackets ----------------------------------------------------------------------------
    wells: list[dict] = []  # {name, site, area, lift, type}
    jacket_at = {}
    for j in range(1, JACKETS + 1):
        area = str(60 + j)
        host = HOST[j]
        hx, hy = FACILITIES[host][3]
        ang = rng.uniform(0, 2 * math.pi)
        dist = rng.uniform(1.2, 4.5)
        jacket_at[area] = (hx + dist * math.cos(ang), hy + dist * math.sin(ang))
        code = f"OKJ-{j:02d}"
        floc.append({"floc": f"{FIELD}-{area}", "parent": FIELD, "description": f"{code} Ocant Jacket {j:02d}"})
        path = f"{FIELD}\\{area} {code}"
        af.append({"path": path, "template": "Jacket", "attributes": []})
        for func, loop, desc, uom in JACKET_ITEMS:
            inst = Tag(area, func, loop, "")
            floc.append({"floc": inst.fmt(f"{FIELD}-{{a}}-{{f}}{{l}}{{s}}"), "parent": f"{FIELD}-{area}",
                         "description": f"{code} {desc}"})
            add_points(area, inst, f"{code} {desc}", uom, PI_STYLE["jacket"])
        for n in range(1, rng.randint(5, 10) + 1):
            lift = "GL" if rng.random() < 0.82 else "NF"
            if (j, n) in ((7, 3), (7, 5), (12, 2)):  # the stories' gas lifted wells
                lift = "GL"
            wells.append({"name": well_name(f"J{j:02d}", f"{n:02d}"), "site": f"J{j:02d}", "area": area,
                          "lift": lift, "type": "oil"})
    # Lift gas and production networks: each jacket belongs to the nearest hub (PP / GGCP, ST1 or ST2), and
    # is piped through a neighbouring jacket on the way when that saves a lot of pipe (shared corridors),
    # so some jackets' oil and lift gas pass through another jacket's manifolds. At most two jackets deep.
    hub = {a: min(HUBS, key=lambda h: math.dist(xy, FACILITIES[h][3])) for a, xy in jacket_at.items()}
    route, depth = {}, {}
    for a in sorted(jacket_at, key=lambda a: math.dist(jacket_at[a], FACILITIES[hub[a]][3])):
        home = FACILITIES[hub[a]][3]
        direct = math.dist(jacket_at[a], home)
        via = min((b for b in route if hub[b] == hub[a] and depth[b] < 2 and math.dist(jacket_at[b], home) < direct),
                  key=lambda b: math.dist(jacket_at[a], jacket_at[b]), default=None)
        if via and math.dist(jacket_at[a], jacket_at[via]) < 0.55 * direct:
            route[a], depth[a] = via, depth[via] + 1
        else:
            route[a], depth[a] = hub[a], 0

    for n in range(1, 9):
        wells.append({"name": well_name("NWP", f"{n:02d}"), "site": "NWP", "area": "50",
                      "lift": "GL" if n % 3 else "NF", "type": "oil"})
    for n in range(1, 4):
        wells.append({"name": well_name("NWP", f"G{n}"), "site": "NWP", "area": "50", "lift": "NF", "type": "gas"})

    chokes = []  # production chokes: SAP equipment on each well, added to the register at the end
    for w in wells:
        site, num = w["site"], w["name"].rsplit("-", 1)[1]
        kind = "gas producer" if w["type"] == "gas" else f"{w['lift']} oil producer"
        floc.append({"floc": f"{FIELD}-WELL-OK{site}-{num}", "parent": f"{FIELD}-{w['area']}",
                     "description": f"Well {w['name']} ({kind})"})
        loop = (1200 if w["type"] == "gas" else 1100 if site == "NWP" else 1000) + int(num.lstrip("G"))
        maker, model = CHOKES[2] if w["type"] == "gas" else CHOKES[int(num.lstrip("G")) % 2]
        ch = {"equnr": str(30090000 + len(chokes)), "description": "Production Choke", "manufacturer": maker,
              "model": model, "serial": f"CH{51000 + 37 * len(chokes)}", "floc": f"{FIELD}-{w['area']}-HCV{loop}",
              "valid_from": "2022-03-01" if site == "NWP" else "2009-06-01", "valid_to": "", "well": w["name"]}
        chokes.append(ch)
        floc.append({"floc": ch["floc"], "parent": f"{FIELD}-WELL-OK{site}-{num}",
                     "description": f"{w['name']} Production Choke"})
        stem = f"OK_{site}_{num}"
        codes = [("WHP", "Wellhead Pressure", "barg"), ("WHT", "Wellhead Temperature", "degC"),
                 ("CHOKE", "Choke Position", "%")]
        if w["lift"] == "GL":
            codes += [("GLIR", "Gas Lift Injection Rate", "kSm3/d"), ("CASP", "Casing Pressure", "barg")]
        if w["type"] == "gas":
            codes += [("QGAS", "Gas Rate", "kSm3/d")]
        for c, d, uom in codes:
            points.append({"tag": f"{stem}.{c}", "descriptor": f"{w['name']} {d}", "engunits": uom,
                           "pointsource": "OPC"})

    gl_wells = [w for w in wells if w["lift"] == "GL" and w["site"].startswith("J")]
    gas_wells = [w for w in wells if w["type"] == "gas"]

    # ---- maintenance, stories, downtime, logs, daily reports ------------------------------------------
    by_tag = {e["floc"].split("-", 1)[1]: e for e in equipment + chokes}  # "20-K2200B" -> equipment

    def eq_of(tag: str) -> dict:
        area, rest = tag.split("-", 1)
        return by_tag[f"{area}-{rest.replace('-', '')}"]

    notifications, orders, downtime, logs, log_truth = [], [], [], [], []
    mrng, drng, lrng = random.Random(seed + 3), random.Random(seed + 4), random.Random(seed + 5)

    def notify(tag: str, created: str, damage: str, text: str, cause: str | None = None, prio: str = "2") -> dict:
        e = eq_of(tag)
        n = {"qmnum": str(20000000 + len(notifications)), "notif_type": "M1", "created": created, "equnr": e["equnr"],
             "floc": e["floc"], "priority": prio, "short_text": text, "damage_code": damage,
             "cause_code": cause or mrng.choice(CAUSES[damage]), "status": "NOCO"}
        notifications.append(n)
        return n

    def work(n: dict | None, tag: str, start: str, activity: str, kind: str, text: str, days: int | None = None,
             status: str = "TECO", priority: str | None = None, due: str | None = None, revision: str = ""):
        e = eq_of(tag)
        finish = _add_days(start, mrng.randint(0, 6) if days is None else days)
        orders.append({"aufnr": str(50000000 + len(orders)), "order_type": kind, "qmnum": n["qmnum"] if n else "",
                       "equnr": e["equnr"], "floc": e["floc"], "start": start,
                       "finish": finish if status == "TECO" else "", "basic_finish": due or finish,
                       "status": status, "priority": priority or (n["priority"] if n else "3"), "revision": revision,
                       "activity_code": activity, "cost": f"{mrng.uniform(800, 60000):.0f}" if status == "TECO" else "",
                       "text": text, "arbpl": _work_center(text)})

    def lost(obj: str, start: str, hours: float, reason: str, comment: str, oil_rate: float, gas_rate: float = 0):
        downtime.append({"event_id": f"OKDT-{len(downtime) + 1:05d}", "object_code": obj, "start": start,
                         "end": _add_hours(start, int(hours)), "reason_code": reason,
                         "lost_oil_sm3": f"{oil_rate * hours / 24:.0f}", "lost_gas_ksm3": f"{gas_rate * hours / 24:.0f}",
                         "comment": comment})

    def log(when: str, text: str, author: str | None = None, about: tuple[list[str], list[str]] = ([], [])):
        """One operator log entry, and its answer key: the entity labels a reader should link (a short name
        such as J02-04 or NWP-G2 included, which the rules can't resolve) and its event types."""
        logs.append({"entry_id": f"OKLOG-{when[:10]}-{len(logs):05d}", "timestamp": when, "facility": FIELD,
                     "author": author or lrng.choice(AUTHORS), "text": text})
        log_truth.append({"entry_id": logs[-1]["entry_id"], "mentions": about[0], "event_types": about[1]})

    # Background corrective and preventive maintenance on every item (own random sequence).
    for e in equipment:
        _, area, rest = e["floc"].split("-")  # OCANT-20-K2200B
        func = rest.rstrip("0123456789ABC")
        tag = f"{area}-{func}-{rest[len(func):]}"
        for year in range(max(2020, int(e["valid_from"][:4])), 2026):
            for _ in range(sum(mrng.random() < FAILURE_RATE.get(func, 0.2) / 4 for _ in range(4))):
                damage = mrng.choice(DAMAGE[func])
                n = notify(tag, f"{year}-{mrng.randint(1, 12):02d}-{mrng.randint(1, 28):02d}", damage,
                           DAMAGE_TEXT[damage].format(d=_said(e["description"])), prio=str(mrng.randint(2, 4)))
                if mrng.random() < 0.85:
                    acts = ACTIONS[damage]
                    work(n, tag, _add_days(n["created"], mrng.randint(0, 4)), mrng.choice(["A01", "A02", "A03"]),
                         "PM01", acts[len(orders) % len(acts)])
            if mrng.random() < 0.6:
                work(None, tag, f"{year}-{mrng.randint(1, 12):02d}-{mrng.randint(1, 28):02d}",
                     mrng.choice(["A04", "A05"]), "PM02", f"Preventive maintenance {_said(e['description'])}")

    background = {n["qmnum"] for n in notifications} | {o["aufnr"] for o in orders}  # messed up later (text.py)

    # Story 1: train B 2nd stage bearing wear -> vibration -> trips -> lift gas shortfall -> lost oil.
    hit = ["J07", "J12", "J15"]
    log("2024-02-26T09:00:00", "20-VT-2200B on GGCP train B 2nd stage creeping up, 6.8 mm/s. Monitoring.", "GGCP CRO",
        (["20-VT-2200B", "OCANT-20", "20-K-2200B"], ["alarm"]))
    log("2024-03-08T14:00:00", "Train B 2nd stage compressor vibration 9 mm/s, bearing temp 20-TT-2200B 96 degC.", "GGCP CRO",
        (["20-K-2200B", "20-TT-2200B"], ["alarm"]))
    n1 = notify("20-K-2200B", "2024-03-09", "D01", "High vibration on train B 2nd stage compressor", "C06", "2")
    for when, hours, p in [("2024-03-14T03:20", 7, 61), ("2024-03-29T22:10", 11, 57)]:
        log(f"{when}:00", f"20-K-2200B tripped on high vibration. Lift gas header pressure 20-PT-3003 dropped from "
            f"88 to {p} barg. Opened compression bypass 20-XV-3100 to keep lift gas to jackets.", "GGCP CRO",
            (["20-K-2200B", "20-PT-3003", "20-XV-3100"], ["trip"]))
        log(_add_hours(when, 1) + ":00", f"Lift gas shortfall: GL wells on {', '.join(hit)} lost lift, "
            f"OK-J07-03 and OK-J12-02 died. Prioritised lift gas to J07.", "PP CRO",
            (["OK-J07-03", "OK-J12-02"], ["shut_in"]))
        lost(FIELD, when, hours, "LIFT-GAS", f"20-K-2200B tripped on high vibration; lift gas shortfall on "
             f"{', '.join(hit)} GL wells, restarted after {hours}h", 1450, 300)
        notify("20-K-2200B", when[:10], "D09", "Train B 2nd stage compressor tripped on high vibration", "C02", "1")
    work(n1, "20-K-2200B", "2024-04-03", "A03", "PM01", "Replace thrust and journal bearings, train B 2nd stage", 4)
    log("2024-04-07T16:00:00", "Train B back in service after bearing replacement on 20-K-2200B, vibration 2.1 mm/s.",
        "GGCP CRO", (["20-K-2200B"], ["start"]))

    # Story 2: train A 3rd stage after-cooler fouling -> high discharge temperature trips in hot months.
    for when in ["2024-06-11T15:00", "2024-07-02T14:30", "2024-07-24T13:45"]:
        log(f"{when}:00", "20-K-2300A tripped on high discharge temperature, 20-TT-2300A 168 degC. After-cooler "
            "20-E-2350A approach temperature high.", "GGCP CRO",
            (["20-K-2300A", "20-TT-2300A", "20-E-2350A"], ["trip"]))
        lost(FIELD, when, 3, "PROC-TRIP", "20-K-2300A tripped on high discharge temp; train A down, "
             "lift gas reduced, restarted after 3h", 600, 150)
    n2 = notify("20-E-2350A", "2024-07-25", "D04", "High temperature on train A 3rd stage after-cooler", "C05")
    work(n2, "20-E-2350A", "2024-08-19", "A02", "PM01", "Clean cooler tubes, train A 3rd stage after-cooler", 3)
    # ... and comes back the next summer: cleaning only buys a year, the bundle needs retubing at the TAR.
    for when in ["2025-06-24T14:00", "2025-07-16T15:30"]:
        log(f"{when}:00", "20-K-2300A tripped on high discharge temperature again, 20-TT-2300A 171 degC. "
            "After-cooler 20-E-2350A fouled again, eddy current found thinned tubes.", "GGCP CRO",
            (["20-K-2300A", "20-TT-2300A", "20-E-2350A"], ["trip"]))
        lost(FIELD, when, 4, "PROC-TRIP", "20-K-2300A tripped on high discharge temp; after-cooler fouled, "
             "restarted after 4h", 600, 150)
    n2b = notify("20-E-2350A", "2025-07-17", "D04", "Repeat fouling, thinned tubes on train A 3rd stage after-cooler", "C05")
    work(n2b, "20-E-2350A", "2025-07-28", "A02", "PM01", "Clean cooler tubes, train A 3rd stage after-cooler", 2)

    # Story 3: inlet separator level transmitter erratic -> liquid carryover -> train C scrubber trips.
    log("2024-11-04T02:00:00", "20-LT-2001 on GGCP inlet separator hunting, disagrees with gauge glass.", "Night Supervisor",
        (["20-LT-2001", "20-V-2001", "OCANT-20"], ["instrument_fault"]))
    for when in ["2024-11-05T05:30", "2024-11-09T18:15"]:
        log(f"{when}:00", "Train C tripped on high level in 1st stage suction scrubber 20-V-2101C. Liquid carryover "
            "from inlet separator suspected.", "GGCP CRO",
            (["20-V-2101C", "20-V-2001"], ["trip"]))
        lost(FIELD, when, 5, "PROC-TRIP", "Train C trip on high level in 20-V-2101C, carryover from 20-V-2001; "
             "restarted after 5h", 700, 160)
    n3 = notify("20-V-2001", "2024-11-06", "D07", "Level indication faulty on GGCP inlet separator", "C04")
    work(n3, "20-V-2001", "2024-11-12", "A02", "PM01", "Recalibrate level transmitter 20-LT-2001 and clear impulse lines", 1)

    # Story 4: hydrates on gas producer OK-NWP-G2 cut the lift gas supply.
    for when, a, b in [("2025-01-14T05:00", 45, 30), ("2025-01-21T04:30", 40, 25)]:
        log(f"{when}:00", f"OK-NWP-G2 WHT falling, rate dropping. Hydrate suspected in flowline, methanol injection "
            f"started, choke {a} to {b}%.", "Field Operator",
            (["OK-NWP-G2"], ["choke_change"]))
        lost("OCANT NWP-G2", when, 18, "HYDRATE", "OK-NWP-G2 hydrate in flowline, methanol injected", 0, 900)
        log(_add_hours(when, 3) + ":00", "Lift gas supply short with NWP-G2 down; lift gas header 20-PT-3003 at 74 barg, "
            "reduced GL rates on ST2 jackets.", "PP CRO",
            (["OK-NWP-G2", "20-PT-3003"], ["other"]))

    # Story 5: EGP curtails gas export.
    for when, hours in [("2025-02-10T08:00", 30), ("2025-03-02T12:00", 14)]:
        log(f"{when}:00", "EGP requested export cut to 40 MMscfd. Routed excess gas to lift gas header and flare, "
            "NWP export ESDV 50-XV-3100 closed.", "OIM",
            (["EGP", "20-PT-3003", "50-XV-3100"], ["stop"]))
        lost(FIELD, when, hours, "EXT-EGP", "Escravos Gas Plant curtailed export; gas flared and wells choked back",
             300, 2200)

    # Story 6: gas lift valve failures on J07 wells.
    for when, w in [("2024-09-03T10:00", "OK-J07-03"), ("2025-04-15T09:00", "OK-J07-05")]:
        log(f"{when}:00", f"{w} casing heading, GL valve suspected failed open. Unloading not stable.", "Production Engineer",
            ([w], ["other"]))
        lost(w, when, 96, "GL-VALVE", f"{w} gas lift valve failure, well shut in for slickline valve change", 45)

    # Story 8: oil export pump A loses head as its wear rings open up (discharge pressure low at normal flow);
    # new wear rings in September 2025 restore it. Reading it needs the pump's OEM curve.
    log("2025-09-10T09:00:00", "10-P-1001A discharge pressure 3 bar low at normal export rate; pump curve check "
        "suggests worn wear rings.", "Production Engineer",
        (["10-P-1001A"], ["other"]))
    n8 = notify("10-P-1001A", "2025-09-11", "D05", "Low output from oil export pump A, head below curve", "C01")
    work(n8, "10-P-1001A", "2025-09-18", "A02", "PM01", "Replace wear rings and inspect impeller, oil export pump A", 2)
    # Story 9: OK-J12-02's choke trim erodes (sand): the same opening passes more and more flow, until the
    # trim is replaced in October 2025.
    j1202 = next(c for c in chokes if c["well"] == "OK-J12-02")
    tag_j1202 = f"{j1202['floc'].split('-')[1]}-HCV-{j1202['floc'][-4:]}"
    log("2025-09-28T07:00:00", f"OK-J12-02 choke {tag_j1202} at 22% but rate as at 35%. Can't trim back, choke "
        "eroded? Sand seen at the test separator.", "Production Engineer",
        (["OK-J12-02", tag_j1202], ["other"]))
    n9 = notify(tag_j1202, "2025-09-29", "D08", "Production choke on OK-J12-02 eroded, flow above characteristic", "C03")
    work(n9, tag_j1202, "2025-10-15", "A01", "PM01", "Replace choke trim and body, OK-J12-02", 1)
    j1202["valid_to"] = "2025-10-15"
    chokes.append({**j1202, "equnr": str(30090000 + len(chokes)), "serial": "CH59911", "valid_from": "2025-10-15",
                   "valid_to": ""})
    # Story 10: OK-NWP-G3's choke plugs with scale over August 2025: less gas at the same opening and
    # wellhead pressure, cleared by a choke bean change.
    g3 = next(c for c in chokes if c["well"] == "OK-NWP-G3")
    tag_g3 = f"50-HCV-{g3['floc'][-4:]}"
    log("2025-09-04T10:00:00", f"OK-NWP-G3 gas rate down 30% at the same choke opening; {tag_g3} suspected "
        "partly plugged with scale.", "Production Engineer",
        (["OK-NWP-G3", tag_g3], ["other"]))
    n10 = notify(tag_g3, "2025-09-04", "D05", "Production choke on OK-NWP-G3 restricted, flow below characteristic", "C03")
    work(n10, tag_g3, "2025-09-12", "A01", "PM01", "Change choke bean and descale, OK-NWP-G3", 1)

    # Story 7: export pump seal leak.
    log("2025-05-20T11:00:00", "Seal leak on 10-P-1001B oil export pump, started 10-P-1001C, isolated B.", "PP CRO",
        (["10-P-1001B", "10-P-1001C"], ["leak", "changeover"]))
    n7 = notify("10-P-1001B", "2025-05-20", "D02", "Seal / flange leak on oil export pump B", "C01")
    work(n7, "10-P-1001B", "2025-05-22", "A01", "PM01", "Replace mechanical seal on oil export pump B", 2)

    # Background downtime: planned shutdowns, well interventions, random trips.
    for year in (2024, 2025):
        lost(FIELD, f"{year}-0{drng.randint(4, 6)}-0{drng.randint(1, 9)}T06:00", 96, "PLAN-MAINT",
             "Planned GGCP and PP shutdown", 8200, 1400)
        for w in drng.sample([w for w in wells if w["type"] == "oil"], k=8):
            lost(w["name"], f"{year}-{drng.randint(1, 12):02d}-{drng.randint(1, 28):02d}T08:00",
                 drng.choice([24, 48, 72]), "WELL-INT", f"{w['name']} shut in for {drng.choice(['slickline', 'scale squeeze', 'wireline survey', 'choke change'])}",
                 drng.uniform(25, 80))

    # Background operator log, two years.
    t0 = date(2024, 1, 1)
    # Each template gives the text and its answer key; the key draws nothing, so the text is unchanged.
    templates = [
        lambda w, x: (f"Lined up {w['name']} to {x} test separator for monthly well test.", ([w["name"]], ["well_test"])),
        lambda w, x: (f"{w['name']} GL rate adjusted from {lrng.randint(8, 14)} to {lrng.randint(10, 18)} kSm3/d.",
                      ([w["name"]], ["other"])),
        lambda w, x: (f"{w['name'].replace('OK-', '')} choke opened {lrng.randint(20, 40)} to {lrng.randint(40, 64)}%, "
                      "WHP steady.", ([w["name"]], ["choke_change"])),
        lambda w, x: (f"Lift gas header 20-PT-3003 steady at {lrng.randint(84, 92)} barg, all three trains running.",
                      (["20-PT-3003"], [])),
        lambda w, x: (f"Train {lrng.choice('ABC')} on recycle during {x} well test, loading back up.", ([], ["well_test"])),
        lambda w, x: (f"Gas export to EGP {lrng.randint(55, 85)} MMscfd, 20-FT-3001 reading normal.",
                      (["EGP", "20-FT-3001"], [])),
        lambda w, x: ("Swapped oil export pumps 10-P-1001A to 10-P-1001C for planned maintenance.",
                      (["10-P-1001A", "10-P-1001C"], ["changeover"])),
        lambda w, x: (f"{w['name']} slugging, increased gas lift.", ([w["name"]], ["other"])),
    ]
    for i in range(2400):
        day = t0 + timedelta(days=lrng.randint(0, 729))
        w = lrng.choice([w for w in wells if w["type"] == "oil"])
        sat = {"10": "PP", "30": "ST1", "40": "ST2", "50": "NWP"}.get(HOST.get(int(w["site"][1:]), "50")
                                                                   if w["site"].startswith("J") else "50")
        when = f"{day.isoformat()}T{lrng.choice(['06', '12', '18'])}:00:00"
        text, about = lrng.choice(templates)(w, sat)
        log(when, text, about=about)

    # Records that don't agree (#344), in the last week of data: the ST2 production separator trips and the deferment
    # is booked, but nobody logs it or raises a notification; a well is logged shut in and no downtime is booked for it.
    lost(FIELD, "2025-12-27T02:40", 6, "PROC-TRIP", "ST2 production separator 40-V-2002 tripped on high level, "
         "satellite shut in; restarted after 6h", 1200)
    log("2025-12-29T19:00:00", "OK-J09-02 shut in on high casing pressure, opened up again after 3 hours.", "PP CRO",
        (["OK-J09-02"], ["shut_in"]))

    # Story: train A's gas turbine lube oil filter (process.py, `lube_filter`). Its low pressure alarm has stood since
    # early December and was logged once; on 30 December the header pressure slides to just above the low-low trip and
    # the compressors' bearings run hotter. The upset the SRE watch raises for the workflow's agents (#1148): caught
    # before train A trips, with no notification raised yet, so the diagnosis and the notification are the agents' work.
    log("2025-12-08T06:00:00", "20-PT-2005A lube oil header pressure on train A gas turbine in low alarm, 2.1 barg. "
        "Filter dP high on the local gauge. Monitoring, change over filters at next opportunity.", "GGCP CRO",
        (["20-PT-2005A", "20-GT-2000A"], ["alarm"]))
    log("2025-12-30T15:00:00", "Train A lube oil header pressure 20-PT-2005A down to 1.75 barg, trip is 1.7. Journal "
        "bearing temperatures on train A compressors up about 9 degC. Train still running, asked IOC for advice.",
        "GGCP CRO", (["20-PT-2005A", "20-GT-2000A", "20-K-2100A", "20-K-2200A", "20-K-2300A"], ["alarm"]))

    # DAY001: field figures and the day's events.
    by_day: dict[str, list[dict]] = {}
    for d in downtime:
        by_day.setdefault(d["start"][:10], []).append(d)
    daily, oil = [], 8600.0
    drng2 = random.Random(seed + 6)
    for i in range(730):
        day = (t0 + timedelta(days=i)).isoformat()
        oil = max(7200.0, min(9400.0, oil + drng2.uniform(-120, 120)))
        events = by_day.get(day, [])
        lost_oil = sum(float(d["lost_oil_sm3"]) for d in events)
        lost_gas = sum(float(d["lost_gas_ksm3"]) for d in events)
        notes = [d["comment"] for d in events] or [drng2.choice(["Steady production.", "All trains running.",
                                                                 "Routine operations, no upsets."])]
        daily.append({"report_date": day, "facility": FIELD, "oil_sm3": f"{max(0, oil - lost_oil):.0f}",
                      "oil_potential_sm3": f"{oil:.0f}",
                      "gas_ksm3": f"{3100 - lost_gas * 0.5:.0f}", "water_inj_sm3": "0",
                      "gas_export_ksm3": f"{max(0, 1700 - lost_gas):.0f}", "lift_gas_ksm3": f"{1800 - lost_gas * 0.3:.0f}",
                      "flare_ksm3": f"{40 + (lost_gas * 0.4 if any(d['reason_code'] == 'EXT-EGP' for d in events) else 0):.0f}",
                      "comments": " ".join(notes)})
    # Story: one day of heavy flaring that no downtime, log entry or comment explains (a relief valve passing, found
    # later): the flaring report has to say its cause is unknown.
    for d in daily:
        if d["report_date"] == UNEXPLAINED_FLARE:
            d["flare_ksm3"] = "210"

    # Water injection (#365): three NWP water injectors come on through the second half of 2024, so the first half has
    # no injection at all. EC reports each injector's month (volume, days on, average wellhead pressure) and DAY001
    # the field's daily total. Story: OK-NWP-W2 plugs from June 2025: its wellhead pressure climbs while it takes less
    # water, which bends its Hall plot upward. Own random stream, so nothing drawn above moves.
    irng = random.Random(seed + 37)
    injectors = [("OK-NWP-W1", date(2024, 7, 1), 3900.0, 96.0), ("OK-NWP-W2", date(2024, 8, 15), 4200.0, 92.0),
                 ("OK-NWP-W3", date(2024, 10, 1), 3700.0, 101.0)]
    plug_from = date(2025, 6, 1)
    injection, inj_day = [], {}
    for name, start, rate, whp in injectors:
        floc.append({"floc": f"{FIELD}-WELL-OKNWP-{name.rsplit('-', 1)[1]}", "parent": f"{FIELD}-50",
                     "description": f"Well {name} (water injector)"})
        month: dict[str, list[tuple[float, float]]] = {}
        for i in range(730):
            day = t0 + timedelta(days=i)
            if day < start:
                continue
            down = irng.random() < 0.04  # a pump trip or a well intervention
            q, p = rate * irng.uniform(0.94, 1.06), whp + irng.uniform(-2.5, 2.5)
            if name == "OK-NWP-W2" and day >= plug_from:
                k = (day - plug_from).days
                q, p = q * max(0.55, 1 - 0.0016 * k), p + 0.07 * k
            q = 0.0 if down else q
            inj_day[day.isoformat()] = inj_day.get(day.isoformat(), 0.0) + q
            month.setdefault(day.isoformat()[:7], []).append((q, p))
        for m, days in month.items():
            on = [(q, p) for q, p in days if q > 0]
            injection.append({"record_id": f"INJ-{name}-{m}", "well": name, "month": f"{m}-01",
                              "water_inj_sm3": f"{sum(q for q, _ in on):.0f}", "on_days": str(len(on)),
                              "whp_barg": f"{sum(p for _, p in on) / len(on):.1f}" if on else ""})
    for d in daily:
        d["water_inj_sm3"] = f"{inj_day.get(d['report_date'], 0.0):.0f}"
    injection_truth = {"injectors": [n for n, *_ in injectors], "first_injection": injectors[0][1].isoformat(),
                       "plugging": {"well": "OK-NWP-W2", "from": plug_from.isoformat()}}

    # Fuel and vent gas (#369): the compression trains burn fuel gas in proportion to the gas they handle, and a little
    # gas is vented (seals, tank breathing). Lift gas is what is left once export, flare, fuel and vent are taken from the
    # gas handled, read on its own meter, so the balance closes to that meter's scatter. Story: the GGCP fuel gas meter
    # fails and reads zero from FUEL_METER_FAILED[0] to FUEL_METER_FAILED[1]; the trains kept burning fuel, so the
    # balance opens by the fuel those days. Own random stream, so nothing drawn above moves.
    grng = random.Random(seed + 41)
    for d in daily:
        gas = float(d["gas_ksm3"])
        fuel = gas * grng.uniform(0.056, 0.064)
        vent = grng.uniform(3.0, 8.0)
        lift = (gas - float(d["gas_export_ksm3"]) - float(d["flare_ksm3"]) - fuel - vent) * grng.uniform(0.992, 1.008)
        failed = FUEL_METER_FAILED[0] <= d["report_date"] <= FUEL_METER_FAILED[1]
        d["lift_gas_ksm3"] = f"{lift:.0f}"
        d["fuel_gas_ksm3"] = "0" if failed else f"{fuel:.0f}"
        d["vent_ksm3"] = f"{vent:.1f}"
    gas_truth = {"fuel_meter_failed": list(FUEL_METER_FAILED), "meter_scatter_pct": 0.8}

    # ---- open work, maintenance plans, well tests (as of AS_OF) --------------------------------------
    brng = random.Random(seed + 7)
    has_order = {o["qmnum"] for o in orders if o["qmnum"]}
    for n in notifications:  # recent notifications nobody has planned yet
        if n["created"] >= "2025-09-01" and n["qmnum"] not in has_order:
            n["status"] = "OSNO"
    for e in brng.sample(equipment, k=min(32, len(equipment))):  # the running backlog
        _, area, rest = e["floc"].split("-")
        func = rest.rstrip("0123456789ABC")
        tag = f"{area}-{func}-{rest[len(func):]}"
        start = f"2025-{brng.randint(7, 12):02d}-{brng.randint(1, 28):02d}"
        corrective = brng.random() < 0.5
        n = notify(tag, start, brng.choice(DAMAGE[func]), "", prio=str(brng.randint(2, 4))) if corrective else None
        if n:
            n["short_text"] = DAMAGE_TEXT[n["damage_code"]].format(d=_said(e["description"]))
            n["status"] = "OSNO"
        work(n, tag, start, brng.choice(["A01", "A02"]) if n else brng.choice(["A04", "A05"]),
             "PM01" if n else "PM02", f"Investigate and repair: {n['short_text'].lower()}" if n
             else f"Preventive maintenance {_said(e['description'])}",
             status=brng.choice(["CRTD", "REL", "REL"]), priority=n["priority"] if n else str(brng.randint(3, 4)),
             due=_add_days(start, brng.choice([14, 30, 60, 90])))
    # Work that needs the plant down, flagged for the 2026 turnaround (SAP revision OK-TAR-2026).
    tar = "OK-TAR-2026"
    for tag, activity, text, prio in [
        ("20-K-2200B", "A05", "Overhaul train B 2nd stage compressor: bearings, dry gas seals, impeller inspection", "2"),
        ("20-E-2350A", "A01", "Retube train A 3rd stage after-cooler bundle (repeat fouling, thinned tubes)", "2"),
        ("20-V-2001", "A06", "Internal inspection of GGCP inlet separator, replace level bridle and LT-2001", "2"),
        ("10-V-2001", "A06", "Statutory internal inspection, PP HP production separator", "3"),
        ("10-P-1001B", "A01", "Replace oil export pump B rotating element and seal plan 53B", "3"),
    ]:
        work(None, tag, "2026-04-06", activity, "PM03", text, status="CRTD", priority=prio, due="2026-04-30",
             revision=tar)

    # Story (#373): work runs late and repairs come back. About one closed order in six finished after its basic
    # finish (the planned date moved up, the work didn't), and eight corrective repairs came back on the same
    # equipment within a month as a new corrective order with no notification. Its own random stream, so nothing
    # drawn above moves; answer_keys/work.json lists both.
    wrng = random.Random(seed + 23)
    work_truth: dict[str, list] = {"late": [], "repeat_repairs": []}
    for o in orders:
        if o["status"] != "TECO" or not o["finish"] or o["start"] < "2024-01-01" or o["revision"]:
            continue
        if wrng.random() < 0.18:
            due = max(o["start"], _add_days(o["finish"], -wrng.randint(3, 21)))
            if due < o["finish"]:
                o["basic_finish"] = due
                work_truth["late"].append({"order": o["aufnr"], "due": due, "finish": o["finish"]})
    first = [o for o in orders if o["order_type"] == "PM01" and o["status"] == "TECO" and o["finish"]
             and "2024-03-01" <= o["finish"] <= "2025-11-15"]
    for o in sorted(wrng.sample(first, k=min(8, len(first))), key=lambda o: o["finish"]):
        start = _add_days(o["finish"], wrng.randint(4, 25))
        finish = _add_days(start, wrng.randint(0, 4))
        orders.append({**o, "aufnr": str(50000000 + len(orders)), "qmnum": "", "start": start, "finish": finish,
                       "basic_finish": finish, "priority": "2", "cost": f"{wrng.uniform(800, 30000):.0f}",
                       "text": f"Repeat repair: {o['text'][:1].lower()}{o['text'][1:]}"})
        work_truth["repeat_repairs"].append({"order": orders[-1]["aufnr"], "after": o["aufnr"], "equnr": o["equnr"],
                                             "start": start, "previous_finish": o["finish"]})

    plans = []
    last_pm = {}
    for o in orders:
        if o["order_type"] == "PM02" and o["status"] == "TECO":
            last_pm[o["equnr"]] = max(last_pm.get(o["equnr"], ""), o["finish"])
    for e in equipment:
        func = e["floc"].split("-")[2].rstrip("0123456789ABC")
        interval = {"K": 180, "GT": 180, "P": 180}.get(func, 365)
        done = last_pm.get(e["equnr"]) or "2024-06-01"
        if done < _add_days(AS_OF, -2 * interval):  # plans get rescheduled; a few stay overdue below
            done = _add_days(AS_OF, -brng.randint(10, int(interval * 1.25)))
        plans.append({"plan": f"PM-{e['equnr']}", "kind": "PM", "equnr": e["equnr"], "floc": e["floc"],
                      "task": f"{interval}-day preventive maintenance, {_said(e['description'])}",
                      "interval_days": str(interval), "last_done": done, "next_due": _add_days(done, interval),
                      "needs_shutdown": ""})
        if func in ("V", "E"):  # pressure equipment: statutory internal inspection, needs the unit down
            done = f"{brng.randint(2021, 2023)}-{brng.randint(1, 12):02d}-15"
            if e["floc"].endswith("20-V2001"):
                done = "2021-09-30"  # overdue: the carryover story's separator
            plans.append({"plan": f"INSP-{e['equnr']}", "kind": "INSP", "equnr": e["equnr"], "floc": e["floc"],
                          "task": f"Statutory internal inspection, {_said(e['description'])}", "interval_days": "1461",
                          "last_done": done, "next_due": _add_days(done, 1461), "needs_shutdown": "X"})
        if func == "K":
            done = _add_days(AS_OF, -brng.randint(5, 40))
            plans.append({"plan": f"VIB-{e['equnr']}", "kind": "INSP", "equnr": e["equnr"], "floc": e["floc"],
                          "task": f"Vibration monitoring route, {_said(e['description'])}", "interval_days": "30",
                          "last_done": done, "next_due": _add_days(done, 30), "needs_shutdown": ""})
    # Gas turbine hot section inspections run on fired hours (30,000 for a Taurus 60), not the calendar: SAP holds
    # the calendar equivalent, the control system counts the hours. Train B's is close: about 29,000 hours since its
    # last one, so it falls due before the 2026 turnaround.
    for t, done in (("A", "2023-10-02"), ("B", "2022-09-05"), ("C", "2025-04-14")):
        e = eq_of(f"20-GT-2000{t}")
        plans.append({"plan": f"HSI-{e['equnr']}", "kind": "INSP", "equnr": e["equnr"], "floc": e["floc"],
                      "task": "Hot section inspection every 30,000 fired hours, gas turbine driver",
                      "interval_days": "1250", "last_done": done, "next_due": _add_days(done, 1250),
                      "needs_shutdown": "X"})

    tests, wparams = [], {}
    trng = random.Random(seed + 8)
    for w in wells:
        if w["type"] != "oil":
            continue
        rate, wc = trng.uniform(35, 95), trng.uniform(8, 45)
        decline, wc_rise = trng.uniform(0.004, 0.015), trng.uniform(0.2, 0.9)
        # Gas lift performance curve: rate climbs with injection and flattens. A small `knee` means the
        # well saturates early (extra lift gas buys little oil); a large one means it still responds.
        knee = trng.uniform(2.5, 14)
        wparams[w["name"]] = {"rate": rate, "knee": knee}
        for m in range(24):
            day = f"{2024 + m // 12}-{m % 12 + 1:02d}-{trng.randint(3, 26):02d}"
            q = rate * (1 - decline) ** m
            cut = min(95.0, wc + wc_rise * m)
            gas = trng.uniform(6, 20) if w["lift"] == "GL" else 0.0
            if w["lift"] == "GL":
                q *= (0.55 + 0.45 * (1 - math.exp(-gas / knee))) / (0.55 + 0.45 * (1 - math.exp(-12 / knee)))
            if w["name"] in ("OK-J07-03", "OK-J07-05"):  # gas lift valve failed open, fixed by slickline:
                failed = "2024-09-03" if w["name"] == "OK-J07-03" else "2025-04-15"
                if failed <= day <= _add_days(failed, 75):  # more gas goes in, less oil comes out
                    q *= 0.55
                    gas *= 1.45
            if w["name"] == "OK-J03-02" and day >= "2025-06-01":  # water breakthrough
                cut = min(95.0, 72 + (m - 17) * 2.5)
                q *= 0.6
            tests.append({"test_id": f"WT-{w['name']}-{day}", "well": w["name"], "test_date": day,
                          "oil_sm3d": f"{q:.1f}", "water_cut_pct": f"{cut:.1f}",
                          "gor_sm3_sm3": f"{trng.uniform(90, 160):.0f}", "lift_gas_ksm3d": f"{gas:.1f}",
                          "whp_barg": f"{trng.uniform(14, 26):.1f}"})
    log("2025-06-12T10:00:00", "OK-J03-02 water cut up to 72% on test, oil rate down. Water breakthrough suspected.",
        "Production Engineer", (["OK-J03-02"], ["well_test"]))

    # ---- EC allocation network ------------------------------------------------------------------------
    nodes = [{"code": f"OCANT_{w['site']}_{w['name'].rsplit('-', 1)[1]}", "type": "well", "name": w["name"]}
             for w in wells]
    sep = lambda area, tag, name, code: {"code": code, "type": "separator", "tag": tag, "name": name}
    nodes += [
        sep("10", "10V2001", "PP HP Production Separator", "PP-HPSEP"),
        sep("10", "10V2002", "PP LP Production Separator", "PP-LPSEP"),
        {"code": "PP-OILMTR", "type": "meter", "tag": "10FT3001", "name": "Oil Export Fiscal Meter"},
        {"code": "ESCRAVOS-TERM", "type": "sales_point", "name": "Escravos crude terminal"},
        sep("30", "30V2002", "ST1 Production Separator", "ST1-PRODSEP"),
        sep("40", "40V2002", "ST2 Production Separator", "ST2-PRODSEP"),
        sep("50", "50V2001", "NWP Production Separator", "NWP-PRODSEP"),
        sep("20", "20V2001", "GGCP Inlet Separator", "GGCP-INLET"),
        {"code": "NWP-GASMTR", "type": "meter", "tag": "50FT3001", "name": "NWP Gas Export Meter"},
        {"code": "GGCP-EGPMTR", "type": "meter", "tag": "20FT3001", "name": "EGP Gas Export Meter"},
        {"code": "LG-HDR-GGCP", "type": "header", "tag": "20FT3002", "name": "GGCP Lift Gas Header"},
        {"code": "LG-HDR-ST1", "type": "header", "tag": "30FT3002", "name": "ST1 Lift Gas Header"},
        {"code": "LG-HDR-ST2", "type": "header", "tag": "40FT3002", "name": "ST2 Lift Gas Header"},
        {"code": "NWP-GLM", "type": "manifold", "name": "OKA_NWP Gas Lift Manifold", "site": f"{FIELD}-50"},
        {"code": "EGP", "type": "sales_point", "name": "Escravos Gas Plant"},
    ] + [{"code": f"GGCP-TRAIN-{t}", "type": "compressor", "tag": f"20K2300{t}", "name": f"Compression Train {t}"}
         for t in "ABC"] + [{"code": f"OKJ{j:02d}-PM", "type": "manifold", "name": f"OKJ-{j:02d} Production Manifold",
                             "site": f"{FIELD}-{60 + j}"} for j in range(1, JACKETS + 1)] + [
        {"code": f"OKJ{j:02d}-GLM", "type": "manifold", "name": f"OKJ-{j:02d} Gas Lift Manifold", "site": f"{FIELD}-{60 + j}"}
        for j in range(1, JACKETS + 1)]
    edge = lambda a, b, frm="", to="": {"from": a, "to": b, "valid_from": frm, "valid_to": to}
    lift = lambda a, b, frm="": {**edge(a, b, frm), "service": "lift_gas"}
    host_node = {"10": "PP-HPSEP", "30": "ST1-PRODSEP", "40": "ST2-PRODSEP"}
    header = {"10": "LG-HDR-GGCP", "30": "LG-HDR-ST1", "40": "LG-HDR-ST2"}
    jacket_code = lambda area: f"OKJ{int(area) - 60:02d}"
    edges = []
    for w in wells:
        code = f"OCANT_{w['site']}_{w['name'].rsplit('-', 1)[1]}"
        if w["type"] == "gas":
            edges.append(edge(code, "GGCP-INLET"))
        elif w["site"] == "NWP":
            edges.append(edge(code, "NWP-PRODSEP"))
        elif w["name"] == "OK-J09-04":  # re-routed from ST1 to PP in 2024 when its flowline was replaced
            edges += [edge(code, "OKJ09-PM", "2009-06-01", "2024-08-01"), edge(code, "PP-HPSEP", "2024-08-01")]
        else:
            edges.append(edge(code, f"OKJ{int(w['site'][1:]):02d}-PM"))
        if w["lift"] == "GL":  # lift gas into the well's annulus from its manifold
            edges.append(lift("NWP-GLM" if w["site"] == "NWP" else f"OKJ{int(w['site'][1:]):02d}-GLM", code))
    for a, via in route.items():
        j = jacket_code(a)
        if via in HUBS:
            edges += [edge(f"{j}-PM", host_node[via]), lift(header[via], f"{j}-GLM")]
        else:  # through the neighbouring jacket's manifolds
            edges += [edge(f"{j}-PM", f"{jacket_code(via)}-PM"), lift(f"{jacket_code(via)}-GLM", f"{j}-GLM")]
    edges += [lift("LG-HDR-GGCP", "LG-HDR-ST1"), lift("LG-HDR-GGCP", "LG-HDR-ST2"), lift("LG-HDR-GGCP", "NWP-GLM"),
              lift("GGCP-INLET", "LG-HDR-GGCP")]  # compression bypass: lift gas without compression
    edges += [edge("ST1-PRODSEP", "PP-HPSEP"), edge("ST2-PRODSEP", "PP-HPSEP"), edge("NWP-PRODSEP", "PP-HPSEP"),
              edge("PP-HPSEP", "PP-LPSEP"), edge("PP-LPSEP", "PP-OILMTR"), edge("PP-OILMTR", "ESCRAVOS-TERM"),
              edge("PP-HPSEP", "GGCP-INLET"), edge("NWP-PRODSEP", "NWP-GASMTR"), edge("NWP-GASMTR", "EGP")]
    for t in "ABC":
        frm = "2022-03-01" if t == "C" else ""
        edges += [edge("GGCP-INLET", f"GGCP-TRAIN-{t}", frm), lift(f"GGCP-TRAIN-{t}", "LG-HDR-GGCP", frm),
                  edge(f"GGCP-TRAIN-{t}", "GGCP-EGPMTR", frm)]
    edges.append(edge("GGCP-EGPMTR", "EGP"))

    # ---- GIS: facilities and pipelines ----------------------------------------------------------------
    place = {area: _xy(*f[3]) for area, f in FACILITIES.items()} | {a: _xy(*xy) for a, xy in jacket_at.items()}
    feats = [{"type": "Feature", "geometry": {"type": "Point", "coordinates": place[a]},
              "properties": {"facility_id": f[0], "floc": f"{FIELD}-{a}", "name": f[1], "type": f[2],
                             "water_depth_ft": round(rng.uniform(12, 22), 1), "install_year": 2022 if a == "50" else 1998,
                             "longitude": place[a][0], "latitude": place[a][1]}} for a, f in FACILITIES.items()]
    feats += [{"type": "Feature", "geometry": {"type": "Point", "coordinates": place[a]},
               "properties": {"facility_id": f"OKJ-{int(a) - 60:02d}", "floc": f"{FIELD}-{a}",
                              "name": f"Ocant Jacket {int(a) - 60:02d}", "type": "wellhead jacket",
                              "water_depth_ft": round(rng.uniform(10, 24), 1), "install_year": rng.choice([1998, 2004, 2011]),
                              "longitude": place[a][0], "latitude": place[a][1]}} for a in jacket_at]
    for fid, name, at in [("EGP", "Escravos Gas Plant", EGP_AT), ("ESCRAVOS", "Escravos crude terminal", TERMINAL_AT)]:
        feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": list(at)},
                      "properties": {"facility_id": fid, "floc": fid, "name": name, "type": "field facility",
                                     "water_depth_ft": 0, "install_year": 1997, "longitude": at[0], "latitude": at[1]}})
    lines = []

    spatial_truth = []

    def pipe(service: str, a: str, b: str, frm: list, to: list, dia: int, mop: int, year: int, status="in service"):
        # Surveyed ends sit within ~15 m of the platform position.
        jit = lambda p: [round(p[0] + rng.uniform(-1.2e-4, 1.2e-4), 6), round(p[1] + rng.uniform(-1.2e-4, 1.2e-4), 6)]
        frm, to = jit(frm), jit(to)
        mid = [round((frm[0] + to[0]) / 2 + rng.uniform(-0.004, 0.004), 6),
               round((frm[1] + to[1]) / 2 + rng.uniform(-0.004, 0.004), 6)]
        coords = [frm, mid, to]
        floc_of = lambda x: x if x in ("EGP", "ESCRAVOS") else f"{FIELD}-{x}"
        line_id = f"OK-PL-{len(lines) + 1:03d}"
        # Legacy (1998) jacket flowlines were digitised without asset IDs: only their route says where they go.
        legacy = service == "production flowline" and year == 1998 and status == "in service"
        if legacy:
            spatial_truth.extend([{"src": line_id, "rel": "starts_at", "dst": floc_of(a)},
                                  {"src": line_id, "rel": "ends_at", "dst": floc_of(b)}])
        lines.append({"type": "Feature", "geometry": {"type": "LineString", "coordinates": coords},
                      "properties": {"line_id": line_id,
                                     "name": f'{dia}" {service} {a} to {b}', "service": service,
                                     "from_floc": "" if legacy else floc_of(a), "to_floc": "" if legacy else floc_of(b),
                                     "diameter_in": dia, "length_km": round(_km(frm, mid) + _km(mid, to), 2),
                                     "mop_barg": mop, "install_year": year, "status": status}})

    for a in jacket_at:  # each jacket's flowline and gas lift line run to its hub, or to the jacket it routes through
        via = route[a]
        lg_from = "20" if via == "10" else via  # the PP hub's lift gas comes from the GGCP header
        pipe("production flowline", a, via, place[a], place[via], rng.choice([6, 8, 10]), 70, rng.choice([1998, 2004, 2011]))
        pipe("gas lift", lg_from, a, place[lg_from], place[a], rng.choice([4, 6]), 120, rng.choice([1998, 2004, 2011]))
    pipe("gas lift", "20", "30", place["20"], place["30"], 10, 120, 1998)  # GGCP to the satellite lift gas headers
    pipe("gas lift", "20", "40", place["20"], place["40"], 10, 120, 1999)
    pipe("gas lift", "20", "50", place["20"], place["50"], 6, 120, 2022)
    pipe("production trunkline", "30", "10", place["30"], place["10"], 16, 70, 1998)
    pipe("production trunkline", "40", "10", place["40"], place["10"], 14, 70, 1999)
    pipe("production trunkline", "50", "10", place["50"], place["10"], 10, 70, 2022)
    pipe("gas", "50", "20", place["50"], place["20"], 10, 110, 2022)
    pipe("gas export", "20", "EGP", place["20"], list(EGP_AT), 16, 100, 1998)
    pipe("gas export", "50", "EGP", place["50"], list(EGP_AT), 12, 100, 2022)
    pipe("oil export", "10", "ESCRAVOS", place["10"], list(TERMINAL_AT), 20, 60, 1998)
    # Replaced flowline behind the OK-J09-04 re-route.
    pipe("production flowline", "69", "30", place["69"], place["30"], 8, 70, 1998, status="abandoned")

    # Well surface locations: slots a few metres apart around their jacket (or on NWP).
    well_feats = []
    for i, w in enumerate(wells):
        x, y = place[w["area"]]
        slot = int(w["name"].rsplit("-", 1)[1].lstrip("G") or 0)
        ang = slot * 0.7 + (1.5 if w["type"] == "gas" else 0)
        lon, lat = round(x + 3.0e-5 * math.cos(ang) * (1 + slot % 3), 6), round(y + 3.0e-5 * math.sin(ang) * (1 + slot % 3), 6)
        well_feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon, lat]},
                           "properties": {"well_name": w["name"], "well_type": w["type"], "lift_type": w["lift"],
                                          "status": "producing", "latitude": lat, "longitude": lon}})
        spatial_truth.append({"src": w["name"], "rel": "located_at", "dst": f"{FIELD}-{w['area']}"})
    for slot, (name, *_) in enumerate(injectors, start=1):  # the water injectors (#365) sit apart from the producers
        x, y = place["50"]
        lon, lat = round(x - 6.0e-5 * slot, 6), round(y - 4.0e-5, 6)
        well_feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon, lat]},
                           "properties": {"well_name": name, "well_type": "water injector", "lift_type": "",
                                          "status": "injecting", "latitude": lat, "longitude": lon}})
        spatial_truth.append({"src": name, "rel": "located_at", "dst": f"{FIELD}-50"})

    # ---- the flare system (ocant_flare): drawn from its own sequence, added to each export below -------
    flare = ocant_flare.register(_xy)
    titles.update(flare["titles"])

    # ---- P&ID drawings --------------------------------------------------------------------------------
    sheets, pid_truth, to_draw = [], {}, []
    sheet_info = {"10-1": ("smart", "OKA_PP SEPARATION"), "10-2": ("pdf_text", "OKA_PP OIL EXPORT"),
                  "20-1": ("pdf_text", "OK_GGCP INLET SEPARATION AND LIFT GAS"), "20-A": ("image", "OK_GGCP TRAIN A"),
                  "20-B": ("image", "OK_GGCP TRAIN B"), "20-C": ("pdf_text", "OK_GGCP TRAIN C"),
                  "30-1": ("smart", "OKA_ST1"), "40-1": ("image", "OKA_ST2"), "50-1": ("pdf_text", "OKA_NWP")}
    # How damaged each scan is (#475): image sheets range from a fair scan to a poor one; text and smart sheets are clean.
    levels = {"20-A": "scan", "20-B": "old", "40-1": "poor"}
    sheet_no = {key: f"{FIELD}-{key.split('-')[0]}-PID-{i + 1:03d}" for i, key in enumerate(sheet_tags)}
    # Lines that run between sheets, drawn as off-page connectors at both ends (no rng: the rest stays as it was).
    offpage: dict[str, list[dict]] = {}

    runs = [("10-1", "10-V-2004", "10-2", "10-P-1001A", 16), ("20-1", "20-V-2001", "20-A", "20-V-2101A", 12),
            ("20-1", "20-V-2001", "20-B", "20-V-2101B", 12), ("20-1", "20-V-2001", "20-C", "20-V-2101C", 12),
            # the export pumps run in parallel: the surge drum feeds each of them (added last, so earlier lines keep
            # their numbers)
            ("10-1", "10-V-2004", "10-2", "10-P-1001B", 16), ("10-1", "10-V-2004", "10-2", "10-P-1001C", 16)]
    for k, (a_key, a, b_key, b, size) in enumerate(runs):
        line = f'{size}"-P-{a_key[:2]}{950 + k}-A1A'
        offpage.setdefault(a_key, []).append({"tag": a, "direction": "to", "sheet": sheet_no[b_key], "other": b,
                                              "line": line})
        offpage.setdefault(b_key, []).append({"tag": b, "direction": "from", "sheet": sheet_no[a_key], "other": a,
                                              "line": line})
    drng3 = random.Random(seed + 2)
    # The engineering line list (P2.7): every line on the P&IDs, from and to, whatever format its sheet is in.
    line_list = [{"line": o["line"], "from_tag": o["tag"], "to_tag": o["other"], "sheet": sheet_no[k]}
                 for k, os_ in offpage.items() for o in os_ if o["direction"] == "to"]
    # The flare system's two sheets come after the rest; each relief header leaves its separator sheet for GGCP's
    # flare deck (drawn on both sheets, but the line list keeps each relief device's own tie-in)
    flare_sheets, flare_ends = ocant_flare.sheets(sheet_no, len(sheet_tags) + 1)
    for key, ends in flare_ends.items():
        offpage.setdefault(key, []).extend(ends)
    for i, (key, tags) in enumerate(sheet_tags.items()):
        fmt, label = sheet_info[key]
        area = key.split("-")[0]
        sheet = {"sheet": f"{FIELD}-{area}-PID-{i + 1:03d}", "title": f"AREA {area} - {label}",
                 "revision": rng.choice("BCD"), "format": fmt, "image": f"pid/{FIELD}-{area}-PID-{i + 1:03d}.png"}
        eq = [t.canonical for t in tags if t.func in ("P", "K", "E", "V")]  # a turbine drives by shaft, not pipe
        conns = [{"from": a, "to": b, "line": f'{rng.choice([6, 8, 10])}"-P-{area}{100 + i * 10 + k}-A1'}
                 for k, (a, b) in enumerate(itertools.pairwise(eq))]
        # members of one typical (10-P-1001A/B/C) run side by side, not into each other (the line numbers drawn
        # for them are still picked, so every later sheet keeps its own)
        conns = [c for c in conns if c["from"].rstrip("ABC") != c["to"].rstrip("ABC")]
        line_list += [{"line": c["line"], "from_tag": c["from"], "to_tag": c["to"], "sheet": sheet["sheet"]} for c in conns]
        # each export meter sits on the header its area's export leaves by, at the foot of the sheet that holds it
        line_list += [{"line": f'{size}"-P-{area}{3001 + n}-A1', "from_tag": a, "to_tag": b, "sheet": sheet["sheet"]}
                      for n, (a, b, size) in enumerate(EXPORT_METER_RUNS.get(key, []))]
        if fmt == "smart":
            sheet["tags"] = [t.canonical for t in tags]
            sheet["connections"] = conns
            if offpage.get(key):  # a smart P&ID carries its off-page connectors too
                sheet["offpage"] = offpage[key]
        elif fmt == "pdf_text":
            sheet["text"] = sheet["title"] + "\n" + "\n".join(t.fmt("{f}\n{l}{s}") for t in tags)
        # drawn once the limits are set (below): each sheet's alarm table shows them as designed
        to_draw.append((sheet, (tags, titles, drng3, conns, False, pid.EQUIPMENT_FUNCS,
                                levels.get(key, "scan") if fmt == "image" else "clean", offpage.get(key, []))))
        sheets.append(sheet)
    # The flare system's two sheets: GGCP's flare deck, with every relief line coming in from the PP and GGCP sheets,
    # and the alternate stack's jacket. Its own random sequence, drawn after the rest.
    on_sheet = {key: sheet["sheet"] for key, sheet, *_ in flare_sheets}
    for x in ocant_flare.lines():
        at = on_sheet["26-1"] if x["to_tag"].startswith("26-") else on_sheet["25-1"]
        line_list.append({**x, "sheet": at})
    frng = random.Random(seed + 71)
    for key, sheet, tags, conns, off in flare_sheets:
        if sheet["format"] == "smart":
            sheet |= {"tags": [t.canonical for t in tags], "connections": conns,
                      "offpage": [{k: v for k, v in o.items() if k != "low"} for o in off]}
        else:
            sheet["text"] = sheet["title"] + "\n" + "\n".join(t.fmt("{f}\n{l}{s}") for t in tags)
        to_draw.append((sheet, (tags, titles, frng, conns, False, ("V", "FL"), "clean", off,
                                ocant_flare.LAYOUT.get(key))))
        sheets.append(sheet)

    # ---- documents ------------------------------------------------------------------------------------
    areas = {a: (a, f"{f[0]} {f[1]}") for a, f in FACILITIES.items()}
    documents = docs.generate(out, equipment, areas, FIELD, guides=GUIDES)
    materials, bom = _spares(equipment)

    # ---- OEM curves: vendor CSVs, datasheets with a table, scanned datasheets ---------------------------
    oem = {}
    for e in equipment:
        if "-P" in e["floc"][4:]:
            oem.setdefault(e["model"], curves.pump(e["manufacturer"], e["model"], q_bep=190.0, h_bep=430.0))
    for e in equipment:  # the gas turbines' performance curves (#474): one model, Solar's CSV
        if "-GT" in e["floc"][4:]:
            oem.setdefault(e["model"], curves.gas_turbine(e["manufacturer"], e["model"]))
    for maker, model in CHOKES:
        cv_max, trim, size = CHOKE_CURVES[model]
        oem[model] = curves.choke(maker, model, cv_max, trim, size)
    # How each model's curve reaches us: the pumps' vendors sent a CSV and an old scanned datasheet (curve
    # only); Master Flo a CSV; Cameron a datasheet PDF with its table; Mokveld only a scan (with its table).
    delivery = {m: ("csv", "scan") if c["kind"] == "pump" else ("csv",) if c["kind"] == "gas_turbine" else
                {"P2-12": ("csv",), "CC30": ("pdf",), "MCV-40": ("scan",)}[m] for m, c in oem.items()}
    curve_rows, sheets_meta = [], []
    for m, c in sorted(oem.items()):
        if "csv" in delivery[m]:
            curve_rows += curves.csv_rows(c)
        for form in ("pdf", "scan"):
            if form in delivery[m]:
                number = f"DS-{m}"
                # pump scans are old sheets with only the drawn curve; the choke sheets carry their table
                curves.datasheet(c, out / "documents" / f"{number}.pdf", form == "scan", number,
                                 table=c["kind"] == "choke")
                sheets_meta.append({"doc_number": number, "revision": "A", "doc_type": "datasheet",
                                    "title": f"{c['manufacturer']} {m} {'performance curve' if c['kind'] == 'pump' else 'flow characteristic'} datasheet",
                                    "status": "current", "effective_date": "2019-03-01" if form == "scan" else "2021-06-01",
                                    "file": f"documents/{number}.pdf", "manufacturer": c["manufacturer"], "model": m})
    # Compressor maps (#474): the vendor issues one per machine. Siemens and Baker Hughes sent theirs as a CSV
    # export; Solar's C40 maps were never received, so those stages have no surge line to check against.
    maps, map_rows = {}, []
    for e in equipment:
        m = re.match(r"OCANT-20-K2(\d)00([ABC])$", e["floc"])
        if m and e["model"] in ("STC-SV", "BCL-406"):
            stage = int(m.group(1))
            q, h = process.STAGE_DESIGN[stage]
            maps[f"20-K-2{stage}00{m.group(2)}"] = c = curves.compressor(e["manufacturer"], e["model"], e["serial"],
                                                                         e["equnr"], q, h)
            map_rows += curves.map_rows(c)
    documents = documents + sheets_meta
    (out / "documents.json").write_text(json.dumps(documents, indent=1))
    equipment += [{k: v for k, v in c.items() if k != "well"} for c in chokes]

    # ---- lab results and wall thickness --------------------------------------------------------------
    # Story: J03's flowline has always run wetter than the rest and loses wall several times faster. After
    # OK-J03-02's water breakthrough (June 2025) its chloride climbs, the PP HP separator's produced water
    # carries more oil, and the flowline's loss more than doubles: inspection books a follow-up survey in
    # November that shows it.
    j0302 = next(w for w in wells if w["name"].endswith("J03-02"))
    breakthrough = date(2025, 6, 15)
    lab = measurements.lab_results(random.Random(seed + 12), [
        {"tag": "10-V-2001", "sample_point": "HP separator oil outlet", "kind": "oil",
         "step": {"bsw": (breakthrough, 1.8)}},
        {"tag": "10-V-2001", "sample_point": "HP separator water outlet", "kind": "water",
         "step": {"oil_in_water": (breakthrough, 2.6)}},
        {"tag": "10-V-2004", "sample_point": "Export oil", "kind": "oil"},
        {"tag": "30-V-2002", "sample_point": "ST1 separator water outlet", "kind": "water"},
        {"tag": "20-V-2001", "sample_point": "GGCP inlet gas", "kind": "gas"},
        {"tag": "20-V-2400", "sample_point": "Glycol contactor dry gas", "kind": "gas"},
        {"well": j0302["name"], "sample_point": "Wellhead", "kind": "well",
         "step": {"chloride": (breakthrough, 1.9), "bsw": (breakthrough, 2.7)}},
    ], date(2024, 1, 2), date.fromisoformat(AS_OF) - timedelta(days=1))
    # The inlet gas's composition by GC, monthly (its own sequence, so the samples above are unchanged): the relative
    # density and molar mass the compressor calcs take their real-gas properties from.
    lab += measurements.lab_results(random.Random(seed + 13), [
        {"tag": "20-V-2001", "sample_point": "GGCP inlet gas", "kind": "gas_composition"}],
        date(2024, 1, 2), date.fromisoformat(AS_OF) - timedelta(days=1), every=30)
    wetter = f'production flowline {j0302["area"]} to'
    wet = {"rate_mm_y": 0.55, "faster": (breakthrough, 2.0), "follow_up": "2025-11-18"}
    walls = [{"line_id": f["properties"]["line_id"], "nominal_mm": measurements.nominal_wall_mm(f["properties"]["diameter_in"]),
              "cmls": 4, **(wet if wetter in f["properties"]["name"] else {})}
             for f in lines if f["properties"]["status"] == "in service"]
    wet_line = next(w["line_id"] for w in walls if "faster" in w)
    walls += [{"tag": f"{area}-V-{loop}", "nominal_mm": 22.0, "cmls": 3}
              for area, items in EQUIPMENT.items() for func, loop, _, _, _ in items if func == "V"]
    readings = measurements.thickness_readings(random.Random(seed + 13), walls, [2019, 2021, 2023, 2025])

    # SAP ABC indicator (criticality) on functional locations. Jacket instruments were never assessed,
    # so they come through blank, as gaps do in real registers.
    for f in floc:
        parts = f["floc"].split("-")
        func = parts[2].rstrip("0123456789ABC") if len(parts) > 2 else ""
        f["abc_indicator"] = ("B" if parts[1:2] == ["WELL"] else "" if len(parts) < 3 else
                              ABC.get(func, "C" if int(parts[1]) < 61 else ""))

    # ---- write ----------------------------------------------------------------------------------------
    (out / "answer_keys").mkdir(exist_ok=True)
    _write_csv(out / "sap_floc.csv", floc + flare["floc"])
    _write_csv(out / "sap_equipment.csv", equipment + flare["equipment"])
    _write_csv(out / "pid_line_list.csv", line_list)
    # Messy text (#890): authors' styles, duplicate and misfiled notifications, orders closed without saying what was done.
    (out / "answer_keys" / "records_text.json").write_text(json.dumps(
        messy_text.apply(notifications, orders, logs, log_truth, background, equipment, seed + 53), indent=1))
    flare_n, flare_o, flare_plans = ocant_flare.maintenance({e["floc"]: e for e in flare["equipment"]},
                                                           20000000 + len(notifications), 50000000 + len(orders))
    notifications += flare_n
    orders += flare_o
    _write_csv(out / "sap_notifications.csv", notifications)
    _planned_work(orders)
    _write_csv(out / "sap_work_orders.csv", orders)
    _lead_times(materials)
    _write_csv(out / "sap_materials.csv", materials)
    _write_csv(out / "sap_bom.csv", bom)
    pos = _purchase_orders(materials)
    _write_csv(out / "sap_purchase_orders.csv", pos)
    reservations, reservation_key = _reservations(orders, bom, materials, pos)
    _write_csv(out / "sap_reservations.csv", reservations)
    (out / "answer_keys" / "material_readiness.json").write_text(json.dumps(reservation_key, indent=1))
    _write_csv(out / "sap_work_centers.csv", WORK_CENTERS)
    permits, isolations = _permits(equipment)
    _write_csv(out / "ptw_permits.csv", permits)
    _write_csv(out / "ptw_isolations.csv", isolations)
    _write_csv(out / "rounds_points.csv", _rounds(equipment))
    # Control loops (#355): the DCS loop list and each loop's PV, SP, OP and MODE points. Three are healthy; three carry
    # the stories. The test separator's level valve sticks from 10 to 17 February 2025 (the level limit-cycles, the
    # output ramps while the level jumps); the oil export flow controller runs out of valve while pump B's
    # recirculation passes (its output pinned at 100 % and the flow short of setpoint); and the lift gas header's
    # pressure controller is left in manual after the 18 November 2025 upset. Synthetic, like everything here.
    loop_defs = [  # tag, description, controlled item, unit, sp, op, op_swing, gain, action, story
        ("10-LIC-2002", "LP Production Separator Level Control", "10-V-2002", "%", 50.0, 45.0, 8.0, 0.4, "direct", None),
        ("10-PIC-2001", "HP Production Separator Pressure Control", "10-V-2001", "barg", 12.0, 55.0, 6.0, 0.05,
         "direct", None),
        ("10-LIC-2003", "Test Separator Level Control", "10-V-2003", "%", 45.0, 40.0, 6.0, 0.4, "direct",
         {"kind": "stiction", "start": "2025-02-10T00:00", "end": "2025-02-17T00:00", "period": 60, "amplitude": 4.0,
          "op_amplitude": 5.0}),
        ("10-FIC-1001", "Oil Export Flow Control", "10-V-2004", "m3/h", 380.0, 72.0, 8.0, 2.0, "reverse",
         {"kind": "saturate", "points": [["2025-10-20T00:00", 0], ["2025-11-04T00:00", 36], ["2025-12-09T08:00", 38],
                                         ["2025-12-09T14:00", 0]]}),
        ("20-PIC-3003", "Lift Gas Header Pressure Control", "20-V-2002", "barg", 98.0, 60.0, 12.0, 0.25, "reverse",
         {"kind": "manual", "start": "2025-11-18T06:00"}),
        ("20-LIC-2400", "Glycol Contactor Level Control", "20-V-2400", "%", 40.0, 35.0, 6.0, 0.4, "direct", None),
    ]
    loops, loop_points, loop_rows = [], {}, []  # kept apart from `points` so the other stories' draws don't move
    for ltag, ldesc, item, uom, *_ in loop_defs:
        area, func, num = ltag.split("-")
        stem = f"OKA_PP.{area}{func}{num}" if area == "10" else f"OK_GGCP:{ltag}"
        names = {r: f"{stem}.{r.upper()}" for r in ("pv", "sp", "op", "mode")}
        for r, d, u in (("pv", "Process Value", uom), ("sp", "Setpoint", uom), ("op", "Controller Output", "%"),
                        ("mode", "Mode (1 AUTO, 0 MAN)", "")):
            loop_rows.append({"tag": names[r], "descriptor": f"{ldesc} {d}", "engunits": u, "pointsource": "OPC"})
            loop_points[names[r]] = [ltag, r]
        span = {"%": (0, 100), "barg": (0, 25) if ltag == "10-PIC-2001" else (0, 150), "m3/h": (0, 600)}[uom]
        loops.append({"loop_tag": ltag, "description": ldesc, "controlled_item": item, "controller": "PID",
                      "final_element": f"{area}-{func[0]}V-{num}", "eng_units": uom,
                      "pv_range_low": span[0], "pv_range_high": span[1],
                      **{f"{r}_point": names[r] for r in names}})
    _write_csv(out / "dcs_loops.csv", loops)
    # Controller settings and step tests (#358). The DCS configuration export holds each loop's PID settings with the
    # date each took effect: commissioning values, then the changes. Story: the night shift halved the test
    # separator level controller's gain on 12 February 2025 to calm the cycling, and the level kept cycling (a sticking
    # valve isn't a tuning problem) until the valve was repaired and the gain put back on the 18th. In June 2025 the
    # controls engineer ran open-loop step tests on three fast loops (export flow, HP separator pressure, lift gas
    # header pressure): the loop in manual, the output stepped by hand, the value recorded every second. Each answers
    # as a first order process with dead time; the models are the answer key, for the fits in #359.
    tuning = []
    for ltag, *_ in loop_defs:
        kc, ti, td = {"F": (0.45, 12.0, 0.0), "P": (1.2, 90.0, 0.0), "L": (2.0, 600.0, 0.0)}[ltag.split("-")[1][0]]
        tuning.append({"setting_id": f"{ltag}-2023-01", "loop_tag": ltag, "effective_from": "2023-01-15T09:00:00",
                       "kc": kc, "ti_s": ti, "td_s": td, "changed_by": "commissioning", "reason": "as commissioned"})
    tuning += [
        {"setting_id": "10-LIC-2003-2025-02a", "loop_tag": "10-LIC-2003", "effective_from": "2025-02-12T03:20:00",
         "kc": 1.0, "ti_s": 600.0, "td_s": 0.0, "changed_by": "night shift", "reason": "level cycling, gain halved"},
        {"setting_id": "10-LIC-2003-2025-02b", "loop_tag": "10-LIC-2003", "effective_from": "2025-02-18T10:00:00",
         "kc": 2.0, "ti_s": 600.0, "td_s": 0.0, "changed_by": "controls engineer",
         "reason": "level valve repaired, gain restored under MOC-OK-0219"},
        {"setting_id": "10-FIC-1001-2025-06", "loop_tag": "10-FIC-1001", "effective_from": "2025-06-12T14:00:00",
         "kc": 0.3, "ti_s": 8.0, "td_s": 0.0, "changed_by": "controls engineer", "reason": "retuned after step test under MOC-OK-0241"}]
    _write_csv(out / "dcs_tuning.csv", tuning)
    steps = [  # test id, loop, step time, output from, to, gain (value per % output), time constant s, dead time s
        ("ST-2025-001", "10-FIC-1001", "2025-06-10T10:02:00", 72.0, 77.0, 5.2, 7.0, 2.0),
        ("ST-2025-002", "10-PIC-2001", "2025-06-10T13:02:00", 55.0, 60.0, -0.09, 40.0, 6.0),
        ("ST-2025-003", "20-PIC-3003", "2025-06-11T09:02:00", 60.0, 65.0, -0.35, 150.0, 15.0)]
    step_events, step_rows = [], []
    for tid, ltag, at, op0, op1, k, tau, dead in steps:
        t0 = datetime.fromisoformat(at)
        start, end = (t0 - timedelta(minutes=2)).isoformat(), (t0 + timedelta(minutes=13)).isoformat()
        step_events.append({"unit": ltag, "kind": "step_test", "start": start, "end": end, "at": at, "op_from": op0,
                            "op_to": op1, "k": k, "tau_s": tau, "dead_s": dead})
        step_rows.append({"test_id": tid, "loop_tag": ltag, "start": start, "end": end, "step_at": at, "op_from": op0,
                          "op_to": op1, "sample_s": 1, "done_by": "controls engineer",
                          "notes": "open loop, controller in manual, output stepped by hand"})
    _write_csv(out / "dcs_step_tests.csv", step_rows)
    (out / "answer_keys" / "step_tests.json").write_text(json.dumps(
        {tid: {"loop": ltag, "gain": round(k * (4.40287 if "-FIC-" in ltag else 14.5038), 4), "tau_s": tau,
               "dead_s": dead}  # the gain in the exported PV's unit (gpm or psi per % output)
         for tid, ltag, _, _, _, k, tau, dead in steps},
        indent=1))
    (out / "answer_keys" / "control_loops.json").write_text(json.dumps(
        {d[0]: (d[9] or {}).get("kind", "healthy") for d in loop_defs}, indent=1))
    _write_csv(out / "pi_points.csv", points + loop_rows + flare["points"])
    _write_csv(out / "oplogs.csv", sorted(logs, key=lambda r: r["timestamp"]))
    _write_csv(out / "messages.csv", messages.rows())  # free text to the IOC: mail, radio, Teams, phone (P2.8)
    (out / "answer_keys" / "messages.json").write_text(json.dumps(messages.ANSWERS, indent=1))
    _write_csv(out / "ec_downtime.csv", downtime)
    _write_csv(out / "sap_maintenance_plans.csv", plans + flare_plans)
    _write_csv(out / "lims_results.csv", lab)
    # Produced water chemistry (#368): each quarter the lab samples the water at every in-service production line's
    # arrival end, with pH and temperature read in the field. Story: J03's flowline (the wet one above) carries the
    # same water as its peers at the same temperature, so a CO2 model predicts it no worse, yet it loses wall many
    # times faster than they do: what differs is the line (it runs wetter), not the water's chemistry.
    wq_rng = random.Random(seed + 59)
    water = []
    for f in lines:
        pr = f["properties"]
        if pr["status"] != "in service" or not pr["service"].startswith("production"):
            continue
        trunk = "trunkline" in pr["service"]
        temp = wq_rng.uniform(40, 48) if trunk else wq_rng.uniform(50, 62)
        day, n = date(2024, 1, 10) + timedelta(days=wq_rng.randint(0, 20)), 0
        while day < date.fromisoformat(AS_OF):
            for analyte, unit, v, method in [
                    ("ph", "pH", 6.1 + wq_rng.gauss(0, 0.08), "field pH meter"),
                    ("sample_temperature", "degC", temp + wq_rng.gauss(0, 1.2), "field thermometer"),
                    ("chloride", "mg/L", 17500 + wq_rng.gauss(0, 700), "Mohr titration"),
                    ("bicarbonate", "mg/L", 850 + wq_rng.gauss(0, 40), "titration, APHA 2320"),
                    ("iron", "mg/L", 1.2 + wq_rng.gauss(0, 0.1), "ICP-OES")]:
                water.append({"sample_id": f"W{day:%y%m%d}-{pr['line_id'][-3:]}", "line_id": pr["line_id"],
                              "sample_point": "arrival end", "sampled_at": f"{day.isoformat()}T10:{n % 60:02d}:00",
                              "analyte": analyte, "result": f"{v:.3g}" if abs(v) < 100 else f"{v:.0f}", "unit": unit,
                              "method": method})
            day, n = day + timedelta(days=91 + wq_rng.randint(-5, 5)), n + 1
    _write_csv(out / "lims_water_chemistry.csv", water)
    (out / "answer_keys" / "co2_corrosion.json").write_text(json.dumps(
        {"out_of_step": wet_line, "why": "the wet flowline: same water and temperature as its peers, far faster wall loss"},
        indent=1))
    # LDAR surveys (#371): each quarter a contractor screens the fugitive emission components (flanges, valve packing,
    # seals, connectors) on the pumps, compressors, vessels, exchangers and turbines of the PP and GGCP with a Method 21
    # analyser; the satellites and NWP aren't in the programme, so their equipment is unsurveyed. A component leaks now
    # and then and is repaired before the next survey. Story: 20-K-2300A's dry gas seal vent leaks three surveys
    # running from Q2 2025; the 2025 Q3 survey skipped the GGCP compression trains B and C (weather). Own random stream.
    lrng = random.Random(seed + 47)
    kinds = {"K": ["dry gas seal vent", "suction flange", "discharge flange", "drain valve packing"],
             "P": ["mechanical seal", "suction flange", "discharge flange"],
             "V": ["inlet flange", "level bridle connector", "relief valve flange", "drain valve packing"],
             "E": ["inlet flange", "outlet flange", "vent valve packing"], "GT": ["fuel gas flange", "fuel valve packing"]}
    scoped = []
    for e in equipment:
        parts = e["floc"].split("-")
        if len(parts) != 3:
            continue
        func = parts[2].rstrip("0123456789ABC")
        if func in kinds:
            scoped.append((f"{parts[1]}-{func}-{parts[2][len(func):]}", parts[1], func))
    ldar, ldar_truth = [], {"repeat": {"tag": "20-K-2300A", "component": "dry gas seal vent",
                                       "surveys": ["2025-05-14", "2025-08-13", "2025-11-12"]},
                            # the flare drums were never added to the programme
                            "unsurveyed": sorted([*(t for t, a, _ in scoped if a not in ("10", "20")),
                                                  ocant_flare.KO_DRUM, ocant_flare.SEAL_DRUM]),
                            "skipped": {"survey": "2025-08-13", "tags": []}}
    for q, when in enumerate(["2024-02-14", "2024-05-15", "2024-08-14", "2024-11-13", "2025-02-12", "2025-05-14",
                              "2025-08-13", "2025-11-12"]):
        for tag, area, func in scoped:
            if area not in ("10", "20"):
                continue
            if when == "2025-08-13" and tag.startswith(("20-K-2", "20-E-2")) and tag[-1] in "BC":
                ldar_truth["skipped"]["tags"].append(tag)
                continue
            for comp in kinds[func]:
                ppm = lrng.uniform(0, 60) if lrng.random() > 0.025 else lrng.uniform(700, 18000)
                if tag == "20-K-2300A" and comp == "dry gas seal vent":
                    ppm = lrng.uniform(2500, 9000) if when >= "2025-05-01" else lrng.uniform(0, 40)
                ldar.append({"reading_id": f"LDAR-{q + 1:02d}-{tag}-{comp.replace(' ', '_')}", "survey_id": f"LDAR-{when}",
                             "tag": tag, "component": comp, "survey_date": when, "method": "Method 21",
                             "reading_ppm": f"{ppm:.0f}"})
    _write_csv(out / "inspection_readings.csv", readings)
    _write_csv(out / "ldar_surveys.csv", ldar)
    (out / "answer_keys" / "ldar.json").write_text(json.dumps(ldar_truth, indent=1))
    # The permit and obligation register (#370): the conditions of the field's environmental permits as the
    # environmental advisor keeps them, each with its owner, when it falls due and, where the permit states one, the
    # quantity and limit as written. Story: the produced water discharge permit caps oil in water at the HP separator
    # at 29 mg/L as a monthly mean and 42 mg/L in any sample, and after OK-J03-02's water breakthrough in June 2025 the
    # samples run near 47 mg/L. The dew point condition states no figure, the annual report and the flare meter
    # commitment name no measured quantity: the record can't be set beside them.
    env, adv = "OK-ENV-PW-2023", "Environmental Advisor"
    conditions = [
        {"condition_id": "PC-OK-01", "permit": env, "tag": "10-V-2001", "quantity": "oil_in_water", "limit_value": "29",
         "limit_type": "max", "unit": "mg/L", "basis": "period_mean", "frequency": "monthly", "report_due_days": "15",
         "text": "Oil in produced water discharged from the HP separator shall not exceed 29 mg/L as a monthly average."},
        {"condition_id": "PC-OK-02", "permit": env, "tag": "10-V-2001", "quantity": "oil_in_water", "limit_value": "42",
         "limit_type": "max", "unit": "mg/L", "basis": "each_sample", "frequency": "monthly", "report_due_days": "15",
         "text": "No single sample of HP separator produced water discharged shall exceed 42 mg/L oil in water."},
        {"condition_id": "PC-OK-03", "permit": env, "tag": "30-V-2002", "quantity": "oil_in_water", "limit_value": "29",
         "limit_type": "max", "unit": "mg/L", "basis": "period_mean", "frequency": "monthly", "report_due_days": "15",
         "text": "Oil in produced water discharged at satellite ST1 shall not exceed 29 mg/L as a monthly average."},
        {"condition_id": "PC-OK-04", "permit": "OK-ENV-GAS-2022", "tag": "20-V-2400", "quantity": "h2s",
         "limit_value": "30", "limit_type": "max", "unit": "ppm(v)", "basis": "each_sample", "frequency": "monthly",
         "report_due_days": "15", "text": "Hydrogen sulphide in the dry gas shall not exceed 30 ppm by volume."},
        {"condition_id": "PC-OK-05", "permit": "OK-ENV-FLR-2021", "facility": FIELD, "quantity": "flare_mscf",
         "limit_value": "106000", "limit_type": "max", "unit": "Mscf", "basis": "period_sum", "frequency": "monthly",
         "report_due_days": "10",
         "text": "Gas flared at the field shall not exceed 106,000 Mscf (106 MMscf) in any calendar month."},
        {"condition_id": "PC-OK-06", "permit": "OK-ENV-GAS-2022", "tag": "20-V-2400", "quantity": "water_dewpoint",
         "limit_value": "", "limit_type": "", "unit": "degC", "basis": "each_sample", "frequency": "monthly",
         "report_due_days": "15",
         "text": "The dry gas water dew point shall be kept below the hydrate temperature at export conditions."},
        {"condition_id": "PC-OK-07", "permit": env, "facility": FIELD, "quantity": "", "limit_value": "",
         "limit_type": "", "unit": "", "basis": "", "frequency": "annual", "report_due_days": "90",
         "text": "An annual environmental performance report shall be submitted within 90 days of the year's end."},
        {"condition_id": "PC-OK-08", "permit": "OK-ENV-FLR-2021", "facility": FIELD, "tag": ocant_flare.METER,
         "quantity": "", "limit_value": "",
         "limit_type": "", "unit": "", "basis": "", "frequency": "once", "due_date": "2025-09-30",
         "text": "A flare gas meter shall be installed on the GGCP flare by 30 September 2025."}]
    for c in conditions:
        c.update({"owner": adv, "regulator": "Ocant Environmental Authority", "status": "in force",
                  "tag": c.get("tag", ""), "well": "", "facility": c.get("facility", ""), "due_date": c.get("due_date", "")})
    _write_csv(out / "regulatory_conditions.csv", conditions)
    (out / "answer_keys" / "permit_conditions.json").write_text(json.dumps(
        {"exceeded": ["PC-OK-01", "PC-OK-02"], "within": ["PC-OK-03", "PC-OK-04"], "no_limit": ["PC-OK-06"],
         "unknown": ["PC-OK-07", "PC-OK-08"], "flare": "PC-OK-05", "breakthrough": breakthrough.isoformat()}, indent=1))
    # Condition-monitoring spectra (#367): each month a route collector takes a velocity spectrum at the drive end and
    # non-drive end bearings of every pump, exported as the peak table with the point's bearing setup (deep groove ball
    # bearings, 8 balls of 23.8 mm on a 100 mm pitch circle). Running speed, its harmonics and the impeller's vane pass
    # are always there. Story: after the May 2025 seal leak on 10-P-1001B, product got into the bearing housing; from
    # August its NDE bearing shows an outer race defect, growing at the ball pass frequency outer race and its
    # harmonics, while the overall level barely moves.
    crng = random.Random(seed + 61)
    pumps = sorted({f"{p[1]}-P-{p[2][1:]}" for p in (e["floc"].split("-") for e in equipment)
                    if len(p) == 3 and p[2].startswith("P")})
    geo = {"bearing": "6313 deep groove ball", "rolling_elements": 8, "element_diameter_mm": 23.8,
           "pitch_diameter_mm": 100.0, "contact_angle_deg": 0}
    spectra, cms_truth = [], {"tag": "10-P-1001B", "point": "NDE bearing horizontal", "defect": "bpfo",
                              "first": "2025-08", "bpfo_order": round(4 * (1 - 23.8 / 100), 3)}
    month = date(2024, 7, 1)
    while month < date.fromisoformat(AS_OF):
        for tag in pumps:
            rpm = 2975 + crng.uniform(-6, 6)
            fr = rpm / 60
            for point in ("DE bearing horizontal", "NDE bearing horizontal"):
                when = month + timedelta(days=crng.randint(3, 12))
                peaks = {fr: crng.uniform(0.7, 1.3), 2 * fr: crng.uniform(0.15, 0.3), 3 * fr: crng.uniform(0.05, 0.15),
                         6 * fr: crng.uniform(0.25, 0.5)}  # 1x, 2x, 3x and the six-vane impeller's vane pass
                for _ in range(4):  # the floor's own bumps, away from the machine's frequencies
                    peaks[crng.uniform(20, 900)] = crng.uniform(0.02, 0.08)
                if tag == cms_truth["tag"] and point == cms_truth["point"] and when >= date(2025, 8, 1):
                    grow = 1 + (when - date(2025, 8, 1)).days / 30
                    bpfo = cms_truth["bpfo_order"] * fr
                    for h, share in ((1, 1.0), (2, 0.55), (3, 0.3)):
                        peaks[h * bpfo] = 0.2 * grow * share + crng.uniform(0, 0.03)
                overall = math.sqrt(sum(a * a for a in peaks.values()) + 0.8)  # with the broadband floor
                spectra.append({"spectrum_id": f"CMS-{tag}-{'DE' if point.startswith('DE') else 'NDE'}-{when:%Y%m%d}",
                                "tag": tag, "point": point, "measured_at": f"{when.isoformat()}T10:00:00",
                                "rpm": f"{rpm:.0f}", "unit": "mm/s RMS", "overall": f"{overall:.2f}", **geo,
                                "peaks": ";".join(f"{f:.1f}:{a:.3f}" for f, a in sorted(peaks.items()))})
        month = (month + timedelta(days=32)).replace(day=1)
    _write_csv(out / "cms_spectra.csv", spectra)
    (out / "answer_keys" / "vibration_spectra.json").write_text(json.dumps(cms_truth, indent=1))
    _write_csv(out / "oem_curves.csv", curve_rows)
    _write_csv(out / "oem_compressor_maps.csv", map_rows)
    # Limits are set from the process model without its stories; AF gets its limit traits before it's written.
    model = process.ocant_model(seed, points, equipment, wells, wparams, hub, downtime, logs, oem, chokes, tests,
                               maps=maps)
    measured = process.scale_tests(model, tests)  # what a test separator measures
    # Story (#515): OK-J08-04's October 2025 test reads 45 % high on oil (the test separator's oil meter over-read
    # that day). The well didn't change: its wellhead pressure and choke say so, and November's test is normal.
    measured = [{**t, "oil_sm3d": round(float(t["oil_sm3d"]) * 1.45, 1)}
                if t["well"] == "OK-J08-04" and t["test_date"].startswith("2025-10") else t for t in measured]
    _write_csv(out / "ec_well_tests.csv", measured)
    # Pressure surveys (#364): a static (shut-in) reservoir pressure and, a week later, a flowing bottomhole pressure
    # with the rate at the time, twice a year on a dozen oil wells, all corrected to the field datum. The reservoir
    # behaves as one tank: its pressure falls with the reservoir volume produced net of the water injected, at
    # PRES_K bar per reservoir m3, from 212 barg at the start of 2024; each well sits a little above or below the field
    # average. Story: OK-J05-02 scales up from March 2025 and loses 40 % of its productivity index. Own random stream.
    prng = random.Random(seed + 43)
    by_well_tests: dict[str, list[dict]] = {}
    for t in measured:
        by_well_tests.setdefault(t["well"], []).append(t)
    net, cum_net = 0.0, {}
    for d in daily:  # an oil Sm3 makes about 2.05 reservoir m3 with its water and free gas at Ocant's cut and GOR
        net += float(d["oil_sm3"]) * 2.05 - float(d["water_inj_sm3"]) * 1.02
        cum_net[d["report_date"]] = net
    surveyed = [w["name"] for w in wells if w["type"] == "oil"][3::14][:12]
    if "OK-J05-02" not in surveyed:
        surveyed[-1] = "OK-J05-02"
    surveys, pi_truth = [], {}
    for name in surveyed:
        offset, j0 = prng.uniform(-4.0, 4.0), prng.uniform(2.0, 6.0)
        pi_truth[name] = round(j0, 2)
        for when in ("2024-01-20", "2024-07-20", "2025-01-20", "2025-07-20"):
            static = 212.0 - PRES_K * cum_net[when] + offset + prng.uniform(-0.8, 0.8)
            surveys.append({"survey_id": f"PS-{name}-{when}-S", "well": name, "survey_date": when, "kind": "static",
                            "pressure_barg": f"{static:.1f}", "oil_sm3d": "", "datum": "2450 mTVDss"})
            flowing_on = _add_days(when, 7)
            tests_before = [t for t in by_well_tests.get(name, []) if t["test_date"] <= flowing_on]
            q = float(tests_before[-1]["oil_sm3d"]) if tests_before else 0.0
            if q <= 0:
                continue
            j = j0 * (0.6 if name == "OK-J05-02" and when >= "2025-03-01" else 1.0) * prng.uniform(0.95, 1.05)
            surveys.append({"survey_id": f"PS-{name}-{flowing_on}-F", "well": name, "survey_date": flowing_on,
                            "kind": "flowing", "pressure_barg": f"{static - q / j:.1f}", "oil_sm3d": f"{q:.1f}",
                            "datum": "2450 mTVDss"})
    pressure_truth = {"k_bar_per_rm3": PRES_K, "initial_barg": 212.0, "wells": surveyed, "pi": pi_truth,
                      "damaged": {"well": "OK-J05-02", "from": "2025-03-01", "pi_factor": 0.6}}
    _write_csv(out / "ec_pressure_surveys.csv", surveys)
    (out / "answer_keys" / "pressure.json").write_text(json.dumps(pressure_truth, indent=1))
    capacity_truth = capacity.constrain(daily, measured)  # the limits bind in the history, not beside it
    _write_csv(out / "ec_day001.csv", daily)
    for name, rows in capacity.registers(seed).items():
        if name == "design_basis":  # the reservoir fluid properties from the PVT study, for voidage (#365)
            rows = [{**r, "facility": ""} for r in rows] + [
                {"reading_id": f"PVT-{FIELD}-{q}", "tag": "", "node": "", "quantity": q, "value": str(v), "unit": u,
                 "effective": "2019-03-01", "method": "pvt study", "doc_ref": "OKA-RES-PVT-2019", "facility": FIELD}
                for q, v, u in PVT]
        _write_csv(out / f"{name}.csv", rows)
    for name, rows in accounts.ledger(daily, FIELD, seed).items():  # the books, after the limits bind (#372)
        _write_csv(out / f"{name}.csv", rows)
    (out / "answer_keys" / "capacity.json").write_text(json.dumps(capacity_truth, indent=1))
    alarms, iows, limit_truth, designed = limits.ocant_limits(model, points, af, seed)
    for sheet, args in to_draw:  # the drawings show the alarm and trip settings as designed (#475)
        truth = pid.draw(out / sheet["image"], sheet, *args, data=_sheet_data(args[0], titles, designed, point_tag))
        if sheet["format"] == "smart":
            sheet["positions"] = {x["key"]: [x["x"], x["y"]] for x in truth["tags"]}
            sheet["tables"], sheet["notes"] = truth["tables"], truth["notes"][4:]  # a smart sheet exports its data
            sheet["date"] = truth["date"]
        pid_truth[sheet["sheet"]] = truth
    pfd_sheets, pfd_truth = _pfds(out, titles, designed, point_tag, random.Random(seed + 31))
    sheets += pfd_sheets
    pid_truth |= pfd_truth
    # The DCS alarm and event journal (#859) for the last months of the history, from the same model and limits.
    alarm_log = journal.journal(model, alarms, points, JOURNAL_FROM, JOURNAL_TO, _console)
    _write_csv(out / "dcs_alarms.csv", alarms + ocant_flare.alarms())
    _write_csv(out / "dcs_alarm_journal.csv", alarm_log)
    _write_csv(out / "iow_register.csv", iows)
    (out / "answer_keys" / "limits.json").write_text(json.dumps(limit_truth, indent=1))
    (out / "pi_af.json").write_text(json.dumps(af + flare["af"], indent=1))
    flare_nodes, flare_edges = ocant_flare.network()
    (out / "ec_network.json").write_text(json.dumps({"nodes": nodes + flare_nodes, "edges": edges + flare_edges},
                                                    indent=1))
    _write_csv(out / "ec_flare_allocation.csv", ocant_flare.allocation(daily, downtime, UNEXPLAINED_FLARE))
    flare_feats, flare_lines = ocant_flare.gis(_xy, len(lines) + 1)
    feats, lines = feats + flare_feats, lines + flare_lines
    (out / "pid_sheets.json").write_text(json.dumps(sheets, indent=1))
    (out / "pid_truth.json").write_text(json.dumps(pid_truth, indent=1))
    (out / "gis_facilities.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": feats}, indent=1))
    (out / "gis_pipelines.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": lines}, indent=1))
    (out / "gis_wells.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": well_feats}, indent=1))
    (out / "answer_keys" / "spatial.json").write_text(json.dumps(spatial_truth, indent=1))
    (out / "answer_keys" / "logs.json").write_text(json.dumps(log_truth, indent=1))
    (out / "answer_keys" / "work.json").write_text(json.dumps(work_truth, indent=1))
    (out / "answer_keys" / "injection.json").write_text(json.dumps(injection_truth, indent=1))
    (out / "answer_keys" / "gas_balance.json").write_text(json.dumps(gas_truth, indent=1))
    _write_csv(out / "ec_injection.csv", injection)
    (out / "answer_keys" / "assistant.json").write_text(
        json.dumps(ASSISTANT_QUESTIONS, indent=1).replace("{wet_line}", wet_line).replace("{j1202_choke}", tag_j1202))
    (out / "answer_keys" / "assistant_memory.json").write_text(json.dumps(MEMORY_QUESTIONS, indent=1))
    (out / "wells.json").write_text(json.dumps(wells, indent=1))  # scenario reference, not a source
    # How the fake historian makes process values move together (fuzer.sources.process_model); not a source.
    # Typical levels of the satellite headers' flows, which the historian draws rather than models.
    model["levels"] = [["ST1 Lift Gas Header Flow", 720.0], ["ST2 Lift Gas Header Flow", 440.0]]
    # The control loops (#355) join the model as it's written: the limits and instrument faults above don't see them.
    loop_units = {ltag: {"type": "loop", "sp": sp, "op": op, "op_swing": swing, "gain": gain, "pv_noise": 0.01 * sp}
                  for ltag, _, _, _, sp, op, swing, gain, _, _ in loop_defs}
    flare_units, flare_points, flare_events = ocant_flare.model(UNEXPLAINED_FLARE)  # joins as written, like the loops
    (out / "process_model.json").write_text(json.dumps({
        **model, "units": {**model["units"], **loop_units, **flare_units},
        "points": {**model["points"], **loop_points, **flare_points},
        "events": model["events"] + [{"unit": d[0], **d[9]} for d in loop_defs if d[9]] + step_events + flare_events
        + [{"unit": "10-FIC-1001", "kind": "retune", "at": "2025-06-12T14:00:00", "pv_noise_scale": 0.5}]}))
    # Instrument faults and interface outages over the model (#868): fuzer.sources.instruments applies them, and the
    # file is their answer key. Off alarmed and IOW points, and away from the quarter the limits are learned on.
    core = lambda t: "".join(m.groups()) if (m := re.search(r"(\d\d)[-_.]?([A-Z]+)[-_]?(\d{4})", t)) else None
    watched = ({core(a["tag"]) for a in alarms} | {core(i["tag"]) for i in iows}) - {None}
    ifaces: dict[str, list[str]] = {}
    for p in points:
        ifaces.setdefault(_interface(p["tag"]), []).append(p["tag"])
    faults = instruments.generate(
        model, points, seed + 47, datetime(2024, 6, 1), datetime(2025, 12, 20),
        avoid=[(datetime(2024, 12, 15), datetime(2025, 4, 15))],
        skip={p["tag"] for p in points if core(p["tag"]) in watched},
        interfaces={k: v for k, v in ifaces.items() if k.startswith("OK-J")})
    (out / "instrument_faults.json").write_text(json.dumps(faults, indent=1))
    (out / "answer_keys" / "curves.json").write_text(json.dumps(
        [{**curves.truth(c), "delivered_as": list(delivery[m]), "datasheet": f"DS-{m}",
          # what the datasheet shows: a pump sheet without its table draws only head and efficiency
          "on_sheet": ["head", "efficiency"] if c["kind"] == "pump" else list(c["series"])}
         for m, c in sorted(oem.items())],
        indent=1))
    from . import incoming, registers

    legacy = registers.generate(out, equipment, FIELD)  # JDE and Maximo copies of SAP items, and the match key
    incoming.generate(out, equipment, floc, [w["name"] for w in wells])
    # What a US operator's systems export: the generator works in SI, its exports are in oilfield units.
    oilfield.convert_dir(out)
    return {"asset": "ocant", "facilities": len(FACILITIES), "jackets": JACKETS, "wells": len(wells),
            "gl_wells": len(gl_wells) + sum(1 for w in wells if w["site"] == "NWP" and w["lift"] == "GL"),
            "gas_producers": len(gas_wells), "equipment": len(equipment), "flocs": len(floc), "pi_points": len(points),
            "notifications": len(notifications), "work_orders": len(orders), "downtime": len(downtime),
            "logs": len(logs), "daily_reports": len(daily), "pid_sheets": len(sheets), "documents": len(documents),
            "pipelines": len(lines), "gis_facilities": len(feats), "gis_wells": len(well_feats),
            "unlabelled_pipeline_ends": sum(1 for s in spatial_truth if s["rel"] != "located_at"),
            "well_tests": len(tests), "lab_results": len(lab), "thickness_readings": len(readings),
            "dcs_alarms": len(alarms) + len(ocant_flare.alarms()), "alarm_journal_events": len(alarm_log), "iows": len(iows), "jde_assets": legacy["jde"],
            "maximo_assets": legacy["maximo"], "match_pairs": legacy["match_pairs"]}


GUIDES = {
    "20": ("GGCP compressor trip response",
           ["20-K-2100A", "20-K-2200B", "20-K-2300A", "20-PT-3003", "20-XV-3100", "20-V-2001", "20-LT-2001"],
           ["After a trip of any compression train, watch lift gas header pressure 20-PT-3003. Below 75 barg, open "
            "the compression bypass 20-XV-3100 so lift gas keeps flowing uncompressed, and tell the PP CRO which "
            "jackets to prioritise.",
            "High vibration trip on a 2nd stage compressor such as 20-K-2200B: check bearing temperature and the "
            "vibration trend before restart. Two trips in 30 days means a bearing inspection, not another restart.",
            "High discharge temperature on a 3rd stage compressor such as 20-K-2300A: check the 3rd stage after-cooler "
            "for fouling and cooling water flow; clean it if the approach temperature is above 15 degC.",
            "Train trips on high scrubber level: check inlet separator 20-V-2001 level against the gauge glass; "
            "20-LT-2001 drifting low causes liquid carryover to the trains."]),
    "20L": ("Lift gas shortfall",
            ["20-PT-3003", "20-FT-3002", "20-XV-3100"],
            ["Signs: lift gas header 20-PT-3003 falling, GL wells on jackets losing casing pressure, oil rate down "
             "across several jackets at once rather than on one well.",
             "Causes, most likely first: a compression train trip on OK_GGCP, a gas producer on OKA_NWP down "
             "(hydrates on OK-NWP-G1, OK-NWP-G2 or OK-NWP-G3), EGP export demand taking gas.",
             "Actions: open compression bypass 20-XV-3100, cut gas export to EGP, then share lift gas to the jackets "
             "with the best oil per unit of gas (usually J07 and J12 first)."]),
    "50": ("NWP gas producer problems",
           ["50-V-2001", "50-FT-3001", "50-XV-3100"],
           ["Hydrates in a gas producer flowline (OK-NWP-G1, OK-NWP-G2, OK-NWP-G3): wellhead temperature falling, "
            "pressure rising and rate dropping. Start methanol injection and reduce the choke before shutting in.",
            "If EGP curtails export, close NWP EGP export ESDV 50-XV-3100 and send NWP gas to OK_GGCP for lift gas "
            "rather than flaring."]),
    "10": ("Production platform separation and export",
           ["10-V-2001", "10-LT-2001", "10-P-1001A", "10-P-1001B", "10-P-1001C", "10-FT-3001"],
           ["High level in HP separator 10-V-2001 after a satellite restart: slow the ST1 and ST2 ramp-up and check "
            "10-LT-2001 against the gauge glass.",
            "Seal leak on an oil export pump (10-P-1001A/B/C): start the standby pump, isolate and drain the leaking "
            "one, raise a notification."]),
}
