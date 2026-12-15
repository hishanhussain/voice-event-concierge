"""Turn the files in data/ into chunks for hybrid search.

One chunk per agenda row (speaker names joined in), per speaker, per exhibitor
and per FAQ, plus the venue guide PDF split by heading. Every chunk starts with
a short fact header line, so keyword search and the model see the key facts
even when the passage is read on its own.

(source_file, source_ref) is the stable key: ingest.py upserts on it.
"""

from __future__ import annotations

import csv
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import pymupdf

AGENDA = "agenda.csv"
SPEAKERS = "speakers.md"
EXHIBITORS = "exhibitors.csv"
FAQS = "faqs.md"
VENUE_GUIDE = "venue-guide.pdf"

# Every file ingest expects in data/. README.md is about the dataset, not the event.
SOURCE_FILES = (AGENDA, SPEAKERS, EXHIBITORS, FAQS, VENUE_GUIDE)

# Rough token budget for one PDF chunk. A section longer than this is split at
# paragraph breaks. 4 characters per token is a fair average for English.
MAX_PDF_CHUNK_TOKENS = 400

ARABIC_RE = re.compile(r"[؀-ۿ]")


@dataclass(frozen=True)
class Chunk:
    source_file: str
    source_ref: str
    lang: str  # 'en' or 'ar'
    content: str

    @property
    def key(self) -> tuple[str, str]:
        return (self.source_file, self.source_ref)


def estimate_tokens(text: str) -> int:
    """Cheap token estimate (about 4 characters a token), for budgets and the summary."""
    return max(1, round(len(text) / 4))


def detect_lang(text: str) -> str:
    return "ar" if ARABIC_RE.search(text) else "en"


# ---------------------------------------------------------------------------
# speakers.md
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class Speaker:
    speaker_id: str
    name: str
    role: str  # "Head of Applied AI, Qamar Analytics"
    bio: str  # the full paragraph, role sentence included
    session_ids: tuple[str, ...]


SPEAKER_HEADING_RE = re.compile(r"^##\s+(S\d{2})\s*·\s*(.+?)\s*$")
SESSION_ID_RE = re.compile(r"\bD\d+-\d{2}\b")


def parse_speakers(path: Path) -> list[Speaker]:
    speakers: list[Speaker] = []
    current: tuple[str, str] | None = None
    body: list[str] = []
    sessions: tuple[str, ...] = ()

    def flush() -> None:
        if current is None:
            return
        bio = " ".join(body).strip()
        role = bio.split(". ", 1)[0].rstrip(".")
        speakers.append(Speaker(current[0], current[1], role, bio, sessions))

    for line in path.read_text(encoding="utf-8").splitlines():
        heading = SPEAKER_HEADING_RE.match(line)
        if heading:
            flush()
            current = (heading.group(1), heading.group(2))
            body, sessions = [], ()
        elif current is not None and line.startswith("Sessions:"):
            sessions = tuple(SESSION_ID_RE.findall(line))
        elif current is not None and line.strip():
            body.append(line.strip())
    flush()
    return speakers


# ---------------------------------------------------------------------------
# agenda.csv
# ---------------------------------------------------------------------------

def read_agenda(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def _short_date(iso: str) -> str:
    return date.fromisoformat(iso).strftime("%d %b").lstrip("0")  # "17 Mar"


def _long_date(iso: str) -> str:
    d = date.fromisoformat(iso)
    return f"{d.strftime('%A')} {d.day} {d.strftime('%B %Y')}"  # "Wednesday 17 March 2027"


def _speaker_ids(row: dict[str, str]) -> list[str]:
    return [s.strip() for s in row["speaker_ids"].split(";") if s.strip()]


def chunk_agenda(rows: list[dict[str, str]], speakers: dict[str, Speaker]) -> list[Chunk]:
    chunks = []
    for row in rows:
        sid = row["session_id"]
        header = f"Session {sid} · {row['room']} · {_short_date(row['date'])} {row['start']}-{row['end']}"
        lines = [
            header,
            row["title"],
            f"Day {row['day']}, {_long_date(row['date'])}, {row['start']} to {row['end']} "
            f"(Gulf Standard Time). Track: {row['track']}. Room: {row['room']}.",
        ]
        people = []
        for spk_id in _speaker_ids(row):
            if spk_id not in speakers:
                raise ValueError(f"{AGENDA} {sid}: unknown speaker id {spk_id}")
            s = speakers[spk_id]
            people.append(f"{s.name} ({s.role})")
        if people:
            label = "Speaker" if len(people) == 1 else "Speakers"
            lines.append(f"{label}: {'; '.join(people)}.")
        if row["description"].strip():
            lines.append(row["description"].strip())
        chunks.append(Chunk(AGENDA, sid, "en", "\n".join(lines)))
    return chunks


def chunk_speakers(speakers: list[Speaker], agenda: dict[str, dict[str, str]]) -> list[Chunk]:
    chunks = []
    for s in speakers:
        lines = [f"Speaker {s.speaker_id} · {s.name} · {s.role}", s.bio]
        talks = []
        for sid in s.session_ids:
            if sid not in agenda:
                raise ValueError(f"{SPEAKERS} {s.speaker_id}: unknown session id {sid}")
            row = agenda[sid]
            talks.append(
                f"{sid} {row['title']} ({_short_date(row['date'])} {row['start']}-{row['end']}, {row['room']})"
            )
        if talks:
            lines.append("Sessions: " + "; ".join(talks) + ".")
        chunks.append(Chunk(SPEAKERS, s.speaker_id, "en", "\n".join(lines)))
    return chunks


# ---------------------------------------------------------------------------
# exhibitors.csv
# ---------------------------------------------------------------------------

def chunk_exhibitors(path: Path) -> list[Chunk]:
    with path.open(encoding="utf-8", newline="") as f:
        rows = list(csv.DictReader(f))
    chunks = []
    for row in rows:
        where = f"{row['hall']}, booth {row['booth']}"
        content = "\n".join([
            f"Exhibitor {row['exhibitor_id']} · {row['name']} · {where}",
            f"{row['name']} ({row['category']}) is at booth {row['booth']} in {row['hall']}.",
            row["description"].strip(),
        ])
        chunks.append(Chunk(EXHIBITORS, row["exhibitor_id"], "en", content))
    return chunks


# ---------------------------------------------------------------------------
# faqs.md
# ---------------------------------------------------------------------------

def chunk_faqs(path: Path) -> list[Chunk]:
    """One chunk per '## question'. FAQs are numbered in file order: FAQ 1, FAQ 2, ..."""
    items: list[tuple[str, list[str]]] = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("## "):
            items.append((line[3:].strip(), []))
        elif items and line.strip():
            items[-1][1].append(line.strip())

    chunks = []
    for n, (question, answer_lines) in enumerate(items, start=1):
        lang = detect_lang(question)
        label = "الأسئلة الشائعة" if lang == "ar" else "FAQ"
        content = "\n".join([f"{label} · {question}", " ".join(answer_lines)])
        chunks.append(Chunk(FAQS, f"FAQ {n}", lang, content))
    return chunks


# ---------------------------------------------------------------------------
# venue-guide.pdf
# ---------------------------------------------------------------------------

@dataclass
class _Section:
    heading: str
    page: int
    paragraphs: list[str]


def _line_text(line: dict) -> str:
    return "".join(span["text"] for span in line["spans"]).strip()


def _line_size(line: dict) -> float:
    return max(span["size"] for span in line["spans"])


def _inside(bbox: tuple[float, ...], area: tuple[float, ...]) -> bool:
    x0, y0, x1, y1 = bbox
    return x0 >= area[0] - 1 and y0 >= area[1] - 1 and x1 <= area[2] + 1 and y1 <= area[3] + 1


def _table_paragraphs(rows: list[list[str | None]]) -> list[str]:
    """['Space','Where','Capacity'] + rows -> 'Main Stage: Hall A, ground floor. Capacity: 800 seats.'"""
    header = [(c or "").strip() for c in rows[0]]
    out = []
    for row in rows[1:]:
        cells = [(c or "").strip() for c in row]
        rest = [f"{h}: {v}" for h, v in zip(header[1:], cells[1:]) if v]
        out.append(f"{cells[0]}: " + ". ".join(rest) + ".")
    return out


def parse_pdf_sections(path: Path) -> tuple[str, list[_Section]]:
    """Split the PDF into (title, sections) using font size.

    The biggest text on page 1 is the title, text bigger than the body is a
    heading, everything else is body. Each text block is one paragraph, and a
    table becomes one 'Name: Column: value.' paragraph per row.
    """
    # Items in reading order: (page, top y, kind, payload, block id).
    # kind is "line" (payload = (size, text)) or "table" (payload = paragraphs).
    items: list[tuple[int, float, str, object, int]] = []
    with pymupdf.open(path) as doc:
        for page in doc:
            pno = page.number + 1
            areas = []
            for table in page.find_tables().tables:
                areas.append(tuple(table.bbox))
                items.append((pno, table.bbox[1], "table", _table_paragraphs(table.extract()), -1))
            for b_no, block in enumerate(page.get_text("dict")["blocks"]):
                for line in block.get("lines", []):
                    text = _line_text(line)
                    if text and not any(_inside(tuple(line["bbox"]), a) for a in areas):
                        items.append((pno, line["bbox"][1], "line", (_line_size(line), text), b_no))
    items.sort(key=lambda it: (it[0], it[1]))

    sizes = [it[3][0] for it in items if it[2] == "line"]  # type: ignore[index]
    body_size, title_size = min(sizes), max(sizes)

    title = ""
    preamble: list[str] = []
    sections: list[_Section] = []
    last_block: tuple[int, int] | None = None

    for pno, _, kind, payload, b_no in items:
        target = sections[-1].paragraphs if sections else preamble
        if kind == "table":
            target.extend(payload)  # type: ignore[arg-type]
            last_block = None
            continue
        size, text = payload  # type: ignore[misc]
        if pno == 1 and not title and size >= title_size:
            title = text
        elif size > body_size + 1:
            sections.append(_Section(text, pno, []))
            last_block = None
        elif last_block == (pno, b_no) and target:
            target[-1] = f"{target[-1]} {text}"  # wrapped line of the same paragraph
        else:
            target.append(text)
            last_block = (pno, b_no)

    # The sentence under the title is about the event, not one section: fold it into the first.
    if preamble and sections:
        sections[0].paragraphs[:0] = preamble
    return title, sections


def _split_by_budget(paragraphs: list[str], max_tokens: int) -> list[list[str]]:
    parts: list[list[str]] = [[]]
    for para in paragraphs:
        if parts[-1] and estimate_tokens(" ".join(parts[-1] + [para])) > max_tokens:
            parts.append([])
        parts[-1].append(para)
    return parts


def chunk_venue_guide(path: Path) -> list[Chunk]:
    title, sections = parse_pdf_sections(path)
    doc_name = title.split(":", 1)[0].strip() or "Venue guide"  # "Venue guide"
    chunks = []
    for section in sections:
        parts = _split_by_budget(section.paragraphs, MAX_PDF_CHUNK_TOKENS)
        for i, paragraphs in enumerate(parts, start=1):
            suffix = f" (part {i})" if len(parts) > 1 else ""
            ref = f"page {section.page}: {section.heading}{suffix}"
            header = f"{doc_name} · page {section.page} · {section.heading}{suffix}"
            content = "\n".join([header, *paragraphs])
            chunks.append(Chunk(VENUE_GUIDE, ref, detect_lang(content), content))
    return chunks


# ---------------------------------------------------------------------------
# Everything
# ---------------------------------------------------------------------------

def build_chunks(data_dir: Path) -> list[Chunk]:
    missing = [name for name in SOURCE_FILES if not (data_dir / name).is_file()]
    if missing:
        raise FileNotFoundError(f"missing in {data_dir}: {', '.join(missing)}")

    speakers = parse_speakers(data_dir / SPEAKERS)
    agenda_rows = read_agenda(data_dir / AGENDA)
    by_speaker = {s.speaker_id: s for s in speakers}
    by_session = {r["session_id"]: r for r in agenda_rows}

    chunks = [
        *chunk_agenda(agenda_rows, by_speaker),
        *chunk_speakers(speakers, by_session),
        *chunk_exhibitors(data_dir / EXHIBITORS),
        *chunk_faqs(data_dir / FAQS),
        *chunk_venue_guide(data_dir / VENUE_GUIDE),
    ]
    keys = [c.key for c in chunks]
    dupes = {k for k in keys if keys.count(k) > 1}
    if dupes:
        raise ValueError(f"duplicate chunk keys: {sorted(dupes)}")
    return chunks
