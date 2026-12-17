"""Operational against accounting volumes, and unit cost (P7.5c, #372), on the Ocant field. Ocant's books close each
month a little under the daily sum; August 2025's oil is booked 3.2 % under it (the export meter was proved
mid-month), and December 2025 isn't closed. Logistics is billed in NGN, the rest in USD."""

from fastapi.testclient import TestClient
from psycopg.types.json import Jsonb

from fuzer.agents import mcp_server
from fuzer.analysis import accounting
from fuzer.plots import general


def _month(out, period, product="oil"):
    return next(m for m in out["months"] if m["period"] == period and m["product"] == product)


def test_differences_cite_both_sources_and_periods(ocant_db):
    conn = ocant_db.conn
    out = accounting.reconcile(conn)  # the year to Ocant's latest daily report
    assert out["summary"]["differs"] == 1 and out["summary"]["agrees"] >= 12
    aug = _month(out, "2025-08")
    assert aug["verdict"] == "differs" and 2.5 < aug["difference_pct"] < 4.0
    acct, op = aug["accounting"], aug["operational"]
    assert acct["source"] == accounting.ACCOUNTING and op["source"] == accounting.OPERATIONAL
    assert (acct["since"], acct["through"]) == ("2025-08-01", "2025-08-31")
    assert (op["since"], op["through"], op["days"]) == ("2025-08-01", "2025-08-31", 31)
    assert acct["record"].startswith("fz-accounting_volume") and len(op["refs"]) == 31
    assert "proved" in acct["comment"]
    assert aug["difference"] == op["value"] - acct["value"]  # the difference is shown, neither figure restated
    # the gas that month agrees: only the oil meter was proved
    assert _month(out, "2025-06", "gas")["verdict"] == "agrees"
    # December isn't closed, and its daily reports stop a day short: preliminary, with the gap said
    dec = _month(out, "2025-12")
    assert dec["verdict"] == "preliminary" and "30 of its 31 days" in dec["why"]
    conn.rollback()


def test_months_that_cant_be_compared_say_why(ocant_db):
    conn = ocant_db.conn
    # a closed month missing a daily report is incomplete, never compared on a short sum
    day = conn.execute("select fuzer_id from golden where field = 'report_date' and value #>> '{}' = '2025-10-15'"
                       ).fetchone()["fuzer_id"]
    conn.execute("update entity set retired_at = now() where fuzer_id = %s", (day,))
    oct_ = _month(accounting.reconcile(conn), "2025-10")
    assert oct_["verdict"] == "incomplete" and "30 of the 31 days" in oct_["why"]
    # a month with daily reports and no accounted volume is listed, not dropped
    sep = conn.execute("select fuzer_id from golden where field = 'description' and value #>> '{}' = "
                       "'Accounted oil 2025-09'").fetchone()["fuzer_id"]
    conn.execute("update entity set retired_at = now() where fuzer_id = %s", (sep,))
    s = _month(accounting.reconcile(conn), "2025-09")
    assert s["verdict"] == "no_accounting" and s["accounting"] is None and s["operational"]["days"] == 30
    conn.rollback()


def test_a_rolled_demonstration_names_months_by_their_dates_and_never_lists_a_compared_day_again(ocant_db):
    """#1349: a rolling demonstration moves every date by the days since its exports were written but not the period
    label beside them, so a '2025-12' booking covered a 2026 window, and the calendar months it covered were listed
    again as having no accounted volume beside the months said to agree."""
    conn = ocant_db.conn
    conn.execute("""
        update golden g set value = to_jsonb(((g.value #>> '{}')::date + 330)::text)
        from entity e where e.fuzer_id = g.fuzer_id and (e.kind = 'production_day' and g.field = 'report_date'
              or e.kind = 'accounting_volume' and g.field in ('period_start', 'period_end'))""")
    out = accounting.reconcile(conn, "2026-01-01", "2026-12-01")
    booked = [m for m in out["months"] if m["accounting"]]
    assert booked and all(m["period"] == m["accounting"]["since"][:7] for m in booked)
    spans = {(m["product"], m["accounting"]["since"], m["accounting"]["through"]) for m in booked}
    for m in out["months"]:
        if m["verdict"] == "no_accounting":  # only days no accounting period covers
            assert not any(p == m["product"] and a <= m["operational"]["since"] <= b for p, a, b in spans), m
    s = out["summary"]
    assert s["not_compared"] == s["incomplete"] + s["no_accounting"] + s["no_operational"]
    conn.rollback()


def test_a_frozen_daily_reading_is_never_summed_against_the_books(ocant_db):
    """Tour G (G18): the daily report reads Ocant's gas as unknown, the same 109,476 Mscf every day, while Against the
    accounts summed it month by month (3,284,280 Mscf) and called it agreeing with the books. A month whose daily
    figure is frozen isn't compared: no sum, no difference, and why."""
    out = accounting.reconcile(ocant_db.conn)
    nov = _month(out, "2025-11", "gas")
    assert nov["verdict"] == "incomplete" and nov["operational"]["value"] is None and nov["difference"] is None
    assert "gives the same 109,476 Mscf: the reading looks frozen" in nov["why"], nov["why"]
    assert nov["accounting"]["value"] and nov["operational"]["days"] == 30  # the books and the reports, both cited
    assert _month(out, "2025-11")["verdict"] == "agrees"  # the oil, which moves, is compared
    assert out["summary"]["not_compared"] >= sum(m["verdict"] == "incomplete" for m in out["months"])
    ocant_db.conn.rollback()


def test_a_period_still_open_counts_only_the_days_that_have_passed(ocant_db):
    """Tour G (G18): on the rolled demonstration the open month's books run to today, so November read "daily reports
    cover 30 of its 31 days" when every day that could have a report had one."""
    from datetime import date, timedelta

    from fuzer.core import clock

    conn = ocant_db.conn
    shift = (clock.today() - date(2025, 12, 31)).days  # the books' open month ends today, as a rolled facility's does
    conn.execute("""
        update golden g set value = to_jsonb(((g.value #>> '{}')::date + %s)::text)
        from entity e where e.fuzer_id = g.fuzer_id and (e.kind = 'production_day' and g.field = 'report_date'
              or e.kind = 'accounting_volume' and g.field in ('period_start', 'period_end'))""", (shift,))
    since = (date(2025, 12, 1) + timedelta(days=shift)).isoformat()
    out = accounting.reconcile(conn, since, (clock.today() + timedelta(days=1)).isoformat())
    open_ = next(m for m in out["months"] if m["accounting"] and m["product"] == "oil")
    assert open_["verdict"] == "preliminary" and "of its" not in open_["why"], open_["why"]
    conn.rollback()


def test_unit_cost_keeps_currencies_apart(ocant_db):
    conn = ocant_db.conn
    out = accounting.unit_cost(conn)
    assert out["currencies"] == ["NGN", "USD"] and set(out["window"]) == {"NGN", "USD"}
    nov = [m for m in out["months"] if m["period"] == "2025-11"]
    assert {m["currency"] for m in nov} == {"NGN", "USD"}
    usd = next(m for m in nov if m["currency"] == "USD")
    assert abs(usd["per_bbl"] - usd["cost"] / usd["oil_bbl"]) < 0.01
    assert "Logistics" not in usd["by_element"]  # billed in NGN, never added to the USD
    # a month whose oil isn't closed has no unit cost
    oil = conn.execute("select fuzer_id from golden where field = 'description' and value #>> '{}' = "
                       "'Accounted oil 2025-11'").fetchone()["fuzer_id"]
    conn.execute("insert into golden (fuzer_id, field, value, source, rule) values (%s, 'status', %s, 'test', 'test') "
                 "on conflict (fuzer_id, field) do update set value = excluded.value", (oil, Jsonb("preliminary")))
    nov2 = next(m for m in accounting.unit_cost(conn)["months"] if m["period"] == "2025-11" and m["currency"] == "USD")
    assert nov2["per_bbl"] is None and "isn't closed" in nov2["why_unknown"]
    conn.rollback()


def test_accounting_reaches_people_and_agents(ocant_db):
    from fuzer import api
    r = TestClient(api.app).get("/plant/accounting")
    assert r.status_code == 200, r.text
    assert r.json()["reconciliation"]["summary"]["differs"] == 1 and r.json()["unit_cost"]["window"]
    assert mcp_server.accounting_reconciliation()["months"]
    assert mcp_server.unit_cost()["currencies"] == ["NGN", "USD"]
    fig = general.reconciliation(ocant_db.conn)
    assert fig.summary["differs"][0]["period"] == "2025-08"
    assert any(m["verdict"] == "preliminary" for m in accounting.reconcile(ocant_db.conn)["months"])
    ocant_db.conn.rollback()
