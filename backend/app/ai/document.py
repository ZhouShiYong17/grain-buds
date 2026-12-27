"""Subscription-led extraction. The model selects source cells, never supplies values."""
import json
import re

from app.ai import manager
from app.ai.base import AIError
from app.importing.banks.profiles import OPENING_RE, CLOSING_RE, FOREIGN_RE
from app.importing.dates import starts_with_date, parse_date
from app.importing.layout import assign_amount_column, detect_header
from app.importing.model import ParsedRecord
from app.importing.statement_parser import parse_lines
from app.money import looks_like_amount, parse_amount

SYSTEM = """Extract bank transactions from numbered, anonymised PDF rows.
DATE marks a date cell. Standalone DATE headings apply to subsequent transactions across pages.
Each amounts array lists money cells in print order with column role and sign marker.
For EVERY line containing amounts, output exactly one string "line,dateLine,cell,D" using
1-based line IDs and 1-based index in amounts, D for debit or C for credit. Use the date on
the transaction line if present. Exclude statement summaries, totals, limits, balances,
due dates and nontransactions by outputting "line,0,0,X". Never use the running balance.
Bank signed histories: NEG/DR debit, plain positive credit. Cards: plain purchases debit,
CR or negative credits and payments credit. Debit/credit column headers take precedence.
Return only target lines, in order, without spaces. Example: {"rows":["3,2,1,D","4,0,0,X"]}."""
SCHEMA = {"type": "object", "properties": {"rows": {"type": "array", "items": {"type": "string"}}},
          "required": ["rows"]}
INVALID = "Subscription extraction could not be verified. No transactions saved. / 订阅解析与原件不符，未入账。"


def _source(pages):
    # Only fixed labels, page and row numbers leave the device. Never send raw text.
    lines, dates, amounts, layout = {}, {}, {}, []
    cols = []
    summary_next = False
    for page in pages:
        for line in page:
            if not line.segments:
                continue
            i = len(lines) + 1
            lines[i] = line
            header = detect_header(line)
            if header:
                cols = header
            date = starts_with_date(line.segments[0].text)
            if date:
                dates[i] = date[0]
            cells = [s for s in line.segments if looks_like_amount(s.text)]
            up = line.text.upper()
            summary = summary_next or bool(OPENING_RE.search(up) or CLOSING_RE.search(up)
                or FOREIGN_RE.fullmatch(up) or re.match(
                r"^(SUB-?TOTAL|GRAND TOTAL|TOTAL\b|AVAILABLE BALANCE|PAYMENTS / CREDITS|PURCHASES / CHARGES)", up)
                or (not date and re.search(r"CREDIT LIMIT|MINIMUM PAYMENT", up)))
            summary_next = bool(re.search(r"STATEMENT DATE.*CREDIT LIMIT|AVAILABLE\s*BALANCE.*LEDGER\s*BALANCE", up))
            if not cells and not date:
                continue
            item = {"line": i, "page": line.page}
            if date:
                item["date"] = "DATE"
            if summary:
                item["summary"] = True
            if cells:
                amounts[i] = cells
                item["amounts"] = [[assign_amount_column(c, cols) if cols else None,
                                    parse_amount(c.text)[1] or "plain"] for c in cells]
            layout.append(item)
    return lines, dates, amounts, layout


def extract(pages, profile, provider, check_cancel):
    lines, dates, amounts, layout = _source(pages)
    if not amounts:
        raise RuntimeError("No readable money cells in PDF / 未识别出金额，请检查 PDF 或 OCR。")
    kind = "card" if re.search(r"CREDIT\s*CARD|CREDIT\s*LIMIT|CARD\s*NO", "\n".join(
        line.text.upper() for line in list(lines.values())[:80])) else "bank"
    decisions = {}
    summaries = {row["line"] for row in layout if row.get("summary")}
    previous_date = None
    expected_dates = {}
    for start in range(0, len(layout), 80):
        check_cancel()
        batch = layout[start:start+80]
        latest = previous_date
        for row in batch:
            if "date" in row and not row.get("summary"):
                latest = row["line"]
            expected_dates[row["line"]] = latest
        targets = {x["line"] for x in batch if "amounts" in x}
        if targets:
            payload = {"type": kind, "priorDateLine": previous_date, "lines": batch}
            try:
                out, meta = manager.call_json("document", SYSTEM, json.dumps(payload), SCHEMA,
                                              timeout=300, use_cache=False)
            except AIError as exc:
                raise RuntimeError(f"{provider.meta.name}: {exc}. Check subscription sign-in or quota / 请检查订阅登录和额度。") from exc
            if meta["provider"] != provider.meta.id or meta.get("model") != provider.model or not isinstance(out, dict) or not isinstance(out.get("rows"), list):
                raise RuntimeError(INVALID)
            for raw in out["rows"]:
                if not isinstance(raw, str) or not re.fullmatch(r"\d{1,7},\d{1,7},\d{1,4},[DCX]", raw):
                    raise RuntimeError(INVALID)
                a, b, c, side = raw.split(",")
                i, d, pos = int(a), int(b), int(c)
                if i not in targets:
                    raise RuntimeError(INVALID)
                targets.remove(i)
                if side == "X":
                    if d or pos:
                        raise RuntimeError(INVALID)
                    continue
                if (i in summaries or d in summaries or d not in dates or d > i
                        or not 1 <= pos <= len(amounts[i]) or expected_dates[i] != d):
                    raise RuntimeError(INVALID)
                decisions[i] = (d, pos-1, side)
            if targets:
                raise RuntimeError(INVALID)
        previous_date = latest
    check_cancel()
    # Independent local cross-check and account metadata, preserving FX and reconciliation.
    doc = parse_lines(pages, profile)
    known = {(r.page, tuple(r.bbox)): r for sec in doc.sections for r in sec.records if r.bbox}
    pending = set(known)
    for i, (d, pos, side) in sorted(decisions.items()):
        line = lines[i]
        key = (line.page, tuple(line.bbox))
        cell = amounts[i][pos]
        val, marker = parse_amount(cell.text)
        signed = abs(val) if side == "C" else -abs(val)
        rec = known.get(key)
        if rec:
            if rec.raw_date and rec.raw_date != dates[d]:
                raise RuntimeError(INVALID)
            if rec.txn_date != parse_date(dates[d], rec.txn_date, rec.txn_date) or rec.amount != signed:
                raise RuntimeError(INVALID)
            pending.remove(key)
            rec.method = "ai"
        else:
            if len(doc.sections) != 1 or known or marker in ("NEG", "DR") and side != "D" or marker == "CR" and side != "C":
                raise RuntimeError(INVALID)
            sec = doc.sections[0]
            day = parse_date(dates[d], sec.period_start, sec.period_end)
            desc = " ".join(s.text for s in line.segments if s not in amounts[i])
            if i == d:
                desc = desc[len(dates[d]):].strip()
            if not day or not desc:
                raise RuntimeError(INVALID)
            sec.records.append(ParsedRecord(row_index=len(sec.records)+1, raw_text=line.text,
                description=desc, txn_date=day, raw_date=dates[d], amount=signed, raw_amount=cell.text,
                currency=sec.currency, page=line.page, bbox=line.bbox, method="ai", confidence=0.5,
                notes=["Subscription extraction — verify"]))
    if pending or not decisions:
        raise RuntimeError(INVALID)
    doc.parser_name = provider.meta.id + ":" + doc.parser_name
    doc.extraction_method = "ai"
    return doc
