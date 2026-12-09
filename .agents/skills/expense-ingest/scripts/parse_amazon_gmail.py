#!/usr/bin/env python3
"""
Nebula Expense Tracker — Gmail Parser for Amazon Store Card (Synchrony Alerts + Amazon Emails)

Parses either:
  - Plain-text output from `gmail readonly read` (lookahead-verified message splitting so
    `=====` / `-----` dividers inside email bodies never truncate or drop messages), OR
  - Structured JSON output from `gmail readonly read ... --json` (Gmail API message payloads
    with base64url `text/plain` / HTML-stripped bodies and exact Gmail message IDs), OR
  - A simple JSON array of `{id, from, subject, date, body}` dicts.

Outputs canonical Nebula ingestion JSON consumable by `wallet_reconcile.py` or `ingest_transactions.py`:
  1. Synchrony Purchase / Return Credit Alert emails (`sourceId: "amazon-synchrony"`):
     - Authoritative card charge & return/credit ledger for Amazon Store Card.
     - Filters to Amazon Store Card only (skips non-Amazon Synchrony cards like Lowe's/PayPal
       unless `--store-card-last4` matches) and skips statement/payment-received/autopay emails.
  2. Amazon Order / Shipment / Digital / Refund emails (`sourceId: "amazon-email"`):
     - Extracts Amazon Order ID (`112-1234567-8901234`), total amount, item titles & prices,
       and refund status so product names appear directly in Nebula (`"Amazon: <Product>"`).
     - Strict enrich-only default:
       * `auto-confirm@amazon.com` order confirmations are ALWAYS `enrichOnly: true` (Amazon
         bills at shipment, preventing order-confirm + shipment double counting).
       * Emails showing another synced card (e.g., Bilt 7702, BofA Atmos 4692) OR omitting the
         payment method default to `enrichOnly: true` (pass `--assume-store-card` to opt in to
         standalone inserts when payment method is omitted).
  3. Unified Batch Ordering (`--merge-with`):
     - Prepends Google Wallet JSON in deterministic order: `gpay-plaid` -> `amazon-synchrony`
       -> `amazon-email`. Fails fast if the `--merge-with` file does not exist.

Safety:
  - 100% Python 3 standard library; zero subprocess calls, zero network calls, zero `eval`/`exec`,
    and zero environment secret reads.
  - Enforces `--max-input-bytes` (default 20 MB) and uses bounded regexes (ReDoS-safe).
"""

import argparse
import base64
import datetime
import email.utils
import hashlib
import html
import json
import os
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]

DEFAULT_TIMEZONE = "America/Los_Angeles"
DEFAULT_MAX_INPUT_BYTES = 20 * 1024 * 1024  # 20 MB

# Known synced accounts from wallet_rules.json (used for payment-method guard on Amazon emails)
KNOWN_NON_SYNCHRONY_ACCOUNTS: Dict[str, str] = {
    "7702": "bilt",
    "9666": "manoj bofa",
    "8885": "priyanka chase",
    "6823": "priyanka chase",
    "4692": "bofa atmos",
    "4359": "wells fargo",
    "4558": "wells fargo",
}

SYNCHRONY_SENDER_RE = re.compile(
    r"(?:synchrony|syf\.com|synchronybank|synchronyfinancial)",
    re.IGNORECASE,
)

AMAZON_SENDER_RE = re.compile(
    r"(?:@amazon\.com\b|@marketplace\.amazon\.com\b)",
    re.IGNORECASE,
)

SYNCHRONY_SKIP_SUBJECT_RE = re.compile(
    r"\b(?:statement\s+(?:is\s+)?ready|payment\s+(?:received|posted|confirmation|due|reminder|scheduled)"
    r"|autopay|auto\s*pay|minimum\s+payment|balance\s+alert|credit\s+limit|paperless|security\s+code"
    r"|one-time\s+passcode|verification\s+code|privacy\s+notice|terms\s+of\s+use)\b",
    re.IGNORECASE,
)

SYNCHRONY_TX_HINT_RE = re.compile(
    r"\b(?:purchase|charge|transaction|card\s+not\s+present|card-not-present|online/phone/mail"
    r"|return\s+credit|merchant\s+credit|statement\s+credit|credit\s+posted|refund(?:ed)?|credit\s+alert)\b",
    re.IGNORECASE,
)

SYNCHRONY_NON_TX_CREDIT_LINE_RE = re.compile(
    r"\b(?:available\s+credit|credit\s+limit|remaining\s+credit|credit\s+line|current\s+balance|minimum\s+payment)\b",
    re.IGNORECASE,
)

AMAZON_SKIP_SUBJECT_RE = re.compile(
    r"\b(?:out\s+for\s+delivery|arriving\s+today|was\s+delivered|delivered:|how\s+was\s+your\s+delivery"
    r"|rate\s+your|review\s+your|recommended\s+for\s+you|deals\s+for\s+you|subscribe\s*&\s*save\s+reminder"
    r"|shipment\s+delayed|delivery\s+update|your\s+package\s+may\s+be\s+lost)\b",
    re.IGNORECASE,
)

AMAZON_ORDER_ID_RE = re.compile(r"\b(\d{3}-\d{7}-\d{7})\b")
DOLLAR_RE = re.compile(r"(?<!-)\$\s*([0-9]{1,3}(?:,[0-9]{3})*\.[0-9]{2}|[0-9]+\.[0-9]{2})")
HEADER_LINE_RE = re.compile(
    r"^(?:Message\s*ID|ID|Thread\s*ID|From|To|Date|Subject)\s*:",
    re.IGNORECASE,
)


def parse_email_date_to_iso(raw_date: str, tz_name: str = DEFAULT_TIMEZONE) -> Optional[str]:
    text = (raw_date or "").strip()
    if not text:
        return None
    # Direct ISO YYYY-MM-DD
    m_iso = re.search(r"\b(\d{4}-\d{2}-\d{2})\b", text)
    if m_iso:
        return m_iso.group(1)
    # RFC-2822 email Date header
    try:
        dt = email.utils.parsedate_to_datetime(text)
        if dt is not None:
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            if ZoneInfo is not None and tz_name:
                try:
                    return dt.astimezone(ZoneInfo(tz_name)).date().isoformat()
                except Exception:
                    pass
            return dt.date().isoformat()
    except Exception:
        pass
    # Common US numeric format: MM/DD/YYYY
    m_slash = re.search(r"\b(\d{1,2})/(\d{1,2})/(\d{2,4})\b", text)
    if m_slash:
        mo, dy, yr = int(m_slash.group(1)), int(m_slash.group(2)), int(m_slash.group(3))
        if yr < 100:
            yr += 2000
        try:
            return datetime.date(yr, mo, dy).isoformat()
        except ValueError:
            pass
    # Named month format (normalize "Sept." / "Sept " -> "Sep " for strptime)
    m_named = re.search(
        r"\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|"
        r"Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}\b",
        text,
        re.IGNORECASE,
    )
    if m_named:
        cleaned = re.sub(r"\bSept\.?\b", "Sep", m_named.group(0), flags=re.IGNORECASE)
        cleaned = cleaned.replace(".", "").replace(",", "")
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        for fmt in ("%B %d %Y", "%b %d %Y"):
            try:
                return datetime.datetime.strptime(cleaned, fmt).date().isoformat()
            except ValueError:
                continue
    return None


def _parse_money(raw_num: str) -> float:
    return round(float(raw_num.replace(",", "").strip()), 2)


def _strip_html_to_text(raw_html: str) -> str:
    # Linear-time removal of <script>/<style> blocks (avoids quadratic backtracking on unclosed tags)
    cleaned = raw_html
    for tag in ("script", "style"):
        out_parts: List[str] = []
        pos = 0
        lower_c = cleaned.lower()
        open_pat = f"<{tag}"
        close_pat = f"</{tag}>"
        while True:
            start = lower_c.find(open_pat, pos)
            if start == -1:
                out_parts.append(cleaned[pos:])
                break
            out_parts.append(cleaned[pos:start])
            end = lower_c.find(close_pat, start + len(open_pat))
            if end == -1:
                break
            pos = end + len(close_pat)
        cleaned = " ".join(out_parts)
    cleaned = re.sub(r"(?i)<(?:br|/p|/div|/tr|/li|/h[1-6])\b[^>]*>", "\n", cleaned)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html.unescape(cleaned)
    cleaned = re.sub(r"[ \t]+", " ", cleaned)
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned.strip()


def _decode_b64url(data: str) -> str:
    if not data:
        return ""
    padded = data + "=" * (-len(data) % 4)
    try:
        return base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8", errors="replace")
    except Exception:
        return ""


def _extract_gmail_api_body(payload: Dict[str, Any]) -> str:
    """Recursively extracts `text/plain` (falling back to stripped `text/html`) from Gmail API payload."""
    mime = str(payload.get("mimeType") or "").lower()
    body_data = (payload.get("body") or {}).get("data")
    if mime == "text/plain" and body_data:
        return _decode_b64url(str(body_data))

    parts = payload.get("parts") or []
    plain_parts: List[str] = []
    html_parts: List[str] = []
    for part in parts:
        if not isinstance(part, dict):
            continue
        p_mime = str(part.get("mimeType") or "").lower()
        p_data = (part.get("body") or {}).get("data")
        if p_mime == "text/plain" and p_data:
            plain_parts.append(_decode_b64url(str(p_data)))
        elif p_mime == "text/html" and p_data:
            html_parts.append(_strip_html_to_text(_decode_b64url(str(p_data))))
        elif part.get("parts"):
            nested = _extract_gmail_api_body(part)
            if nested:
                plain_parts.append(nested)

    if plain_parts:
        return "\n".join(p.strip() for p in plain_parts if p.strip())
    if html_parts:
        return "\n".join(h.strip() for h in html_parts if h.strip())
    if mime == "text/html" and body_data:
        return _strip_html_to_text(_decode_b64url(str(body_data)))
    return ""


def _parse_gmail_api_message(item: Dict[str, Any]) -> Dict[str, str]:
    """Converts either a Gmail REST API message dict or a flat `{id,from,subject,date,body}` dict."""
    if isinstance(item.get("payload"), dict):
        payload = item["payload"]
        headers = {
            str(h.get("name") or "").lower(): str(h.get("value") or "")
            for h in (payload.get("headers") or [])
            if isinstance(h, dict)
        }
        date_val = headers.get("date") or ""
        if not date_val and item.get("internalDate"):
            try:
                ms = int(str(item["internalDate"]))
                date_val = datetime.datetime.fromtimestamp(ms / 1000.0, tz=datetime.timezone.utc).isoformat()
            except Exception:
                pass
        body_text = _extract_gmail_api_body(payload) or str(item.get("snippet") or "")
        return {
            "id": str(item.get("id") or ""),
            "from": headers.get("from") or "",
            "to": headers.get("to") or "",
            "subject": headers.get("subject") or "",
            "date": date_val,
            "body": body_text,
        }
    return {
        "id": str(item.get("id") or item.get("messageId") or ""),
        "from": str(item.get("from") or item.get("sender") or ""),
        "to": str(item.get("to") or ""),
        "subject": str(item.get("subject") or ""),
        "date": str(item.get("date") or item.get("internalDate") or ""),
        "body": str(item.get("body") or item.get("text") or item.get("snippet") or ""),
    }


def _next_non_empty_is_header(lines: List[str], start_idx: int) -> bool:
    """Lookahead check: returns True only if the next non-empty line is a real email header."""
    for j in range(start_idx, min(len(lines), start_idx + 5)):
        s = lines[j].strip()
        if not s:
            continue
        if HEADER_LINE_RE.match(s) or re.match(r"^---\s*Message\s+\d+", s, re.IGNORECASE):
            return True
        return False
    return False


def split_gmail_read_text(raw_text: str) -> List[Dict[str, str]]:
    """
    Splits plain-text output from `gmail readonly read` into `{id, from, subject, date, body}`.
    M6 fix: Decorative `=====` / `-----` dividers inside an email body NEVER close the message
    unless immediately followed by real email headers (`Message ID:`, `From:`, `Subject:`, `Date:`).
    """
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        return []

    lines = text.split("\n")
    blocks: List[List[str]] = []
    current: List[str] = []

    msg_id_start_re = re.compile(r"^(?:Message\s*ID\s*:|ID\s*:|---\s*Message\s+\d+)", re.IGNORECASE)
    from_header_re = re.compile(r"^From\s*:", re.IGNORECASE)
    divider_re = re.compile(r"^[=-]{3,}\s*$")

    def _has_headers(buf: List[str]) -> bool:
        return any(HEADER_LINE_RE.match(ln.strip()) for ln in buf[:15])

    for i, ln in enumerate(lines):
        stripped = ln.strip()

        # Decorative divider: ONLY split if followed by actual email header lines (M6)
        if divider_re.match(stripped):
            if current and _has_headers(current) and _next_non_empty_is_header(lines, i + 1):
                blocks.append(current)
                current = []
                continue
            current.append(ln)
            continue

        # Explicit Message ID / `--- Message N` boundary
        if msg_id_start_re.match(stripped):
            if current and _has_headers(current):
                blocks.append(current)
                current = []
            if not re.match(r"^---\s*Message\s+\d+", stripped, re.IGNORECASE):
                current.append(ln)
            continue

        # New `From:` header after a previous message already had From + Subject
        if from_header_re.match(stripped) and current and _has_headers(current):
            seen_subject = any(re.match(r"^Subject\s*:", x.strip(), re.IGNORECASE) for x in current[:15])
            seen_from = any(from_header_re.match(x.strip()) for x in current[:15])
            # Also require next few lines to look like headers (To/Date/Subject) to avoid matching quoted "From:" in body
            looks_like_hdr_block = any(
                re.match(r"^(?:To|Date|Subject)\s*:", lines[j].strip(), re.IGNORECASE)
                for j in range(i + 1, min(len(lines), i + 5))
            )
            if seen_subject and seen_from and looks_like_hdr_block:
                blocks.append(current)
                current = [ln]
                continue

        current.append(ln)

    if current and _has_headers(current):
        blocks.append(current)

    emails: List[Dict[str, str]] = []
    for blk in blocks:
        msg: Dict[str, str] = {"id": "", "from": "", "to": "", "subject": "", "date": "", "body": ""}
        body_lines: List[str] = []
        in_body = False
        for ln in blk:
            if not in_body:
                if not ln.strip():
                    if msg["from"] or msg["subject"]:
                        in_body = True
                    continue
                m_hdr = re.match(
                    r"^(Message\s*ID|ID|Thread\s*ID|From|To|Date|Subject)\s*:\s*(.*)$",
                    ln.strip(),
                    re.IGNORECASE,
                )
                if m_hdr:
                    k = m_hdr.group(1).lower().replace(" ", "")
                    v = m_hdr.group(2).strip()
                    if k in ("messageid", "id") and not msg["id"]:
                        msg["id"] = v
                    elif k == "from" and not msg["from"]:
                        msg["from"] = v
                    elif k == "to" and not msg["to"]:
                        msg["to"] = v
                    elif k == "date" and not msg["date"]:
                        msg["date"] = v
                    elif k == "subject" and not msg["subject"]:
                        msg["subject"] = v
                    continue
                if msg["from"] or msg["subject"]:
                    in_body = True
                    body_lines.append(ln)
            else:
                body_lines.append(ln)
        msg["body"] = "\n".join(body_lines).strip()
        if msg["from"] or msg["subject"] or msg["body"]:
            emails.append(msg)
    return emails


def load_emails(path: str, max_input_bytes: int = DEFAULT_MAX_INPUT_BYTES) -> List[Dict[str, str]]:
    if path == "-":
        raw_bytes = sys.stdin.buffer.read(max_input_bytes + 1)
        if len(raw_bytes) > max_input_bytes:
            raise ValueError(f"Input exceeds --max-input-bytes limit ({max_input_bytes} bytes).")
        raw = raw_bytes.decode("utf-8-sig", errors="replace")
    else:
        file_size = os.path.getsize(path)
        if file_size > max_input_bytes:
            raise ValueError(f"Input file {path} ({file_size} bytes) exceeds --max-input-bytes ({max_input_bytes}).")
        with open(path, "r", encoding="utf-8-sig") as f:
            raw = f.read()

    stripped = raw.strip()
    if not stripped:
        return []
    if stripped.startswith("[") or stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, dict) and parsed.get("nextPageToken"):
                sys.stderr.write(
                    f"Warning: Gmail response in {path} has nextPageToken='{parsed['nextPageToken']}'; "
                    "re-run `gmail readonly read` with --page-token to avoid truncation.\n"
                )
            items = parsed.get("messages", parsed.get("emails", [parsed])) if isinstance(parsed, dict) else parsed
            if isinstance(items, list):
                return [_parse_gmail_api_message(it) for it in items if isinstance(it, dict)]
        except Exception:
            pass
    return split_gmail_read_text(raw)


def _stable_email_ext_id(prefix: str, msg: Dict[str, str], date_str: str, amount: float) -> str:
    msg_id = re.sub(r"[^a-zA-Z0-9_-]", "", (msg.get("id") or "").strip())
    if msg_id:
        return f"{prefix}-{msg_id}"
    # I5: Include full email Date header timestamp + body digest so same-day identical alerts never collide
    body_norm = re.sub(r"\s+", " ", (msg.get("body") or "").strip().lower())
    body_hash = hashlib.sha256(body_norm.encode("utf-8")).hexdigest()[:12]
    sig = f"{prefix}|{date_str}|{(msg.get('date') or '').strip()}|{amount:.2f}|{(msg.get('subject') or '').strip().lower()}|{body_hash}"
    digest = hashlib.sha256(sig.encode("utf-8")).hexdigest()[:16]
    return f"{prefix}-{digest}"


def parse_synchrony_email(
    msg: Dict[str, str],
    tz_name: str = DEFAULT_TIMEZONE,
    store_card_last4: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Parses a Synchrony Bank Amazon Store Card purchase or return/credit alert into `amazon-synchrony` schema."""
    subject = msg.get("subject") or ""
    body = msg.get("body") or ""
    combined = f"{subject}\n{body}"

    if SYNCHRONY_SKIP_SUBJECT_RE.search(subject):
        return None
    if not SYNCHRONY_TX_HINT_RE.search(combined):
        return None
    # Ignore payment-received bodies even if subject was generic ("Account Alert")
    if re.search(
        r"\b(?:payment\s+of\s+\$[\d,.]+\s+(?:has\s+been\s+)?(?:received|posted|scheduled)|thank\s+you\s+for\s+your\s+payment)\b",
        body,
        re.IGNORECASE,
    ):
        return None

    # I1: Ensure this Synchrony alert is for the Amazon Store Card (not Lowe's, PayPal, Venmo, CareCredit, etc.)
    is_amazon_syf = bool(re.search(r"\b(?:amazon|amzn)\b", combined, re.IGNORECASE))
    if not is_amazon_syf and store_card_last4:
        is_amazon_syf = bool(re.search(rf"(?:ending\s+in|x{{2,4}}|\*{{2,4}})\s*#?{re.escape(store_card_last4)}\b", combined, re.IGNORECASE))
    if not is_amazon_syf:
        return None

    # M5: Strip non-transaction balance/limit lines ("Available credit of $4,120") before amount & refund detection
    filtered_body_lines = [
        ln for ln in body.split("\n") if not SYNCHRONY_NON_TX_CREDIT_LINE_RE.search(ln)
    ]
    filtered_body = "\n".join(filtered_body_lines)
    filtered_combined = f"{subject}\n{filtered_body}"

    # Extract amount (prefer explicit labeled amount patterns; never match bare "credit of $4,120")
    amount: Optional[float] = None
    labeled_amt_patterns = [
        r"(?:purchase|charge|transaction|return\s+credit|merchant\s+credit|statement\s+credit|refund)\s+(?:amount|of)\s*[:\s]*\$\s*([0-9,]+\.[0-9]{2})",
        r"(?:transaction\s+|purchase\s+|credit\s+)?amount\s*[:\-]\s*\$\s*([0-9,]+\.[0-9]{2})",
        r"\$\s*([0-9,]+\.[0-9]{2})\s+(?:was\s+(?:charged|authorized|made|credited|refunded|posted)|at\s+)",
    ]
    for pat in labeled_amt_patterns:
        m = re.search(pat, filtered_combined, re.IGNORECASE)
        if m:
            amount = _parse_money(m.group(1))
            break
    if amount is None:
        m_any = DOLLAR_RE.search(filtered_body) or DOLLAR_RE.search(subject)
        if m_any:
            amount = _parse_money(m_any.group(1))
    if amount is None or amount <= 0:
        return None

    # I3: Extract transaction date only from explicit transaction-date labels and sanity-clamp within ±10d of header date
    header_date = parse_email_date_to_iso(msg.get("date") or "", tz_name)
    body_date: Optional[str] = None
    m_tx_date = re.search(
        r"(?:transaction\s+date|date\s+of\s+(?:purchase|transaction)|purchase\s+date|posted\s+date)\s*[:\-]\s*"
        r"(\d{4}-\d{2}-\d{2}|\d{1,2}/\d{1,2}/\d{2,4}|"
        r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|"
        r"Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4})",
        filtered_body,
        re.IGNORECASE,
    )
    if m_tx_date:
        body_date = parse_email_date_to_iso(m_tx_date.group(1), tz_name)

    tx_date = body_date or header_date
    if body_date and header_date:
        try:
            d_body = datetime.date.fromisoformat(body_date)
            d_hdr = datetime.date.fromisoformat(header_date)
            if abs((d_body - d_hdr).days) > 10:
                tx_date = header_date
        except ValueError:
            tx_date = header_date
    if not tx_date:
        return None

    # M5: Anchored refund/credit detection (never matches "available credit of $X" or "credit limit")
    is_refund = bool(
        re.search(r"\b(?:return|merchant|statement)\s+credit\b|\bcredit\s+posted\b|\brefund(?:ed)?\b", filtered_combined, re.IGNORECASE)
        or re.search(r"\b(?:credit|refund)\s+alert\b", subject, re.IGNORECASE)
    )

    # Extract merchant name if present
    merchant = "AMZN Mktp US"
    m_merch = re.search(
        r"(?:merchant(?:\s+name)?|vendor)\s*[:\-]\s*([^\n\r]{2,60})",
        filtered_body,
        re.IGNORECASE,
    )
    if m_merch:
        cand_m = m_merch.group(1).strip().rstrip(".")
        if cand_m and not re.search(r"^\$|\d{1,2}/\d{1,2}/\d{2,4}", cand_m):
            merchant = cand_m
    else:
        m_at = re.search(
            r"\$\s*[0-9,]+\.[0-9]{2}\s+at\s+([A-Za-z0-9*.,'&\-\s]{2,45}?)(?:\s+on\b|\.|,|\n|$)",
            filtered_body,
            re.IGNORECASE,
        )
        if m_at:
            merchant = m_at.group(1).strip()

    m_last4 = re.search(
        r"(?:ending\s+in|account\s+ending\s+in|card\s+ending\s+in|x{2,4}|\*{2,4})\s*#?(\d{4})\b",
        combined,
        re.IGNORECASE,
    )
    last4 = m_last4.group(1) if m_last4 else None

    note_parts = ["Synchrony Email Alert"]
    note_parts.append(f"Amazon Store Card ({last4})" if last4 else "Amazon Store Card")
    if is_refund:
        note_parts.append("Credit/Refund")

    ext_id = _stable_email_ext_id("syf-email", msg, tx_date, amount)
    return {
        "sourceId": "amazon-synchrony",
        "externalId": ext_id,
        "date": tx_date,
        "description": merchant,
        "merchant": "Amazon",
        "amount": amount,
        "status": "Refund" if is_refund else "Purchase",
        "isRefund": is_refund,
        "account": "amazon-synchrony",
        "notes": " • ".join(note_parts),
        "metadataRichness": "low",
    }


def _detect_amazon_payment_account(
    body: str,
    account_map: Dict[str, str],
    assume_store_card: bool = False,
    store_card_last4: Optional[str] = None,
) -> Tuple[str, bool, Optional[str]]:
    """
    Returns `(canonical_account, enrich_only, note_hint)`.
    I2 + M2 hardened:
      - Inspects ONLY explicit payment-method lines first (`Payment Method:`, `Paid with:`, `Charged to:`).
      - Checks explicit synced non-Store-Card accounts (`7702`, `4692`, etc.) BEFORE Store Card mentions
        so a Store Card promo footer never overrides an explicit Mastercard/Visa payment line.
      - Uses strict word boundaries (`\\b`) and ignores ZIP+4 (`\\d{5}-\\d{4}`) so `"purchase"` never
        matches `"chase"` and `"Discover more deals"` never matches `"discover"`.
      - Defaults to `enrichOnly: True` when payment method is omitted (unless `assume_store_card=True`).
    """
    payment_lines = [
        ln.strip()
        for ln in body.split("\n")
        if re.match(
            r"^\s*(?:payment\s+(?:method|information|card)|paid\s+with|charged\s+to|billing\s+card|card\s+used)\s*[:\-]",
            ln,
            re.IGNORECASE,
        )
    ]
    pay_text = "\n".join(payment_lines)

    # Strip ZIP+4 codes (e.g., 98011-4359) before scanning for card last-4 digits
    pay_text_no_zip = re.sub(r"\b\d{5}-\d{4}\b", "", pay_text)

    if pay_text_no_zip:
        # 1. Explicit known non-Synchrony synced card digits on payment line
        for digits, slug in account_map.items():
            if re.search(rf"(?:ending\s+in|x{{2,4}}|\*{{2,4}}|\(|#|\s){re.escape(digits)}\b", pay_text_no_zip, re.IGNORECASE):
                return slug, True, f"Paid on {slug} ({digits}); enrich-only"

        # 2. Explicit Store Card / Synchrony on payment line (or configured store_card_last4)
        if re.search(
            r"\b(?:amazon(?:\.com)?\s+(?:prime\s+)?store\s+card|prime\s+store\s+card|synchrony(?:\s+bank)?)\b",
            pay_text_no_zip,
            re.IGNORECASE,
        ) or (
            store_card_last4
            and re.search(rf"(?:ending\s+in|x{{2,4}}|\*{{2,4}}|\(|#|\s){re.escape(store_card_last4)}\b", pay_text_no_zip, re.IGNORECASE)
        ):
            return "amazon-synchrony", False, None

        # 3. Explicit Visa / Mastercard / Amex / Discover on payment line -> non-Store-Card, enrich-only
        m_net = re.search(
            r"\b(visa|mastercard|american\s+express|amex|discover)\b[^\n\r]{0,35}?(?:(?:ending\s+in\s+|x{2,4}|\*{2,4})(\d{4})\b)?",
            pay_text_no_zip,
            re.IGNORECASE,
        )
        if m_net:
            net_name = m_net.group(1).lower()
            digits = m_net.group(2)
            if digits and digits in account_map:
                slug = account_map[digits]
                return slug, True, f"Paid on {slug} ({digits}); enrich-only"
            acct_label = f"{net_name}:{digits}" if digits else net_name
            return acct_label, True, f"Paid on {acct_label}; enrich-only"

        # 4. Explicit known card brand words on payment line
        if re.search(r"\bbilt\b", pay_text_no_zip, re.IGNORECASE):
            return "bilt", True, "Paid on bilt; enrich-only"
        if re.search(r"\b(?:bofa|bank\s+of\s+america|atmos)\b", pay_text_no_zip, re.IGNORECASE):
            return "bofa atmos", True, "Paid on bofa atmos; enrich-only"
        if re.search(r"\bchase\b", pay_text_no_zip, re.IGNORECASE):
            return "priyanka chase", True, "Paid on priyanka chase; enrich-only"
        if re.search(r"\bwells\s+fargo\b", pay_text_no_zip, re.IGNORECASE):
            return "wells fargo", True, "Paid on wells fargo; enrich-only"

    # Fallback when no `Payment Method:` line exists (common in shipment emails):
    # Only treat as explicit Store Card if body has an actual card-ending-in phrase (not a promo banner!)
    if re.search(
        r"\b(?:amazon(?:\.com)?\s+(?:prime\s+)?store\s+card|prime\s+store\s+card)\s+(?:ending\s+in|x{2,4}|\*{2,4})\s*\d{4}\b",
        body,
        re.IGNORECASE,
    ):
        return "amazon-synchrony", False, None

    if assume_store_card:
        return "amazon-synchrony", False, "Payment method omitted; assumed Amazon Store Card"
    return "amazon-synchrony", True, "Payment method omitted; enrich-only"


def _extract_amazon_items(body: str) -> List[Dict[str, Any]]:
    """
    Best-effort extraction of item titles, quantities, and unit prices from plain-text
    Amazon order/shipment/digital/refund confirmation emails.
    I7: Rejects discount/coupon/savings/promo/fee lines and negative `-$` amounts.
    """
    items: List[Dict[str, Any]] = []
    lines = [ln.strip() for ln in body.split("\n")]

    ignore_line_re = re.compile(
        r"^(?:order\s*#|order\s+total|grand\s+total|shipment\s+total|total\s+for\s+this|subtotal"
        r"|item\s+subtotal|items?\s*:|shipping\s*(&|and)?\s*handling|estimated\s+tax|tax\s+collected"
        r"|total\s+before\s+tax|promotion|promo\b|coupon|discount|savings|rebate|gift\s+card"
        r"|rewards?\s+points|refund\s+total|total\s+refund|free\s+shipping|subscribe\s*&\s*save"
        r"|sold\s+by|condition\s*:|supplied\s+by|delivered|arriving|track\s+your|view\s+or\s+manage"
        r"|order\s+details|shipping\s+address|billing\s+address|payment\s+method|thank\s+you"
        r"|hello\b|hi\b|your\s+order|we'll\s+send|amazon\.com)\b",
        re.IGNORECASE,
    )
    discount_title_re = re.compile(
        r"\b(?:coupon|discount|savings|promo(?:tion)?|rebate|gift\s+card|rewards?\s+points"
        r"|shipping\s+(?:fee|&|and)|estimated\s+tax|sales\s+tax|delivery\s+fee)\b",
        re.IGNORECASE,
    )

    seen_titles: set = set()
    i = 0
    while i < len(lines):
        ln = lines[i]
        if not ln:
            i += 1
            continue

        # Reject negative dollar amounts (discounts/coupons/credits like "-$5.00", NOT dash separator " - $50.00")
        if re.search(r"(?:^|\s)-\$[0-9]", ln):
            i += 1
            continue

        # Pattern A: "Item Title ... $19.99" or "2 x Item Title - $19.99" on a single line
        m_inline = re.match(
            r"^(?:(?:qty\s*[:.]?\s*)?(\d+)\s*[xX×]\s+)?(.{4,120}?)\s*(?:[-–—|•]\s*|\s{2,}|\s+)(?<!-)\$\s*([0-9,]+\.[0-9]{2})\s*$",
            ln,
            re.IGNORECASE,
        )
        if m_inline and not ignore_line_re.match(ln):
            qty = int(m_inline.group(1) or 1)
            title = re.sub(r"\s+", " ", m_inline.group(2)).strip(" -–—•*:")
            price = _parse_money(m_inline.group(3))
            if (
                len(title) >= 3
                and price > 0
                and not ignore_line_re.match(title)
                and not discount_title_re.search(title)
                and title.lower() not in seen_titles
            ):
                seen_titles.add(title.lower())
                items.append({"title": title, "price": price, "quantity": qty})
                i += 1
                continue

        # Pattern B: Multi-line Amazon block:
        #   Item Title
        #   Sold by: ... (optional)
        #   Qty: 2 (optional)
        #   $19.99 (or Price: $19.99)
        if (
            len(ln) >= 4
            and len(ln) <= 140
            and not ln.startswith("$")
            and not DOLLAR_RE.search(ln)
            and not ignore_line_re.match(ln)
            and not discount_title_re.search(ln)
            and not re.match(r"^(?:qty|quantity|price)\s*[:.]?", ln, re.IGNORECASE)
            and not AMAZON_ORDER_ID_RE.search(ln)
            and not re.fullmatch(r"[=-]{3,}", ln)
        ):
            qty = 1
            price: Optional[float] = None
            advance = 0
            for look in range(1, min(5, len(lines) - i)):
                nxt = lines[i + look]
                if not nxt:
                    break
                if re.search(r"(?:^|\s)-\$[0-9]", nxt):
                    break
                m_qty = re.match(r"^(?:qty|quantity)\s*[:.]?\s*(\d+)\b", nxt, re.IGNORECASE)
                if m_qty:
                    qty = int(m_qty.group(1))
                    advance = look
                    continue
                if re.match(r"^(?:sold\s+by|supplied\s+by|condition)\s*:", nxt, re.IGNORECASE):
                    advance = look
                    continue
                m_pr = re.match(r"^(?:price\s*[:\-]\s*)?\$\s*([0-9,]+\.[0-9]{2})\s*$", nxt, re.IGNORECASE)
                if m_pr:
                    price = _parse_money(m_pr.group(1))
                    advance = look
                    break
                break
            if price is not None and price > 0 and ln.lower() not in seen_titles:
                title = re.sub(r"\s+", " ", ln).strip(" -–—•*:")
                seen_titles.add(title.lower())
                items.append({"title": title, "price": price, "quantity": qty})
                i += advance + 1
                continue

        i += 1

    return items


def parse_amazon_email(
    msg: Dict[str, str],
    tz_name: str = DEFAULT_TIMEZONE,
    account_map: Optional[Dict[str, str]] = None,
    assume_store_card: bool = False,
    store_card_last4: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """Parses an Amazon Order / Shipment / Digital / Refund email into `amazon-email` schema."""
    sender = msg.get("from") or ""
    subject = msg.get("subject") or ""
    body = msg.get("body") or ""
    combined = f"{subject}\n{body}"

    if AMAZON_SKIP_SUBJECT_RE.search(subject):
        return None

    m_order = AMAZON_ORDER_ID_RE.search(combined)
    order_id = m_order.group(1) if m_order else None

    is_refund = bool(
        re.search(r"return@amazon\.com", sender, re.IGNORECASE)
        or re.search(
            r"\b(?:your\s+refund|refund\s+confirmation|refund\s+total|total\s+refund|we'?ve\s+issued\s+your\s+refund)\b",
            combined,
            re.IGNORECASE,
        )
    )
    # M1: `auto-confirm@amazon.com` order confirmations occur before Amazon charges at shipment
    is_order_confirm = bool(re.search(r"auto-confirm@amazon\.com", sender, re.IGNORECASE)) and not is_refund

    # Extract grand/shipment/order/refund total
    amount: Optional[float] = None
    total_patterns = (
        [
            r"(?:total\s+refund|refund\s+total|amount\s+refunded|refund\s+amount)\s*[:\-]?\s*\$\s*([0-9,]+\.[0-9]{2})",
        ]
        if is_refund
        else [
            r"(?:total\s+for\s+this\s+shipment|shipment\s+total|grand\s+total|order\s+total|total\s+charged)\s*[:\-]?\s*\$\s*([0-9,]+\.[0-9]{2})",
            r"(?:^|\n)\s*total\s*[:\-]\s*\$\s*([0-9,]+\.[0-9]{2})",
        ]
    )
    for pat in total_patterns:
        m = re.search(pat, body, re.IGNORECASE)
        if m:
            amount = _parse_money(m.group(1))
            break

    items = _extract_amazon_items(body)
    if amount is None and items:
        amount = round(sum(it["price"] * it.get("quantity", 1) for it in items), 2)
    if amount is None or amount <= 0:
        return None

    if not order_id and not items:
        return None

    tx_date = parse_email_date_to_iso(msg.get("date") or "", tz_name)
    if not tx_date:
        m_ord_date = re.search(
            r"(?:order\s+date|placed\s+on|shipped\s+on|date)\s*[:\-]?\s*([^\n\r]{6,32})",
            body,
            re.IGNORECASE,
        )
        if m_ord_date:
            tx_date = parse_email_date_to_iso(m_ord_date.group(1), tz_name)
    if not tx_date:
        return None

    acct_map = account_map if account_map is not None else KNOWN_NON_SYNCHRONY_ACCOUNTS
    account, enrich_only, acct_note = _detect_amazon_payment_account(
        body,
        acct_map,
        assume_store_card=assume_store_card,
        store_card_last4=store_card_last4,
    )
    if is_order_confirm:
        enrich_only = True
        if not acct_note:
            acct_note = "Order confirmation (charged at shipment); enrich-only"

    if len(items) == 1:
        desc = f"Amazon: {items[0]['title']}"
    elif len(items) > 1:
        joined = ", ".join(it["title"] for it in items)
        full = f"Amazon: {joined}"
        desc = f"{full[:87]}..." if len(full) > 90 else full
    else:
        desc = f"Amazon Order {order_id}" if order_id else "Amazon.com"

    msg_id_clean = re.sub(r"[^a-zA-Z0-9_-]", "", (msg.get("id") or "").strip())
    if order_id and msg_id_clean:
        ext_id = f"amzn-{order_id}-{msg_id_clean[:10]}"
    elif order_id:
        ext_id = f"amzn-{order_id}-{int(round(amount * 100))}"
    else:
        ext_id = _stable_email_ext_id("amzn-email", msg, tx_date, amount)

    note_parts = ["Amazon Order Email"]
    if order_id:
        note_parts.append(f"Order {order_id}")
    if is_refund:
        note_parts.append("Refund")
    if acct_note:
        note_parts.append(acct_note)

    record: Dict[str, Any] = {
        "sourceId": "amazon-email",
        "externalId": ext_id,
        "date": tx_date,
        "description": desc,
        "merchant": "Amazon",
        "amount": amount,
        "status": "Refund" if is_refund else "Purchase",
        "isRefund": is_refund,
        "account": account,
        "notes": " • ".join(note_parts),
        "metadataRichness": "high" if items else "medium",
    }
    if order_id:
        record["orderId"] = order_id
    if items:
        record["items"] = items
    if enrich_only:
        record["enrichOnly"] = True
    return record


def parse_gmail_messages(
    messages: List[Dict[str, str]],
    mode: str = "auto",
    tz_name: str = DEFAULT_TIMEZONE,
    account_map: Optional[Dict[str, str]] = None,
    assume_store_card: bool = False,
    store_card_last4: Optional[str] = None,
) -> List[Dict[str, Any]]:
    synchrony_txs: List[Dict[str, Any]] = []
    amazon_txs: List[Dict[str, Any]] = []

    for msg in messages:
        sender = msg.get("from") or ""
        subject = msg.get("subject") or ""
        is_syf = mode == "synchrony" or (
            mode == "auto"
            and bool(SYNCHRONY_SENDER_RE.search(sender))
            and not bool(AMAZON_SENDER_RE.search(sender))
        )
        is_amzn = mode == "amazon" or (
            mode == "auto"
            and not is_syf
            and bool(AMAZON_SENDER_RE.search(sender) or AMAZON_ORDER_ID_RE.search(f"{subject}\n{msg.get('body', '')}"))
        )

        if is_syf:
            parsed = parse_synchrony_email(
                msg,
                tz_name=tz_name,
                store_card_last4=store_card_last4,
            )
            if parsed:
                synchrony_txs.append(parsed)
        elif is_amzn:
            parsed = parse_amazon_email(
                msg,
                tz_name=tz_name,
                account_map=account_map,
                assume_store_card=assume_store_card,
                store_card_last4=store_card_last4,
            )
            if parsed:
                amazon_txs.append(parsed)

    # Order Synchrony alerts BEFORE Amazon order emails so cross-source enrichment merges cleanly in one pass
    return [*synchrony_txs, *amazon_txs]


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Parse Gmail Synchrony Purchase Alerts and Amazon Order/Shipment Emails into Nebula JSON"
    )
    parser.add_argument(
        "--synchrony-input",
        help="Path to plain-text (`gmail readonly read`) or Gmail API JSON (`--json`) export of Synchrony alert emails",
    )
    parser.add_argument(
        "--amazon-input",
        help="Path to plain-text (`gmail readonly read`) or Gmail API JSON (`--json`) export of Amazon order/shipment/refund emails",
    )
    parser.add_argument(
        "--input",
        "-i",
        help="Combined plain-text or JSON export containing both Synchrony and Amazon emails (auto-detected)",
    )
    parser.add_argument(
        "--merge-with",
        help="Optional Google Wallet JSON file to prepend (orders gpay-plaid -> amazon-synchrony -> amazon-email; fails if missing)",
    )
    parser.add_argument(
        "--assume-store-card",
        action="store_true",
        help="Opt-in: allow Amazon shipment emails that omit payment method to insert standalone as amazon-synchrony (default is strict enrich-only)",
    )
    parser.add_argument(
        "--store-card-last4",
        help="Optional 4-digit suffix of your Synchrony Amazon Store Card to improve account matching",
    )
    parser.add_argument(
        "--max-input-bytes",
        type=int,
        default=DEFAULT_MAX_INPUT_BYTES,
        help=f"Maximum input size in bytes per file (default: {DEFAULT_MAX_INPUT_BYTES})",
    )
    parser.add_argument(
        "--timezone",
        default=DEFAULT_TIMEZONE,
        help=f"IANA timezone for parsing email Date headers (default: {DEFAULT_TIMEZONE})",
    )
    parser.add_argument("--output", "-o", help="Write resulting JSON array to file (default: stdout)")
    args = parser.parse_args()

    if not args.synchrony_input and not args.amazon_input and not args.input:
        sys.stderr.write("Error: Provide at least one of --synchrony-input, --amazon-input, or --input.\n")
        return 2

    if args.store_card_last4 and not re.fullmatch(r"\d{4}", args.store_card_last4):
        sys.stderr.write("Error: --store-card-last4 must be exactly 4 digits.\n")
        return 2

    wallet_rows: List[Dict[str, Any]] = []
    if args.merge_with:
        if not os.path.exists(args.merge_with):
            sys.stderr.write(f"Error: --merge-with file not found: {args.merge_with}\n")
            return 2
        with open(args.merge_with, "r", encoding="utf-8") as wf:
            raw_w = json.load(wf)
        w_list = raw_w.get("transactions", raw_w) if isinstance(raw_w, dict) else raw_w
        if isinstance(w_list, list):
            for item in w_list:
                if isinstance(item, dict):
                    row = dict(item)
                    row.setdefault("sourceId", "gpay-plaid")
                    wallet_rows.append(row)

    syf_rows: List[Dict[str, Any]] = []
    amzn_rows: List[Dict[str, Any]] = []

    if args.synchrony_input:
        syf_msgs = load_emails(args.synchrony_input, max_input_bytes=args.max_input_bytes)
        parsed_syf = parse_gmail_messages(
            syf_msgs,
            mode="synchrony",
            tz_name=args.timezone,
            assume_store_card=args.assume_store_card,
            store_card_last4=args.store_card_last4,
        )
        if syf_msgs and not parsed_syf:
            sys.stderr.write(
                f"Warning: Loaded {len(syf_msgs)} message(s) from {args.synchrony_input} "
                "but parsed 0 Synchrony Amazon Store Card transactions (check email format or filters).\n"
            )
        syf_rows.extend(parsed_syf)
    if args.amazon_input:
        amzn_msgs = load_emails(args.amazon_input, max_input_bytes=args.max_input_bytes)
        parsed_amzn = parse_gmail_messages(
            amzn_msgs,
            mode="amazon",
            tz_name=args.timezone,
            assume_store_card=args.assume_store_card,
            store_card_last4=args.store_card_last4,
        )
        if amzn_msgs and not parsed_amzn:
            sys.stderr.write(
                f"Warning: Loaded {len(amzn_msgs)} message(s) from {args.amazon_input} "
                "but parsed 0 Amazon order/shipment/refund transactions (check email format or filters).\n"
            )
        amzn_rows.extend(parsed_amzn)
    if args.input:
        in_msgs = load_emails(args.input, max_input_bytes=args.max_input_bytes)
        auto_rows = parse_gmail_messages(
            in_msgs,
            mode="auto",
            tz_name=args.timezone,
            assume_store_card=args.assume_store_card,
            store_card_last4=args.store_card_last4,
        )
        if in_msgs and not auto_rows:
            sys.stderr.write(
                f"Warning: Loaded {len(in_msgs)} message(s) from {args.input} "
                "but parsed 0 transactions (check email format or filters).\n"
            )
        for r in auto_rows:
            if r.get("sourceId") == "amazon-synchrony":
                syf_rows.append(r)
            else:
                amzn_rows.append(r)

    combined = [*wallet_rows, *syf_rows, *amzn_rows]
    output_str = json.dumps(combined, indent=2, ensure_ascii=False)
    if args.output:
        with open(args.output, "w", encoding="utf-8") as outf:
            outf.write(output_str + "\n")
    else:
        print(output_str)
    return 0


if __name__ == "__main__":
    sys.exit(main())
