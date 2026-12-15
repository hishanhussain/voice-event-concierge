"""Chunk counts and content for the real files in data/ (no network)."""

from collections import Counter
from pathlib import Path

import pytest

from chunkers import AGENDA, EXHIBITORS, FAQS, SPEAKERS, VENUE_GUIDE, build_chunks

DATA = Path(__file__).resolve().parents[2] / "data"


@pytest.fixture(scope="module")
def chunks():
    return build_chunks(DATA)


@pytest.fixture(scope="module")
def by_key(chunks):
    return {c.key: c for c in chunks}


def test_chunk_counts_per_file(chunks):
    counts = Counter(c.source_file for c in chunks)
    assert counts == {AGENDA: 22, SPEAKERS: 12, EXHIBITORS: 25, FAQS: 18, VENUE_GUIDE: 7}
    assert len(chunks) == 84


def test_faq_languages(chunks):
    langs = Counter(c.lang for c in chunks if c.source_file == FAQS)
    assert langs == {"en": 15, "ar": 3}
    arabic_refs = [c.source_ref for c in chunks if c.lang == "ar"]
    assert arabic_refs == ["FAQ 16", "FAQ 17", "FAQ 18"]  # only FAQs are Arabic


def test_keys_are_unique_and_stable(chunks):
    keys = [c.key for c in chunks]
    assert len(set(keys)) == len(keys)
    assert build_chunks(DATA) == chunks  # same input, same chunks


def test_agenda_header_and_speakers_joined(by_key):
    workshop = by_key[(AGENDA, "D1-09")].content
    assert workshop.splitlines()[0] == "Session D1-09 · Workshop Room · 17 Mar 13:30-15:00"
    assert "Hassan Rahimi (Principal Engineer, Sadeem Cloud)" in workshop

    panel = by_key[(AGENDA, "D1-06")].content
    assert "Ahmed Bakr" in panel and "Layla Haddad" in panel

    lunch = by_key[(AGENDA, "D1-07")].content
    assert "Food Court (Hall B)" in lunch and "Speaker" not in lunch


def test_speaker_chunk_lists_session_titles(by_key):
    layla = by_key[(SPEAKERS, "S01")].content
    assert layla.startswith("Speaker S01 · Layla Haddad · Head of Applied AI, Qamar Analytics")
    for sid in ("D1-06", "D1-08", "D2-08"):
        assert sid in layla
    assert "Workshop: Prompt and eval clinic" in layla


def test_exhibitor_header(by_key):
    assert by_key[(EXHIBITORS, "E03")].content.startswith("Exhibitor E03 · Kiosklab · Hall A, booth A03")
    assert "Startup Alley (Hall B), booth SA01" in by_key[(EXHIBITORS, "E21")].content


def test_arabic_faq_kept_whole(by_key):
    parking = by_key[(FAQS, "FAQ 17")]
    assert parking.lang == "ar"
    assert "P1" in parking.content and "30" in parking.content
    assert parking.content.startswith("الأسئلة الشائعة · أين يمكنني ركن سيارتي؟")


def test_venue_guide_split_by_heading_with_pages(chunks):
    refs = [c.source_ref for c in chunks if c.source_file == VENUE_GUIDE]
    assert refs == [
        "page 1: Getting there",
        "page 1: Entrances",
        "page 1: Opening hours",
        "page 1: Moving between halls",
        "page 2: Rooms and spaces",
        "page 2: Exhibition booths",
        "page 2: Safety",
    ]


def test_venue_guide_table_rows_readable(by_key):
    rooms = by_key[(VENUE_GUIDE, "page 2: Rooms and spaces")].content
    assert rooms.startswith("Venue guide · page 2 · Rooms and spaces")
    assert "Workshop Room: Where: Hall A mezzanine. Capacity: 30 seats." in rooms
    assert "Terrace: Where: Roof of Hall B, lifts next to the Food Court. Capacity: 300 standing." in rooms


def test_every_chunk_has_header_and_body(chunks):
    for c in chunks:
        lines = c.content.splitlines()
        assert len(lines) >= 2, c.key
        assert " · " in lines[0], c.key
        assert len(c.content) < 2000, c.key  # well under the ~400 token budget
