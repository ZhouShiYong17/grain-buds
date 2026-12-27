"""Geometric layout analysis shared by text-PDF and OCR extraction.

Words (with boxes) -> lines -> segments (column-separated runs of words)."""
from __future__ import annotations

import re
from dataclasses import dataclass, field


@dataclass
class Word:
    x0: float
    y0: float
    x1: float
    y1: float
    text: str
    conf: float = 1.0

    @property
    def yc(self) -> float:
        return (self.y0 + self.y1) / 2

    @property
    def h(self) -> float:
        return max(1.0, self.y1 - self.y0)


@dataclass
class Segment:
    x0: float
    x1: float
    text: str
    conf: float = 1.0


@dataclass
class Line:
    page: int
    y0: float
    y1: float
    segments: list[Segment] = field(default_factory=list)
    conf: float = 1.0

    @property
    def text(self) -> str:
        return " ".join(s.text for s in self.segments)

    @property
    def bbox(self) -> list[float]:
        return [min(s.x0 for s in self.segments), self.y0, max(s.x1 for s in self.segments), self.y1]


def group_lines(words: list[Word], page: int, gap_factor: float = 1.2) -> list[Line]:
    """Cluster words into lines by vertical overlap, then merge words into segments when the
    horizontal gap is small relative to text height."""
    words = [w for w in words if w.text and w.text.strip()]
    words.sort(key=lambda w: (round(w.yc, 1), w.x0))
    rows: list[list[Word]] = []
    for w in words:
        placed = False
        for row in rows[-4:]:
            ref = row[0]
            tol = 0.55 * max(ref.h, w.h)
            if abs(ref.yc - w.yc) <= tol:
                row.append(w)
                placed = True
                break
        if not placed:
            rows.append([w])
    lines: list[Line] = []
    for row in rows:
        row.sort(key=lambda w: w.x0)
        segs: list[Segment] = []
        cur: list[Word] = []
        for w in row:
            if cur:
                gap = w.x0 - cur[-1].x1
                hgt = max(cur[-1].h, w.h)
                if gap > gap_factor * hgt:
                    segs.append(_seg(cur))
                    cur = []
            cur.append(w)
        if cur:
            segs.append(_seg(cur))
        lines.append(Line(page=page, y0=min(w.y0 for w in row), y1=max(w.y1 for w in row), segments=segs,
                          conf=min(w.conf for w in row)))
    lines.sort(key=lambda ln: ln.y0)
    return lines


def _seg(words: list[Word]) -> Segment:
    return Segment(words[0].x0, words[-1].x1, " ".join(w.text for w in words), min(w.conf for w in words))


# ------------------------------------------------------------------- header / column detection
ROLE_ALIASES: dict[str, list[str]] = {
    "date": ["transaction date", "trans date", "txn date", "date", "trans. date", "tran date", "交易日期", "日期"],
    "posting_date": ["posting date", "post date", "value date", "posted date", "settlement date", "记账日期", "起息日"],
    "description": ["description of transaction", "transaction details", "description", "details", "particulars",
                    "transaction", "narrative", "remarks", "摘要", "交易描述", "描述"],
    "debit": ["withdrawals", "withdrawal", "debit amount", "debits", "debit", "withdrawal (-)", "money out", "支出", "借方"],
    "credit": ["deposits", "deposit", "credit amount", "credits", "credit", "deposit (+)", "money in", "存入", "贷方"],
    "amount": ["transaction amount", "amount (sgd)", "amount (s$)", "amount sgd", "amount", "金额"],
    "balance": ["balance", "running balance", "balance (sgd)", "余额"],
    "reference": ["reference", "ref", "cheque", "cheque no", "chq no", "参考号"],
    "foreign": ["foreign currency", "foreign amount", "original amount", "fcy amount"],
}


def norm(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip().lower().replace("’", "'"))


def match_role(text: str) -> str | None:
    t = norm(text).rstrip(":")
    t = re.sub(r"\s*\((s\$|sgd|\$|usd|[a-z]{3})\)\s*$", "", t) or t
    compact = t.replace(" ", "")   # OCR often drops the spaces in headers ("PostDate", "DescriptionofTransaction")
    best, best_len = None, 0
    for role, aliases in ROLE_ALIASES.items():
        for a in aliases:
            a2 = re.sub(r"\s*\((s\$|sgd|\$)\)\s*$", "", a)
            if t == a or t == a2 or (t.startswith(a2) and len(a2) >= 4) or compact == a2.replace(" ", ""):
                if len(a2) > best_len:
                    best, best_len = role, len(a2)
    return best


@dataclass
class Column:
    role: str
    x0: float
    x1: float


def detect_header(line: Line) -> list[Column] | None:
    """A header line maps >=3 segments to roles including a date and an amount-like role."""
    cols: list[Column] = []
    for seg in line.segments:
        role = match_role(seg.text)
        if role is None:
            # combined header segments such as "Date Description" when columns are close
            parts = seg.text.split()
            sub = [match_role(p) for p in parts]
            if parts and all(sub) and len(set(sub)) == len(sub):
                width = (seg.x1 - seg.x0) / len(parts)
                for i, r in enumerate(sub):
                    cols.append(Column(r, seg.x0 + i * width, seg.x0 + (i + 1) * width))
            continue
        if role == "date" and any(c.role == "date" for c in cols):
            role = "posting_date"
        cols.append(Column(role, seg.x0, seg.x1))
    roles = {c.role for c in cols}
    if "date" in roles and roles & {"debit", "credit", "amount"} and len(cols) >= 3:
        return sorted(cols, key=lambda c: c.x0)
    return None


def assign_amount_column(seg: Segment, cols: list[Column]) -> str | None:
    """Amounts are right-aligned: choose the amount-type column whose right edge is closest."""
    best, best_d = None, None
    for c in cols:
        if c.role not in ("debit", "credit", "amount", "balance", "foreign"):
            continue
        # A value never belongs to a column whose heading starts to the right of where the value ends. With
        # left-aligned headings ("Withdrawals | Deposit" in OCBC card history) a right-aligned withdrawal ends
        # just before "Deposit" begins and is otherwise closer to it.
        if c.x0 > seg.x1:
            continue
        # allow generous tolerance; use right edges and centres
        d = min(abs(seg.x1 - c.x1), abs((seg.x0 + seg.x1) / 2 - (c.x0 + c.x1) / 2))
        if best_d is None or d < best_d:
            best, best_d = c.role, d
    if best_d is not None and best_d > 120:
        return None
    return best
