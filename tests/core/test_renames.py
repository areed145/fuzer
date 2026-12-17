"""A renamed project's database follows it: every spelling of the old name, as a word, in text, JSON and arrays,
keys and the rows that point at them together (core/renames.py; Okan became Ocant)."""

import pytest

from fuzer.core import db, renames

pytestmark = pytest.mark.integration


@pytest.fixture()
def conn():
    with db.connect() as c:
        db.reset(c)
        c.execute("create schema rn")
        c.execute("create table rn.tag (id text primary key, label text)")
        c.execute("create table rn.note (id serial primary key, tag text references rn.tag (id), "
                  "body jsonb, words text[], dagster_like text)")
        c.execute("insert into rn.tag values ('OKAN-20-K2200B', 'Okan train B'), ('SPOKANE-1', 'Spokane')")
        c.execute("""insert into rn.note (tag, body, words) values
                     ('OKAN-20-K2200B', '{"path": "data/okan", "well": "OKAN_J07_03"}', '{fz-okan,tokens,Okan}')""")
        c.commit()
        yield c
        c.rollback()
        c.execute("drop schema rn cascade")
        c.commit()


def test_renames_every_spelling_as_a_word(conn):
    done = renames.rename(conn, "okan", "ocant")
    assert done["rows"] >= 3
    assert conn.execute("select id, label from rn.tag order by id").fetchall() == [
        {"id": "OCANT-20-K2200B", "label": "Ocant train B"}, {"id": "SPOKANE-1", "label": "Spokane"}]
    note = conn.execute("select tag, body, words from rn.note").fetchone()
    assert note == {"tag": "OCANT-20-K2200B", "body": {"path": "data/ocant", "well": "OCANT_J07_03"},
                    "words": ["fz-ocant", "tokens", "Ocant"]}


def test_keeps_the_foreign_keys(conn):
    renames.rename(conn, "okan", "ocant")
    with pytest.raises(Exception, match="foreign key"):
        conn.execute("insert into rn.note (tag) values ('OKAN-20-K2200B')")
    conn.rollback()


def test_a_second_run_changes_nothing(conn):
    renames.rename(conn, "okan", "ocant")
    assert renames.rename(conn, "okan", "ocant")["rows"] == 0


def test_deploy_finds_a_renamed_bundle_by_its_old_folder():
    """A host that still starts the image with the old bundle folder starts from the renamed one."""
    from fuzer.cli.deploy import bundle_folder
    from fuzer.resources import BUNDLES

    assert bundle_folder(str(BUNDLES / "okan")) == BUNDLES / "ocant"
    assert bundle_folder(str(BUNDLES / "ocant")) == BUNDLES / "ocant"
    assert bundle_folder(str(BUNDLES / "nowhere")) == BUNDLES / "nowhere"
