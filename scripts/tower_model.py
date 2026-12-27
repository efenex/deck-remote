#!/usr/bin/env python3
"""tower_model.py — the tower TUI's model as JSON, for deck-remote's Tower tab.

  python3 -I scripts/tower_model.py --root <tower checkout> [--file overview.json]

Imports scripts/tower_tui.py from the tower checkout and reuses its model, section folds,
STATUS and PALETTE. Detail parsing stays local: only actual lines starting with `! ` are
commands; prose and inline code are never split heuristically. Read-only: it never writes
anything (writes go through journal.py, see tower_actions.go).
"""
import argparse
import copy
import json
import os
import re
import sys


_LEAD = re.compile(r"^(?:\(\d{1,2}\)|\([a-z]\)|\d{1,2}[.)]|NEED \d+|Q\d{1,3})\s")


def blocks(text):
    """Keep real lines intact, recognizing commands before stripping indent or bullets. "line": a line that
    is shown to the letter (indented by four, or in a ``` fence), as the page draws **bold** and `code` in the rest."""
    out, fence = [], False
    for raw in (text or "").split("\n"):
        s = raw.strip()
        if s.startswith("```"):
            fence = not fence
        elif not s:
            if out and out[-1]["k"] != "gap":
                out.append({"k": "gap", "t": ""})
        elif raw.startswith("! "):
            out.append({"k": "cmd", "t": "! " + raw[2:].strip()})
        elif fence or (raw.startswith(("    ", "\t")) and s[:2] not in ("- ", "* ")):
            out.append({"k": "line", "t": s})
        elif s[:2] in ("- ", "* "):
            out.append({"k": "bullet", "t": s[2:].lstrip()})
        else:
            out.append({"k": "item" if _LEAD.match(s + " ") else "p", "t": s})
    while out and out[-1]["k"] == "gap":
        out.pop()
    return out


def xterm_hex(n):
    """xterm-256 index -> #rrggbb (None for the terminal default, -1)."""
    if n is None or n < 0:
        return None
    base16 = ["000000", "800000", "008000", "808000", "000080", "800080", "008080", "c0c0c0",
              "808080", "ff0000", "00ff00", "ffff00", "0000ff", "ff00ff", "00ffff", "ffffff"]
    if n < 16:
        return "#" + base16[n]
    if n < 232:
        n -= 16
        lv = [0, 95, 135, 175, 215, 255]
        return "#%02x%02x%02x" % (lv[n // 36], lv[(n // 6) % 6], lv[n % 6])
    g = 8 + (n - 232) * 10
    return "#%02x%02x%02x" % (g, g, g)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--file")
    a = ap.parse_args()
    sys.path.insert(0, os.path.join(a.root, "scripts"))
    import tower_tui as tt

    feed = a.file or os.path.join(a.root, tt.FEED)
    m = tt.Model(feed, os.path.join(a.root, "journal.jsonl"))
    if not m.load():
        print(json.dumps({"error": m.error}))
        return 0

    ov = m.o if isinstance(getattr(m, "o", None), dict) else {}
    # GA TODO (S6): the phone gets only overview.json's bounded schema-1/2 `ga_todo` block. Copy it BEFORE visible():
    # the TUI's own GA TODO section lazily loads the schema-2 full view (load_gatodo) when the operator unfolded it
    # in the TUI, which would put the full corpus into this model and rewrite ov["ga_todo"] in place.
    ga_block = copy.deepcopy(ov.get("ga_todo")) if "ga_todo" in ov else None
    if hasattr(m, "load_gatodo"):
        m.load_gatodo = lambda *a, **k: True
    if isinstance(getattr(m, "sfold", None), dict):
        m.sfold["gatodo"] = {"since": "", "why": "phone: bounded feed only"}

    answers = ask_choices(ov)
    sections = []
    for n, (sid, title, items, folded) in enumerate(m.visible(), 1):
        if sid == "gatodo":
            continue  # drawn by the tab from the bounded `ga_todo` block (web/gatodo.js)
        hdr = m.header_item(n, sid, title, items, folded)
        out_items = []
        for it in items:
            st = it["status"]
            glyph, style = tt.STATUS.get(st, tt.STATUS[""])
            o = {k: it[k] for k in ("kind", "id", "key", "head", "attr", "folded", "fold_ok", "confirm_ok", "bangs", "copy_text", "status")}
            o["glyph"], o["style"] = glyph, style
            o["group"] = it.get("group")
            k = it["kind"]
            if k == "ask":
                bl = blocks(it["detail"])
                # Match the TUI's items-first copy list, but never inherit its heuristic detail commands.
                o["bangs"] = [x.strip() for x in it["items"] if isinstance(x, str) and x.strip()] or [
                    b["t"] for b in bl if b["k"] == "cmd"]
                metas = it.get("items_meta") or []
                # run-bang (deck-remote docs/design/run-bang.md): the TUI's own phase-1 rules per `! ` item, so the
                # phone's badges and Run offer cannot drift from the laptop's. Only `items` entries carry "rb": a `! `
                # inside the detail text stays copy-only (extraction boundary, §3.1). An older tower without
                # run_choices degrades to copy-only.
                choices = iter(tt.run_choices(it) if hasattr(tt, "run_choices") else [])
                for k, x in enumerate(it["items"]):      # the TUI prints the `items` list as commands under the detail
                    b = {"k": "cmd", "t": x}
                    meta = metas[k] if k < len(metas) and isinstance(metas[k], dict) else {}
                    if isinstance(x, str) and x.startswith("! ") and hasattr(tt, "run_choices"):
                        c = next(choices, None)
                        if c is not None and meta.get("bang"):
                            b["rb"] = {"index": c["index"], "sha256": c["sha"], "class": c["cls"], "sig": c["sig"], "ok": c["ok"],
                                       "why": c["why"], "run": meta.get("run"), "sig_exp": meta.get("sig_exp"), "learnings": meta.get("learnings") or []}
                    bl.append(b)
                o.update({"tag": it["tag"], "meta": it["meta"], "summary": it.get("summary"), "blocks": bl,
                          # a sequence ask's feed block {"rev", "title", "steps"[, "source"]}: the PWA offers runner mode on it
                          "seq": it.get("seq"),
                          # why the ask stands where it stands, and HOLD ("why (until 13:25)"), as the TUI shows
                          # them; an older tower_tui or feed has none of these
                          "reason": it.get("reason") or "", "hold": it.get("hold") or "", "waits": it.get("waits") or []})
                o.update(answers.get(it["id"], {}))
            elif k == "request":
                lead, trail, text = it["lead"]
                o.update({"lead": lead.strip(), "text": text, "trail": trail.strip(), "tail": it["tail"],
                          "blocks": blocks(it["copy_text"]), "tail_blocks": blocks(it["tail"])})
            elif k == "suggest":
                o.update({"title": it["title"], "meta": it["meta"], "prompt": it["prompt"], "task": it.get("task"),
                          "why_blocks": blocks(it["why"]), "action_blocks": blocks(it["action"])})
            else:
                o["body"] = [blocks(b) for b in it["body"] if b]
            out_items.append(o)
        sections.append({"id": sid, "title": title, "count": hdr["count"], "urgent": hdr["urgent"], "folded": hdr["folded"] if folded else None,
                         "items": out_items})
    pal = {}
    for name, (fg256, _fg8, flags) in tt.PALETTE.items():
        pal[name] = {"fg": xterm_hex(fg256), "dim": "d" in flags, "bold": "b" in flags, "underline": "u" in flags}
    legend = [{"status": s, "glyph": tt.STATUS[s][0], "style": tt.STATUS[s][1], "label": label} for s, label in tt.STATUS_LEGEND]
    out = {"header": m.header(), "generated_at": m.o.get("generated_at"), "sections": sections,
           "palette": pal, "legend": legend, "gaq_stale": bool((m.o.get("ga_queue") or {}).get("stale"))}
    out.update(backlog_extras(ov))
    out.update(ga_todo_extras(ga_block, ov))
    print(json.dumps(out))
    return 0


def ask_choices(ov):
    """{ask id: {"choices", "choices_rev"}} from the feed's waiting lists (tower's ask_choices.py put them there)."""
    out = {}
    for key in ("waiting", "waiting_folded"):
        for w in ov.get(key) or []:
            if isinstance(w, dict) and w.get("choices") and w.get("choices_rev"):
                out[w.get("id")] = {"choices": w["choices"], "choices_rev": w["choices_rev"]}
    return out


def backlog_extras(ov):
    """overview-backlog keys passed through from overview.json for the Tower tab's BACKLOG section.
    Absent keys (an older tower) are simply left out: the tab then shows no section."""
    out = {}
    bl = ov.get("backlog")
    if isinstance(bl, list):
        out["backlog"] = [b for b in bl if isinstance(b, dict) and isinstance(b.get("id"), str) and b["id"]]
    c = ov.get("counts")
    if isinstance(c, dict):
        cc = {k: c[k] for k in ("backlog", "suggested", "suggested_folded") if k in c}
        if cc:
            out["counts"] = cc
    reqs = ov.get("requests")
    if isinstance(reqs, list):
        # "open" is the TUI's own test (tower_tui.queued_picks): status == "open" exactly, so a declined or
        # free-text status never keeps a row "queued"
        out["open_requests"] = [r["id"] for r in reqs if isinstance(r, dict) and isinstance(r.get("id"), str)
                                and r.get("status") == "open"]
    return out


# --- GA TODO (S6, GA TODO-view report §4) ------------------------------------------------------------------------
GA_BANDS = ("P0", "P1", "P2", "P3")
GA_EXPLICIT = ("P0", "P1", "P2")        # always shown, never capped
GA_UNPRIORITIZED_MAX = 25              # everything else (no band, or P3): at most this many rows
GA_PAYLOAD_BUDGET = 80 * 1024          # the original phone-payload target; monitored, never enforced by dropping P0-P2
GA_SCHEMAS = (1, 2)                    # bounded feed versions the phone reads (GA feed schema 2 is a strict superset of 1)
# Item fields are NOT whitelisted: the v2 feed adds meta/status/body_head_shed and later versions may add more, so every
# item key passes through ga_clean() (recursive redaction). The block, by contrast, is a bounded projection: only these
# top-level fields (plus the producer's `budget`) are forwarded, never the full view's body/private fields.
GA_ITEM_DENY = ("body", "private_body")   # the full view's per-unit body; never part of a bounded feed item
GA_BLOCK_FIELDS = ("schema_version", "source_sha", "source_ref", "built_at", "input_digest", "total_units", "total_open",
                   "more", "collision_count", "orphan_count", "stale", "error", "pending_errors", "pending_unverifiable")
# Same patterns as tower scripts/ga_todo.py REDACT_RE (overview.py already redacts; this is defense in depth).
_GA_REDACT = re.compile(r"(hvs\.[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}"
                        r"|xox[bpa]-[A-Za-z0-9-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}"
                        r"|(?i:bearer)\s+[A-Za-z0-9._-]{24,})")


def ga_clean(value):
    """Redact every string (dictionary keys too) and make control/format characters visible."""
    import unicodedata
    if isinstance(value, str):
        value = _GA_REDACT.sub("[redacted]", value)
        return "".join("<U+%04X>" % ord(c) if c not in "\n\t" and unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") else c
                       for c in value)
    if isinstance(value, dict):
        return {ga_clean(k): ga_clean(v) for k, v in value.items()}
    if isinstance(value, list):
        return [ga_clean(v) for v in value]
    return value


def _ga_band(row):
    p = row.get("priority")
    return p.get("p") if isinstance(p, dict) and p.get("p") in GA_BANDS else None


def _ga_refusal(block):
    """Why the phone cannot show this block ("" = supported): an unreadable version, or the TUI's full view."""
    if not isinstance(block, dict):
        return "unsupported GA TODO block: not an object"
    sv = block.get("schema_version")
    if type(sv) is not int or sv not in GA_SCHEMAS:
        return "unsupported GA TODO block (schema_version %r): phone reads schema 1 or 2 only" % (sv,)
    if "units" in block or not isinstance(block.get("items"), list):
        return "unsupported GA TODO block: the full view or no item list (phone reads the bounded feed only)"
    return ""


def ga_todo_extras(block, ov):
    """overview.json's bounded `ga_todo` block for the Tower tab: feed schema 1 or 2, all explicit P0-P2 rows plus at
    most 25 others (cut rows are added to `more`), every string redacted. Unknown item fields (v2 meta/status/shed)
    and the producer `budget` are kept; the full view never is. Absent (an older tower): nothing is added and the tab
    shows no GA TODO section. Anything unsupported becomes a visible, action-free refusal that carries no body."""
    if block is None:
        return {}
    why = _ga_refusal(block)
    if why:
        sv = block.get("schema_version") if isinstance(block, dict) else None
        return {"ga_todo": ga_clean({"schema_version": sv if type(sv) in (int, str) else None, "items": [], "pending": [],
                                     "stale": True, "unsupported": True, "error": why, "more": 0, "payload_bytes": 0, "payload_budget": GA_PAYLOAD_BUDGET})}
    out = {k: block[k] for k in GA_BLOCK_FIELDS if k in block}
    rows, others, cut = [], 0, 0
    for row in block["items"]:
        if not isinstance(row, dict) or not isinstance(row.get("key"), str) or not row["key"]:
            continue
        if _ga_band(row) not in GA_EXPLICIT:
            if others >= GA_UNPRIORITIZED_MAX:
                cut += 1
                continue
            others += 1
        # full-view-only / private fields never ride on a bounded item, whatever else (unknown, v2) it carries
        rows.append({k: v for k, v in row.items() if k not in GA_ITEM_DENY})
    out["items"] = rows
    if isinstance(block.get("budget"), dict):
        out["budget"] = block["budget"]    # the producer's size budget; separate from payload_bytes (this block's wire estimate)
    more = block.get("more")
    out["more"] = (more if type(more) is int and more >= 0 else 0) + cut
    pend = block.get("pending")
    out["pending"] = [r for r in pend if isinstance(r, dict) and str(r.get("id", "")).startswith(("pick-gatodo-", "ga-prio-"))] \
        if isinstance(pend, list) else []
    fl = ov.get("in_flight")
    # tasks already carrying an exact GA key: the tab and the server refuse a second start for it (the TUI's check)
    out["in_flight_keys"] = sorted({t["ga_key"] for t in fl if isinstance(t, dict) and isinstance(t.get("ga_key"), str) and t["ga_key"]}) \
        if isinstance(fl, list) else []
    out = ga_clean(out)
    out["payload_budget"] = GA_PAYLOAD_BUDGET
    out["payload_bytes"] = len(json.dumps(out))
    return {"ga_todo": out}


if __name__ == "__main__":
    sys.exit(main())
