#!/usr/bin/env python3
"""
Nebula Expense Tracker — Pure-Python Google Wallet / Cloud Reconciler (`wallet_reconcile.py`)

Designed for both:
  1. Cloud-native Gemini Scheduled Tasks (no Node.js runtime or repo checkout required;
     100% Python 3 standard library, pairing with `gsheets` / `gdrive` CLIs).
  2. Local CLI execution alongside `ingest_transactions.py`.

Features:
  - 7-day rolling lookback (`T-7` to `Today`) compared against a 14-day active settlement
    window + full sheet history for Stage 1 History Memory and exact SHA-256 deduplication.
  - Deterministic SHA-256 hash: `sha256(f"{date}|{description.strip().lower()}|{amount:.2f}|{type}")`.
  - Month-end Bilt housing date normalization (`days 28..31` and `amount >= minAmount` -> `YYYY-(M+1)-01`)
    with dual aliasHashes (`raw_hash[:16]` and `norm_hash[:16]`) so each calendar month has exactly one
    mortgage expense and re-runs across month boundaries are 100% idempotent.
  - Tombstone filtering from `Notes` tab (`__meta_ingest_state__` + `__meta_ingest_tombstones_1__..4__`)
    so user-deleted rows are never resurrected during a 7-day rolling lookback.
  - Occurrence-aware deduplication (`claimed_existing_ids` + `created_in_batch_ids`), Pending -> Settled
    (`Purchase`) in-place upgrade (same hash, ±3d settlement drift, or `transfers-cc` description shift),
    and restaurant tip drift (+0..3d, +1%..35% tip on provisional/Pending charges).
  - Multi-account Google Wallet (`gpay-plaid`) producer rules:
    account labels (`7702`->`bilt`, `9666`->`manoj bofa`, `8885`/`6823`->`priyanka chase`,
    `4692`->`bofa atmos`, `4359`/`4558`->`wells fargo`), Bilt Housing pass-through legs,
    credit card bill payoffs, and known recurring ACH rules.
  - Outputs 12-column (`Transactions!A:L`) rows with `meta` JSON in Column L and optional
    `--batch-out` file directly consumable by `gsheets mutate batch <SPREADSHEET_ID> -f <file>`.

Safety:
  - 100% Python 3 standard library; zero subprocess calls, zero network calls, zero `eval`/`exec`,
    and zero environment secret reads.
  - Emits `value_input: "RAW"` for every Sheets write/append to prevent spreadsheet formula injection.
  - Strictly allowlists `__meta_workspace_config__` to schema-validated `accountMap` entries only
    (ignores any sheet-sourced regex or rule overrides to prevent ReDoS or semantic hijack).
"""

import argparse
import csv
import datetime
import hashlib
import json
import os
import re
import sys
import uuid
from typing import Any, Dict, List, Optional, Set, Tuple

try:
    from zoneinfo import ZoneInfo
except Exception:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]

DEFAULT_TIMEZONE = "America/Los_Angeles"
MAX_INLINE_TOMBSTONES = 400
TOMBSTONE_CHUNK_SIZE = 400
MAX_TOMBSTONE_CHUNKS = 4
MAX_TOTAL_TOMBSTONES = MAX_INLINE_TOMBSTONES + (TOMBSTONE_CHUNK_SIZE * MAX_TOMBSTONE_CHUNKS)
MAX_RECENT_RUNS = 30


def resolve_local_date_str(
    tz_name: str = DEFAULT_TIMEZONE,
    now_iso: Optional[str] = None,
) -> str:
    """Returns YYYY-MM-DD in the configured timezone (defaults to America/Los_Angeles)."""
    base_dt = (
        datetime.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
        if now_iso
        else datetime.datetime.now(datetime.timezone.utc)
    )
    if base_dt.tzinfo is None:
        base_dt = base_dt.replace(tzinfo=datetime.timezone.utc)
    if ZoneInfo is not None and tz_name:
        try:
            return base_dt.astimezone(ZoneInfo(tz_name)).date().isoformat()
        except Exception as exc:
            sys.stderr.write(f"Warning: Invalid timezone '{tz_name}' ({exc}); falling back to UTC.\n")
    return base_dt.astimezone(datetime.timezone.utc).date().isoformat()

DEFAULT_WORD_BOUNDARY_KEYWORDS: List[str] = [
    "bar",
    "pub",
    "inn",
    "vet",
    "gas",
    "shell",
    "76",
    "gap",
    "rei",
    "ups",
    "irs",
    "hoa",
    "pud",
    "pse",
    "spa",
    "nail",
    "water",
    "train",
    "power",
    "ticket",
    "delivery",
    "rent",
    "food",
    "auto",
    "car",
    "uber",
]

DEFAULT_CATEGORY_KEYWORDS: List[Dict[str, Any]] = [
    {
        "category": "transport",
        "subCategory": "transport-fuel",
        "spendingBucket": "flexible",
        "keywords": ["costco gas"],
    },
    {
        "category": "groceries",
        "subCategory": "groceries-costco",
        "spendingBucket": "flexible",
        "keywords": ["costco"],
    },
    {
        "category": "groceries",
        "subCategory": "groceries-instacart",
        "spendingBucket": "flexible",
        "keywords": ["instacart"],
    },
    {
        "category": "groceries",
        "subCategory": "groceries-supermarket",
        "spendingBucket": "flexible",
        "keywords": [
            "whole foods",
            "trader joe",
            "safeway",
            "kroger",
            "aldi",
            "sprouts",
            "mayuri",
            "fred meyer",
            "jd's market",
            "jds market",
            "ranch 99",
            "99 ranch",
            "qfc",
            "h mart",
            "hmart",
            "grocery",
            "groceries",
            "supermarket",
        ],
    },
    {
        "category": "food",
        "subCategory": "food-takeout",
        "spendingBucket": "flexible",
        "keywords": [
            "doordash",
            "ubereats",
            "uber eats",
            "grubhub",
            "chipotle",
            "sweetgreen",
            "starbucks",
            "blue bottle",
            "coffee",
            "cafe",
            "bakery",
            "takeout",
            "delivery",
        ],
    },
    {
        "category": "food",
        "subCategory": "food-dine-in",
        "spendingBucket": "flexible",
        "keywords": [
            "restaurant",
            "diner",
            "bistro",
            "sushi",
            "osteria",
            "pizza",
            "dining",
            "food & drink",
            "food and drink",
        ],
    },
    {
        "category": "utilities",
        "subCategory": "utilities-electric",
        "spendingBucket": "fixed",
        "keywords": ["electric", "power", "pge", "pg&e", "snohomish county pud"],
    },
    {
        "category": "utilities",
        "subCategory": "utilities-water",
        "spendingBucket": "fixed",
        "keywords": ["water", "sewer", "trash", "waste management", "alderwood water"],
    },
    {
        "category": "utilities",
        "subCategory": "utilities-gas",
        "spendingBucket": "fixed",
        "keywords": ["puget sound energy", "puget heating", "heating"],
    },
    {
        "category": "utilities",
        "subCategory": "utilities-internet",
        "spendingBucket": "fixed",
        "keywords": ["internet", "wifi", "comcast", "xfinity", "broadband", "ziply"],
    },
    {
        "category": "utilities",
        "subCategory": "utilities-phone",
        "spendingBucket": "fixed",
        "keywords": ["verizon", "at&t", "t-mobile", "google fi"],
    },
    {
        "category": "entertainment",
        "subCategory": "entertainment-subs",
        "spendingBucket": "fixed",
        "keywords": [
            "netflix",
            "spotify",
            "hulu",
            "hbo",
            "youtube premium",
            "apple tv",
            "disney",
            "google one",
            "subscription",
        ],
    },
    {
        "category": "entertainment",
        "subCategory": "entertainment-movies",
        "spendingBucket": "flexible",
        "keywords": [
            "movie",
            "cinema",
            "theater",
            "concert",
            "ticket",
            "amusement",
            "recreation center",
        ],
    },
    {
        "category": "transport",
        "subCategory": "transport-fuel",
        "spendingBucket": "flexible",
        "keywords": ["chevron", "shell", "7-eleven", "arco", "mobil", "exxon", "fuel", "gas"],
    },
    {
        "category": "transport",
        "subCategory": "transport-transit",
        "spendingBucket": "flexible",
        "keywords": [
            "uber",
            "lyft",
            "transit",
            "subway",
            "train",
            "parking",
            "waymo",
            "good to go",
            "wsdot",
            "supercharger",
            "tesla",
        ],
    },
    {
        "category": "transport",
        "subCategory": "transport-maint",
        "spendingBucket": "non-monthly",
        "keywords": ["car wash", "geico", "progressive", "auto repair"],
    },
    {
        "category": "travel",
        "subCategory": "travel-flights",
        "spendingBucket": "non-monthly",
        "keywords": [
            "airline",
            "delta air",
            "united air",
            "american air",
            "alaska air",
            "flight",
        ],
    },
    {
        "category": "travel",
        "subCategory": "travel-hotels",
        "spendingBucket": "non-monthly",
        "keywords": ["hotel", "airbnb", "marriott", "hilton", "hyatt", "resort", "lodging"],
    },
    {
        "category": "travel",
        "subCategory": "travel-car",
        "spendingBucket": "non-monthly",
        "keywords": ["hertz", "avis", "enterprise rent"],
    },
    {
        "category": "healthcare",
        "subCategory": "healthcare-pharmacy",
        "spendingBucket": "flexible",
        "keywords": ["pharmacy", "cvs", "walgreens"],
    },
    {
        "category": "healthcare",
        "subCategory": "healthcare-dental",
        "spendingBucket": "flexible",
        "keywords": ["dentist", "dental", "vision", "optometry"],
    },
    {
        "category": "healthcare",
        "subCategory": "healthcare-doctor",
        "spendingBucket": "flexible",
        "keywords": [
            "doctor",
            "medical",
            "copay",
            "clinic",
            "hospital",
            "harborview",
            "evergreenhealth",
            "uw medicine",
        ],
    },
    {
        "category": "shopping",
        "subCategory": "shopping-amazon",
        "spendingBucket": "flexible",
        "keywords": ["amazon", "amzn", "amz*"],
    },
    {
        "category": "shopping",
        "subCategory": "shopping-apparel",
        "spendingBucket": "flexible",
        "keywords": [
            "apparel",
            "clothing",
            "nike",
            "uniqlo",
            "nordstrom",
            "macys",
            "zara",
            "stitch fix",
        ],
    },
    {
        "category": "misc",
        "subCategory": "misc-salon",
        "spendingBucket": "flexible",
        "keywords": ["salon", "barber", "haircut", "spa", "nail"],
    },
]

DEFAULT_RULES: Dict[str, Any] = {
    "defaultSpreadsheetId": "1Whmjhktu_sgdw9WYFYx9JydpB61JU2RGuCm7AT_USLY",
    "spreadsheetName": "Nebula Expense - PriyMan",
    "sourceId": "gpay-plaid",
    "lookbackDays": 7,
    "sheetWindowDays": 14,
    "accountMap": {
        "7702": {"label": "bilt", "displayName": "Bilt Palladium (7702)"},
        "9666": {"label": "manoj bofa", "displayName": "BofA SafeBalance (9666)"},
        "8885": {"label": "priyanka chase", "displayName": "Chase Total Checking (8885)"},
        "4692": {"label": "bofa atmos", "displayName": "BofA Atmos Ascent Visa (4692)"},
        "4359": {"label": "wells fargo", "displayName": "Wells Fargo Checking (4359)"},
        "6823": {"label": "priyanka chase", "displayName": "Chase Savings (6823)"},
        "4558": {"label": "wells fargo", "displayName": "Wells Fargo Way2Save (4558)"},
    },
    "biltHousingRules": [
        {
            "pattern": r"^bilt\s+housing\s+payment$",
            "account": "7702",
            "type": "expense",
            "category": "housing",
            "subCategory": "housing-mortgage",
            "spendingBucket": "fixed",
            "description": "Bilt Housing Payment",
            "normalizeMonthEndToFirstOfNextMonth": True,
            "minAmount": 1000,
        },
        {
            "pattern": r"^payment\s*-\s*bilt\s+housing$",
            "account": "7702",
            "type": "transfer",
            "category": "housing",
            "subCategory": "housing-mortgage",
            "spendingBucket": None,
            "description": "Payment - Bilt Housing",
            "normalizeMonthEndToFirstOfNextMonth": True,
            "minAmount": 1000,
        },
        {
            "pattern": r"bilt\s+card\s+des:housing",
            "account": "9666",
            "type": "transfer",
            "category": "housing",
            "subCategory": "housing-mortgage",
            "spendingBucket": None,
            "description": "Bilt",
            "preserveRawInNotes": True,
            "normalizeMonthEndToFirstOfNextMonth": True,
            "minAmount": 1000,
        },
    ],
    "creditCardPayoffPatterns": [
        r"\bbilt\s+card\s+pmt\b",
        r"\bamazon\s+corp\s+syf\s+paymn?t\b",
        r"\bsyf\s+paymn?t\b",
        r"\bpayment\s+to\s+crd\b",
        r"\bpending\s+payment\b",
        r"^payment$",
        r"\bpayment\s*-?\s*thank\s+you\b",
        r"\bcredit\s+card\s+payment\b",
        r"\bsynchrony\s+bank\s+payment\b",
        r"\bchase\s+credit\s+crd\b",
        r"\bciti\s+autopay\b",
        r"\bamex\s+epayment\b",
        r"\bwells\s+fargo\s+payment\b",
        r"\bpayment\s+from\s+chk\b",
    ],
    "knownRecurringRules": [
        {
            "pattern": r"\bwoodinville\s+8609257058\b",
            "type": "expense",
            "category": "child-care",
            "subCategory": None,
            "spendingBucket": "fixed",
            "confidence": 0.96,
        },
        {
            "pattern": r"\bzg\s*-\s*your\s+rental\b|\byour\s+rental\s+rent\b",
            "type": "income",
            "category": "income",
            "subCategory": "income-investment",
            "spendingBucket": None,
            "confidence": 0.96,
        },
        {
            "pattern": r"\bgoogle\s+llc\s+payroll\b|^google$",
            "requireIncomeContext": True,
            "type": "income",
            "category": "income",
            "subCategory": "income-salary",
            "spendingBucket": None,
            "confidence": 0.96,
        },
        {
            "pattern": r"\bpuget\s+sound\s+energy\b|\bpuget\s+heating\b",
            "type": "expense",
            "category": "utilities",
            "subCategory": "utilities-gas",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\bsnohomish\s+county\s+pud\b",
            "type": "expense",
            "category": "utilities",
            "subCategory": "utilities-electric",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\balderwood\s+water\b|\bwaste\s+management\b",
            "type": "expense",
            "category": "utilities",
            "subCategory": "utilities-water",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\bgoogle\s+fi\b",
            "type": "expense",
            "category": "utilities",
            "subCategory": "utilities-phone",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\bziply\b",
            "type": "expense",
            "category": "utilities",
            "subCategory": "utilities-internet",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\bgoogle\s+one\b",
            "type": "expense",
            "category": "entertainment",
            "subCategory": "entertainment-subs",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\beastside\s+exterminators\b",
            "type": "expense",
            "category": "housing",
            "subCategory": "housing-hoa",
            "spendingBucket": "fixed",
            "confidence": 0.95,
        },
        {
            "pattern": r"\bgoogle\s+store\b",
            "type": "expense",
            "category": "merchandise",
            "subCategory": "merchandise-electronics",
            "spendingBucket": "flexible",
            "confidence": 0.92,
        },
        {
            "pattern": r"\bmel'?s\s+barber\b",
            "type": "expense",
            "category": "misc",
            "subCategory": "misc-salon",
            "spendingBucket": "flexible",
            "confidence": 0.92,
        },
    ],
    "wordBoundaryKeywords": DEFAULT_WORD_BOUNDARY_KEYWORDS,
    "categoryKeywords": DEFAULT_CATEGORY_KEYWORDS,
}

GENERIC_PAYMENT_RAILS: Set[str] = {
    "zelle",
    "venmo",
    "paypal",
    "cash app",
    "cashapp",
    "ach",
    "wire",
    "check",
    "payment",
}

MULTI_CATEGORY_MARKETPLACES: Set[str] = {
    "amazon",
    "target",
    "walmart",
    "costco",
    "sams club",
    "fred meyer",
    "meijer",
    "bj s wholesale",
}

PROCESSOR_PREFIX_RE = re.compile(
    r"^(?:sq\s*\*|tst\s*\*|pp\s*\*|paypal\s*\*|sp\s*\*|awl\s*\*|dd\s*\*|doordash\s*\*|uber\s*\*|caviar\s*\*|toast\s*\*)\s*",
    re.IGNORECASE,
)

TRAILING_STORE_RE = re.compile(
    r"\s+(?:#\s*\d+|\bstore\s*#?\s*\d+|\b(?:ca|ny|tx|wa|fl|il|nj|va|ga|nc|mi|az|co|nv|md|mn|wi|tn|ut|ct|sc|ky|al|nh|ri|mt|sd|nd|ak|vt|wy|dc)\b|\b\d{4,}\b|\b\d{3}-\d{3}-\d{4}\b)+$",
    re.IGNORECASE,
)


def compute_tx_hash(date_str: str, description: str, amount: float, tx_type: str) -> str:
    """Computes the canonical Nebula SHA-256 transaction hash."""
    clean_date = (date_str or "").strip()[:10]
    clean_desc = (description or "").strip().lower()
    clean_amt = f"{abs(float(amount)):.2f}"
    clean_type = (tx_type or "expense").strip().lower()
    raw = f"{clean_date}|{clean_desc}|{clean_amt}|{clean_type}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def normalize_merchant_name(raw: str) -> str:
    if not raw:
        return ""
    s = raw.strip()
    s = PROCESSOR_PREFIX_RE.sub("", s)
    if re.match(r"^amazon\s*:", s, re.IGNORECASE):
        return "amazon"
    if re.search(
        r"\b(?:amzn|amazon\.com|amazon\s+mktp|amazon\s+marketplace|synchrony\s+amazon|amz\*amazon)\b",
        s,
        re.IGNORECASE,
    ):
        return "amazon"
    s = re.sub(r"\*[a-z0-9]+", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"[_/|]+", " ", s)
    s = re.sub(r"\bst-[a-z0-9]{6,}\b", " ", s, flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", s).strip()
    s = TRAILING_STORE_RE.sub("", s).strip()
    s = re.sub(r"[#*.,:;!?()-]+$", "", s).strip()
    return s.lower()


def get_merchant_family(raw: str) -> str:
    if not raw:
        return ""
    trimmed = raw.strip()
    lower = trimmed.lower()
    if re.match(r"^amazon\s*:", trimmed, re.IGNORECASE):
        return "amazon"
    if re.search(r"\bwhole\s*foods\b", lower):
        return "whole foods"
    if re.search(r"\bprime\s+video\b", lower):
        return "prime video"
    if re.search(r"\b(?:amzn|amazon)\b|\bamz\s*\*", lower):
        return "amazon"
    if re.search(r"\bbilt\s+(?:rewards|rent|dining)\b", lower):
        return "bilt"
    if re.search(r"\btarget\b", lower):
        return "target"
    if re.search(r"\bwalmart\b|\bwal-mart\b|\bwm\s+supercenter\b", lower):
        return "walmart"
    if re.search(r"\bcostco\s+gas\b", lower):
        return "costco gas"
    if re.search(r"\bcostco\b", lower):
        return "costco"
    if re.search(r"\btrader\s+joe'?s\b", lower):
        return "trader joes"
    if re.search(r"\bstarbucks\b", lower):
        return "starbucks"
    if re.search(r"\bchipotle\b", lower):
        return "chipotle"
    if re.search(r"\buber\s*eats\b", lower):
        return "uber eats"
    if re.search(r"\buber\b", lower):
        return "uber"
    if re.search(r"\blyft\b", lower):
        return "lyft"
    if re.search(r"\bdoordash\b|\bdd\s*\*", lower):
        return "doordash"
    return normalize_merchant_name(raw)


def is_opaque_marketplace(desc: str, merchant: Optional[str] = None) -> bool:
    if re.search(r"\bcostco\s+gas\b", f"{desc or ''} {merchant or ''}", re.IGNORECASE):
        return False
    fam = get_merchant_family(merchant or desc)
    if fam not in MULTI_CATEGORY_MARKETPLACES:
        return False
    trimmed = (desc or "").strip()
    if re.match(r"^[a-z0-9\s]+:\s+\S+", trimmed, re.IGNORECASE):
        return False
    return True


def tokens_match_on_boundaries(norm_a: str, norm_b: str) -> bool:
    shorter = norm_a if len(norm_a) <= len(norm_b) else norm_b
    longer = norm_b if len(norm_a) <= len(norm_b) else norm_a
    if len(shorter) < 4:
        return False
    if re.search(rf"\b{re.escape(shorter)}\b", longer, re.IGNORECASE):
        return True
    stop_tokens = {"payment", "bill", "online", "store", "inc", "llc", "corp", "the"}
    short_tokens = [t for t in shorter.split() if len(t) >= 2 and t not in stop_tokens]
    long_tokens = set(longer.split())
    if short_tokens and any(len(t) >= 4 for t in short_tokens):
        return all(t in long_tokens for t in short_tokens)
    return False


def history_merchants_match(history_desc: str, target_desc: str, target_merchant: Optional[str] = None) -> bool:
    a = normalize_merchant_name(history_desc)
    fam_a = get_merchant_family(history_desc)
    for b_raw in [target_merchant, target_desc]:
        if not b_raw:
            continue
        nb = normalize_merchant_name(b_raw)
        if not a or not nb:
            continue
        if a == nb:
            return True
        fam_b = get_merchant_family(b_raw)
        if fam_a and fam_a == fam_b:
            return True
        first_a = a.split()[0] if a.split() else ""
        first_b = nb.split()[0] if nb.split() else ""
        if a in GENERIC_PAYMENT_RAILS or nb in GENERIC_PAYMENT_RAILS:
            continue
        if first_a in GENERIC_PAYMENT_RAILS or first_b in GENERIC_PAYMENT_RAILS:
            continue
        shorter = a if len(a) <= len(nb) else nb
        if len(shorter.split()) < 2:
            continue
        if tokens_match_on_boundaries(a, nb):
            return True
    return False


def merchants_match(desc_a: str, desc_b: str) -> bool:
    norm_a = normalize_merchant_name(desc_a)
    norm_b = normalize_merchant_name(desc_b)
    if not norm_a or not norm_b:
        return False
    if norm_a == norm_b:
        return True
    fam_a = get_merchant_family(desc_a)
    fam_b = get_merchant_family(desc_b)
    if fam_a and fam_a == fam_b:
        return True
    if norm_a in GENERIC_PAYMENT_RAILS or norm_b in GENERIC_PAYMENT_RAILS:
        return False
    return tokens_match_on_boundaries(norm_a, norm_b)


def parse_iso_date(date_str: str) -> Optional[datetime.date]:
    try:
        return datetime.date.fromisoformat(str(date_str).strip()[:10])
    except ValueError:
        return None


def days_between(date_a: str, date_b: str) -> int:
    da = parse_iso_date(date_a)
    db = parse_iso_date(date_b)
    if not da or not db:
        return 999999
    return abs((da - db).days)


def signed_days_between(date_earlier: str, date_later: str) -> int:
    da = parse_iso_date(date_earlier)
    db = parse_iso_date(date_later)
    if not da or not db:
        return 999999
    return (db - da).days


SOURCE_PROVENANCE_LABELS: Dict[str, str] = {
    "gpay-plaid": "Google Wallet (Plaid)",
    "amazon-synchrony": "Synchrony Email Alert",
    "amazon-email": "Amazon Order Email",
    "bilt-plaid": "Bilt (Plaid)",
}

ACCOUNT_DISPLAY_ALIASES: Dict[str, str] = {
    "bilt card": "bilt",
    "bilt palladium": "bilt",
    "bilt mastercard": "bilt",
    "amazon card": "amazon-synchrony",
    "amazon store card": "amazon-synchrony",
    "amazon prime store card": "amazon-synchrony",
    "prime store card": "amazon-synchrony",
    "amazon synchrony": "amazon-synchrony",
    "amazon-synchrony": "amazon-synchrony",
    "synchrony amazon": "amazon-synchrony",
    "synchrony": "amazon-synchrony",
}

AMAZON_SYNCHRONY_ACCOUNT_RE = re.compile(
    r"\b(?:amazon(?:\s+prime)?\s+store\s+card|prime\s+store\s+card|amazon\s+card|amazon[-\s]synchrony|synchrony(?:\s+bank|\s+amazon)?)\b",
    re.IGNORECASE,
)


def extract_account_digits(raw_account: str, rules: Dict[str, Any]) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """Returns (digits_4, canonical_label, display_name) from an account string, labels, or notes."""
    text = (raw_account or "").strip()
    if not text:
        return None, None, None
    lower = text.lower()
    account_map = rules.get("accountMap", {})
    # 1. Check explicit 4-digit account numbers first (avoids matching "BILT CARD PMT" on 8885/9666 as 7702)
    for digits, info in account_map.items():
        if re.search(rf"\b{re.escape(digits)}\b", text):
            return digits, info.get("label"), info.get("displayName")
    # 2. Then check canonical account label names
    for digits, info in account_map.items():
        lbl = info.get("label", "").lower()
        if lbl and re.search(rf"\b{re.escape(lbl)}\b", lower):
            return digits, info.get("label"), info.get("displayName")
    # 2b. Recognize Amazon Store Card / Synchrony descriptors (with optional 4-digit suffix)
    if AMAZON_SYNCHRONY_ACCOUNT_RE.search(text):
        m_last4 = re.search(
            r"\((\d{4})\)|(?:card|acct|account|ending\s+in|x{2,4}|\*{2,4}|:)\s*#?(\d{4})\b",
            text,
            re.IGNORECASE,
        )
        digits = (m_last4.group(1) or m_last4.group(2)) if m_last4 else None
        disp = f"Amazon Store Card ({digits})" if digits else "Amazon Store Card"
        return digits, "amazon-synchrony", disp
    # 3. Only extract unknown 4-digit suffixes when bare-4-digit, parenthesized, or explicitly prefixed
    #    (never grab calendar years like 2026 or store numbers like #0110)
    if re.fullmatch(r"\d{4}", text):
        digits = text
        info = account_map.get(digits, {})
        return digits, info.get("label", digits), info.get("displayName", text)
    m = re.search(
        r"\((\d{4})\)|(?:card|acct|account|ending\s+in|x{2,4}|\*{2,4})\s*#?(\d{4})\b",
        text,
        re.IGNORECASE,
    )
    if m:
        digits = m.group(1) or m.group(2)
        info = account_map.get(digits, {})
        return digits, info.get("label", digits), info.get("displayName", text)
    return None, None, None


def canonicalize_account_key(raw_acc: Optional[str], rules: Dict[str, Any]) -> Optional[str]:
    if not raw_acc:
        return None
    text = str(raw_acc).strip()
    if not text:
        return None
    _, mapped_label, _ = extract_account_digits(text, rules)
    if mapped_label:
        norm_mapped = mapped_label.strip().lower()
        return ACCOUNT_DISPLAY_ALIASES.get(norm_mapped, norm_mapped)
    lower = re.sub(r"\s+", " ", text.lower())
    return ACCOUNT_DISPLAY_ALIASES.get(lower, lower)


def _parse_account_brand_last4(key: str) -> Tuple[Optional[str], Optional[str]]:
    if re.fullmatch(r"\d{4}", key):
        return None, key
    if ":" in key:
        brand, suffix = key.split(":", 1)
        last4 = suffix if re.fullmatch(r"\d{4}", suffix) else None
        return brand or None, last4
    return key or None, None


def accounts_are_compatible(
    acc_a: Optional[str],
    acc_b: Optional[str],
    rules: Dict[str, Any],
) -> bool:
    key_a = canonicalize_account_key(acc_a, rules)
    key_b = canonicalize_account_key(acc_b, rules)
    if not key_a or not key_b:
        return True
    if key_a == key_b:
        return True
    brand_a, last4_a = _parse_account_brand_last4(key_a)
    brand_b, last4_b = _parse_account_brand_last4(key_b)
    if brand_a and brand_b and brand_a != brand_b:
        return False
    if last4_a and last4_b and last4_a != last4_b:
        return False
    return True


def allocate_largest_remainder_cents(total_amount: float, weights: List[float]) -> List[float]:
    """Hamilton's Largest-Remainder method in integer cents (exact parity with normalizer.ts)."""
    if not weights:
        return []
    total_cents = int(round(abs(float(total_amount)) * 100))
    if len(weights) == 1:
        return [round(total_cents / 100.0, 2)]

    clean_weights = [max(0.0, float(w or 0.0)) for w in weights]
    weight_sum = sum(clean_weights)
    if weight_sum <= 0:
        base = total_cents // len(clean_weights)
        rem = total_cents - base * len(clean_weights)
        return [round((base + (1 if i < rem else 0)) / 100.0, 2) for i in range(len(clean_weights))]

    exact_quotas = [(w / weight_sum) * total_cents for w in clean_weights]
    floored = [int(q) for q in exact_quotas]
    remainder_cents = total_cents - sum(floored)

    indices_by_rem = sorted(
        range(len(clean_weights)),
        key=lambda i: (-(exact_quotas[i] - floored[i]), i),
    )
    for i in range(remainder_cents):
        floored[indices_by_rem[i % len(indices_by_rem)]] += 1

    return [round(c / 100.0, 2) for c in floored]


def resolve_merchant_prefix(raw: Dict[str, Any]) -> str:
    merchant = str(raw.get("merchant") or "").strip()
    if merchant:
        return merchant
    desc = str(raw.get("description") or "").strip()
    if get_merchant_family(desc) == "amazon":
        return "Amazon"
    if ":" in desc:
        prefix = desc.split(":", 1)[0].strip()
        if prefix:
            return prefix
    return "Order"


def format_consolidated_item_description(merchant_prefix: str, titles: List[str]) -> str:
    clean_titles = [t.strip() for t in titles if t and t.strip()]
    if not clean_titles:
        return merchant_prefix
    full = f"{merchant_prefix}: {', '.join(clean_titles)}"
    return f"{full[:87]}..." if len(full) > 90 else full


def row_is_pending(tx: Dict[str, Any]) -> bool:
    meta = tx.get("meta") or {}
    if isinstance(meta.get("provisional"), bool):
        return bool(meta["provisional"])
    notes = (tx.get("notes") or "").lower()
    desc = (tx.get("description") or "").lower()
    return bool(re.search(r"\bpending\b", f"{notes} {desc}"))


def strip_pending_from_notes(notes: str) -> str:
    if not notes:
        return ""
    cleaned = re.sub(r"\s*[•·|-]\s*pending\b", "", notes, flags=re.IGNORECASE)
    cleaned = re.sub(r"\bpending\s*[•·|-]\s*", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"\(\s*pending\s*\)", "", cleaned, flags=re.IGNORECASE)
    cleaned = re.sub(r"^pending$", "", cleaned.strip(), flags=re.IGNORECASE)
    return cleaned.strip()


def resolve_modal_spending_bucket(group: List[Dict[str, Any]], category_id: str) -> str:
    bucket_stats: Dict[str, Dict[str, Any]] = {}
    for tx in group:
        b = tx.get("spendingBucket")
        if b not in ("fixed", "flexible", "non-monthly"):
            continue
        tx_date = str(tx.get("date") or "")
        prev = bucket_stats.get(b)
        if not prev:
            bucket_stats[b] = {"count": 1, "latestDate": tx_date}
        else:
            prev["count"] += 1
            if tx_date > prev["latestDate"]:
                prev["latestDate"] = tx_date

    if bucket_stats:
        best_bucket = max(
            bucket_stats.items(),
            key=lambda kv: (kv[1]["count"], kv[1]["latestDate"]),
        )[0]
        return best_bucket

    cat_lower = (category_id or "").strip().lower()
    if cat_lower in ("housing", "rent", "utilities", "child-care"):
        return "fixed"
    if cat_lower in ("travel", "insurance", "taxes"):
        return "non-monthly"
    return "flexible"


def _is_user_verified_history_row(tx: Dict[str, Any]) -> bool:
    meta = tx.get("meta") or {}
    if meta.get("categorizedBy") == "user":
        return True
    user_edited = meta.get("userEdited")
    return isinstance(user_edited, list) and "category" in user_edited


def lookup_history_classification(
    description: str,
    merchant: Optional[str],
    existing_txs: List[Dict[str, Any]],
    target_type: str = "expense",
) -> Optional[Dict[str, Any]]:
    if is_opaque_marketplace(description, merchant):
        return None

    target_fam = get_merchant_family(merchant or description)
    is_enriched_marketplace = target_fam in MULTI_CATEGORY_MARKETPLACES
    clean_target_desc = (description or "").strip().lower()

    candidates: List[Dict[str, Any]] = []
    for tx in existing_txs:
        cat = tx.get("category") or ""
        sub = tx.get("subCategory") or None
        if not cat or cat == "transfers":
            continue
        if tx.get("type") != target_type:
            continue
        if cat == "misc" and (not sub or sub == "misc-other"):
            continue
        labels = [str(l).strip().lower() for l in (tx.get("labels") or [])]
        if "needs-review" in labels or "refund" in labels or "reimbursement" in labels:
            continue
        meta_review = (tx.get("meta") or {}).get("review") or {}
        if meta_review and not meta_review.get("resolvedAt") and meta_review.get("reason") == "category":
            continue
        if is_enriched_marketplace:
            # Prevent enriched multi-category marketplace items ("Amazon: Baby Wipes")
            # from learning across unrelated items ("Amazon: HDMI Cable")
            if (tx.get("description") or "").strip().lower() != clean_target_desc:
                continue
            candidates.append(tx)
        elif history_merchants_match(tx.get("description", ""), description, merchant):
            candidates.append(tx)

    if not candidates:
        return None

    # Prioritize user-verified rows so manual UI corrections override legacy auto-categorized history
    verified_candidates = [c for c in candidates if _is_user_verified_history_row(c)]
    pool = verified_candidates if verified_candidates else candidates

    counts: Dict[Tuple[str, Optional[str]], List[Dict[str, Any]]] = {}
    for c in pool:
        key = (c["category"], c.get("subCategory") or None)
        counts.setdefault(key, []).append(c)

    best_key, best_group = max(counts.items(), key=lambda kv: len(kv[1]))
    purity = len(best_group) / len(pool)
    if purity < 0.6:
        return None

    modal_bucket = None if target_type == "income" else resolve_modal_spending_bucket(best_group, best_key[0])
    return {
        "category": best_key[0],
        "subCategory": best_key[1],
        "spendingBucket": modal_bucket,
        "confidence": min(0.92, 0.78 + purity * 0.14),
        "categorizedBy": "history",
    }


def keyword_matches_text(keyword: str, text_lower: str, word_boundary_set: Set[str]) -> bool:
    kw_lower = keyword.lower().strip()
    if not kw_lower:
        return False
    if kw_lower in word_boundary_set or len(kw_lower) <= 3:
        return bool(re.search(rf"\b{re.escape(kw_lower)}\b", text_lower, re.IGNORECASE))
    return kw_lower in text_lower


KNOWN_CANONICAL_CATEGORY_IDS: Set[str] = {
    "groceries",
    "shopping",
    "merchandise",
    "utilities",
    "food",
    "entertainment",
    "misc",
    "income",
    "transfers",
    "travel",
    "housing",
    "transport",
    "healthcare",
    "child-care",
    "insurance",
    "taxes",
}


def _default_bucket_for_category(category_id: str, sub_category_id: Optional[str] = None) -> str:
    cat_lower = (category_id or "").strip().lower()
    sub_lower = (sub_category_id or "").strip().lower()
    if (
        sub_lower == "entertainment-subs"
        or sub_lower.startswith("housing-")
        or sub_lower.startswith("utilities-")
        or cat_lower in ("housing", "rent", "utilities", "child-care")
    ):
        return "fixed"
    if (
        sub_lower == "transport-maint"
        or sub_lower.startswith("travel-")
        or cat_lower in ("travel", "insurance", "taxes")
    ):
        return "non-monthly"
    return "flexible"


def classify_wallet_item(
    raw: Dict[str, Any],
    existing_txs: List[Dict[str, Any]],
    rules: Dict[str, Any],
    source_id: str = "gpay-plaid",
) -> Dict[str, Any]:
    """Normalizes and classifies a single transaction across Google Wallet, Synchrony, or Amazon sources."""
    raw_desc = str(raw.get("description") or raw.get("merchant") or "Transaction").strip()
    raw_merchant = str(raw.get("merchant") or "").strip() or None
    raw_status = str(raw.get("status") or raw.get("type") or "").strip()
    raw_explicit_cat_str = str(raw.get("category") or "").strip()
    raw_explicit_sub = str(raw.get("subCategory") or "").strip() or None
    raw_explicit_bucket = str(raw.get("spendingBucket") or "").strip() or None
    if raw_explicit_bucket not in ("fixed", "flexible", "non-monthly"):
        raw_explicit_bucket = None

    known_cat_ids = set(KNOWN_CANONICAL_CATEGORY_IDS)
    for entry in rules.get("categoryKeywords", DEFAULT_CATEGORY_KEYWORDS):
        if entry.get("category"):
            known_cat_ids.add(str(entry["category"]).strip().lower())
    for tx in existing_txs:
        if tx.get("category"):
            known_cat_ids.add(str(tx["category"]).strip().lower())

    explicit_category: Optional[str] = None
    if raw_explicit_cat_str:
        cat_lower_cand = raw_explicit_cat_str.lower()
        has_explicit_companion = (
            raw_explicit_sub is not None
            or raw_explicit_bucket is not None
            or raw.get("categorizedBy") is not None
        )
        if cat_lower_cand in known_cat_ids and (
            has_explicit_companion or raw_explicit_cat_str == cat_lower_cand
        ):
            explicit_category = cat_lower_cand
    if raw_explicit_sub and not re.fullmatch(r"[a-z0-9][a-z0-9\-_]{0,63}", raw_explicit_sub):
        raw_explicit_sub = None

    raw_category_hint = str(
        raw.get("categoryHint")
        or raw.get("walletCategory")
        or ("" if explicit_category else raw_explicit_cat_str)
        or ""
    ).strip()
    raw_account = str(raw.get("account") or raw.get("card") or "").strip()
    raw_notes = str(raw.get("notes") or "").strip()

    raw_amount_float = float(raw.get("amount", 0.0))
    amt_val = abs(round(raw_amount_float, 2))
    is_pending = bool(
        raw.get("pending")
        or raw.get("provisional")
        or "pending" in raw_status.lower()
        or "pending" in raw_notes.lower()
        or bool(re.search(r"\bpending\b", raw_desc.lower()))
    )

    acc_digits, acc_label, acc_display = extract_account_digits(raw_account, rules)
    if acc_label is None and raw_notes:
        acc_digits, acc_label, acc_display = extract_account_digits(raw_notes, rules)
    if acc_label is None and raw_account:
        acc_label = ACCOUNT_DISPLAY_ALIASES.get(raw_account.lower(), raw_account)
        acc_display = raw_account
    if acc_label is None and source_id in ("amazon-synchrony", "amazon-email"):
        acc_label = "amazon-synchrony"
        acc_display = "Amazon Store Card"
    merchant_and_hint = " ".join(filter(None, [raw_desc, raw_merchant, raw_category_hint]))

    is_income_context = (
        raw_status.lower() in ("income", "deposit", "payroll")
        or raw_category_hint.lower() == "income"
        or bool(
            re.search(
                r"\b(?:payroll|direct\s+deposit|your\s+rental|rental\s+income)\b",
                merchant_and_hint,
                re.IGNORECASE,
            )
        )
    )
    is_refund = (
        raw_status.lower() != "transfer"
        and not is_income_context
        and bool(
            raw.get("isRefund")
            or "refund" in raw_status.lower()
            or bool(
                re.search(
                    r"\b(?:refund|reversal|return\s+credit|reimbursement|chargeback)\b",
                    raw_desc,
                    re.IGNORECASE,
                )
            )
            or raw_amount_float < 0
        )
    )

    # Build provenance note if not explicitly provided
    provenance_label = SOURCE_PROVENANCE_LABELS.get(source_id, source_id or "Google Wallet (Plaid)")
    provenance_parts = [provenance_label]
    if acc_display:
        provenance_parts.append(acc_display)
    if is_pending:
        provenance_parts.append("Pending")

    # 1. Check Bilt Housing Pass-Through Rules
    for b_rule in rules.get("biltHousingRules", []):
        if re.search(b_rule["pattern"], raw_desc, re.IGNORECASE) or re.search(
            b_rule["pattern"], merchant_and_hint, re.IGNORECASE
        ):
            req_acc = b_rule.get("account")
            if not req_acc or not acc_digits or req_acc == acc_digits:
                final_desc = b_rule.get("description") or raw_desc
                if b_rule.get("preserveRawInNotes") and raw_desc.lower() != final_desc.lower():
                    provenance_parts.append(raw_desc)
                notes_out = raw_notes or " • ".join(provenance_parts)
                if is_pending and "pending" not in notes_out.lower():
                    notes_out = f"{notes_out} • Pending"
                tx_type = b_rule["type"]
                bucket = b_rule.get("spendingBucket")
                labels: List[str] = []
                return {
                    "description": final_desc,
                    "amount": amt_val,
                    "type": tx_type,
                    "category": b_rule["category"],
                    "subCategory": b_rule.get("subCategory"),
                    "spendingBucket": bucket,
                    "labels": labels,
                    "notes": notes_out,
                    "account": acc_label,
                    "provisional": is_pending,
                    "confidence": 0.96,
                    "categorizedBy": "keyword",
                    "reviewReason": None,
                    "reviewDetail": None,
                    "normalizeMonthEndToFirstOfNextMonth": bool(
                        b_rule.get("normalizeMonthEndToFirstOfNextMonth")
                    ),
                    "minAmount": float(b_rule.get("minAmount") or 0.0),
                }

    # 2. Check Credit Card Bill Payoffs (Transfer) — isolated from free-text `raw_notes`
    if raw_status.lower() == "transfer" or any(
        re.search(pat, raw_desc, re.IGNORECASE) or re.search(pat, merchant_and_hint, re.IGNORECASE)
        for pat in rules.get("creditCardPayoffPatterns", [])
    ):
        notes_out = raw_notes or " • ".join(provenance_parts)
        labels = []
        return {
            "description": raw_desc,
            "amount": amt_val,
            "type": "transfer",
            "category": "transfers",
            "subCategory": "transfers-cc",
            "spendingBucket": None,
            "labels": labels,
            "notes": notes_out,
            "account": acc_label,
            "provisional": is_pending,
            "confidence": 0.98,
            "categorizedBy": "keyword",
            "reviewReason": None,
            "reviewDetail": None,
        }

    # 3. Determine Income vs Expense vs Refund (isolated from free-text `raw_notes`)
    is_pure_income = not is_refund and (
        is_income_context or raw_status.lower() == "credit"
    )
    tx_type = "income" if (is_pure_income or is_refund) else "expense"

    # 3b. Honor explicit Nebula category override (e.g., 2-pass Gemini Spark categorization)
    if explicit_category:
        if explicit_category.lower() == "transfers":
            tx_type = "transfer"
        elif explicit_category.lower() == "income" and not is_refund:
            tx_type = "income"
            is_pure_income = True
        bucket = (
            (raw_explicit_bucket or _default_bucket_for_category(explicit_category, raw_explicit_sub))
            if (tx_type == "expense" or is_refund)
            else None
        )
        labels = ["refund"] if is_refund else []
        notes_out = raw_notes or " • ".join(provenance_parts)
        return {
            "description": raw_desc,
            "amount": amt_val,
            "type": tx_type,
            "category": explicit_category,
            "subCategory": raw_explicit_sub,
            "spendingBucket": bucket,
            "labels": labels,
            "notes": notes_out,
            "account": acc_label,
            "provisional": is_pending,
            "confidence": float(raw.get("confidence") or 0.9),
            "categorizedBy": str(raw.get("categorizedBy") or "llm"),
            "reviewReason": None,
            "reviewDetail": None,
        }

    # 4. Stage 1: Ledger History Memory (runs BEFORE Stage 2 rules so user-verified categories win)
    hist = lookup_history_classification(
        raw_desc,
        raw_merchant,
        existing_txs,
        target_type="income" if is_pure_income else "expense",
    )
    if not hist and not is_refund and not raw_status:
        inc_hist = lookup_history_classification(
            raw_desc,
            raw_merchant,
            existing_txs,
            target_type="income",
        )
        if inc_hist and inc_hist.get("category") == "income":
            hist = inc_hist
            tx_type = "income"
            is_pure_income = True

    if hist:
        bucket = hist["spendingBucket"] if (tx_type == "expense" or is_refund) else None
        labels = ["refund"] if is_refund else []
        notes_out = raw_notes or " • ".join(provenance_parts)
        return {
            "description": raw_desc,
            "amount": amt_val,
            "type": tx_type,
            "category": hist["category"],
            "subCategory": hist["subCategory"],
            "spendingBucket": bucket,
            "labels": labels,
            "notes": notes_out,
            "account": acc_label,
            "provisional": is_pending,
            "confidence": hist["confidence"],
            "categorizedBy": "history",
            "reviewReason": None,
            "reviewDetail": None,
        }

    # 5. Stage 2a: Known Recurring ACH / Merchant Rules (isolated from free-text `raw_notes`)
    for k_rule in rules.get("knownRecurringRules", []):
        if re.search(k_rule["pattern"], raw_desc, re.IGNORECASE) or re.search(
            k_rule["pattern"], merchant_and_hint, re.IGNORECASE
        ):
            if k_rule.get("requireIncomeContext") and not is_pure_income:
                continue
            resolved_type = "income" if is_refund else k_rule["type"]
            bucket = k_rule.get("spendingBucket") if (resolved_type == "expense" or is_refund) else None
            labels = ["refund"] if is_refund else []
            notes_out = raw_notes or " • ".join(provenance_parts)
            return {
                "description": raw_desc,
                "amount": amt_val,
                "type": resolved_type,
                "category": k_rule["category"],
                "subCategory": k_rule.get("subCategory"),
                "spendingBucket": bucket,
                "labels": labels,
                "notes": notes_out,
                "account": acc_label,
                "provisional": is_pending,
                "confidence": k_rule.get("confidence", 0.95),
                "categorizedBy": "keyword",
                "reviewReason": None,
                "reviewDetail": None,
            }

    # 6. Stage 2b: Keyword & Category-Hint Rules (isolated from `raw_notes`, with word-boundary protection)
    # For enriched marketplace items ("Amazon: Whole Foods Milk"), test item text first so item keywords win over "amazon"
    norm_merchant_and_hint = merchant_and_hint.lower()
    item_text_only = ""
    if ":" in raw_desc and not is_opaque_marketplace(raw_desc, raw_merchant):
        item_text_only = " ".join(filter(None, [raw_desc.split(":", 1)[1].strip(), raw_category_hint])).lower()
    wb_set = {w.lower() for w in rules.get("wordBoundaryKeywords", DEFAULT_WORD_BOUNDARY_KEYWORDS)}
    cat_kw_entries = rules.get("categoryKeywords", DEFAULT_CATEGORY_KEYWORDS)

    search_texts = [t for t in [item_text_only, norm_merchant_and_hint] if t]
    for search_text in search_texts:
        for entry in cat_kw_entries:
            cat_id = entry["category"]
            sub_id = entry.get("subCategory")
            default_bucket = entry.get("spendingBucket", "flexible")
            kw_list = entry.get("keywords", [])
            if any(keyword_matches_text(kw, search_text, wb_set) for kw in kw_list):
                opaque = is_opaque_marketplace(raw_desc, raw_merchant) and not is_refund
                conf = 0.55 if opaque else 0.85
                rev_reason = "category" if opaque else None
                rev_detail = (
                    "Un-itemized marketplace charge; category may need item enrichment or review."
                    if opaque
                    else None
                )
                bucket = default_bucket if (tx_type == "expense" or is_refund) else None
                labels = [
                    l
                    for l in [
                        ("refund" if is_refund else None),
                        ("needs-review" if rev_reason else None),
                    ]
                    if l
                ]
                notes_out = raw_notes or " • ".join(provenance_parts)
                return {
                    "description": raw_desc,
                    "amount": amt_val,
                    "type": tx_type,
                    "category": cat_id,
                    "subCategory": sub_id,
                    "spendingBucket": bucket,
                    "labels": labels,
                    "notes": notes_out,
                    "account": acc_label,
                    "provisional": is_pending,
                    "confidence": conf,
                    "categorizedBy": "keyword",
                    "reviewReason": rev_reason,
                    "reviewDetail": rev_detail,
                }

    # 7. Graceful Fallback -> 'misc / misc-other' (or 'income / income-other') + flag for review
    fallback_cat = "income" if is_pure_income else "misc"
    fallback_sub = "income-other" if is_pure_income else "misc-other"
    bucket = "flexible" if (tx_type == "expense" or is_refund) else None
    labels = [l for l in [("refund" if is_refund else None), "needs-review"] if l]
    notes_out = raw_notes or " • ".join(provenance_parts)
    return {
        "description": raw_desc,
        "amount": amt_val,
        "type": tx_type,
        "category": fallback_cat,
        "subCategory": fallback_sub,
        "spendingBucket": bucket,
        "labels": labels,
        "notes": notes_out,
        "account": acc_label,
        "provisional": is_pending,
        "confidence": 0.35,
        "categorizedBy": "fallback",
        "reviewReason": "category",
        "reviewDetail": "Unrecognized merchant or description; assigned to Miscellaneous for review.",
    }


def expand_raw_to_candidates(
    raw: Dict[str, Any],
    existing_txs: List[Dict[str, Any]],
    rules: Dict[str, Any],
    item_source_id: str,
    raw_date: str,
) -> List[Dict[str, Any]]:
    """
    Expands a single incoming transaction into 1..K classified candidates.
    When `raw["items"]` is present, consolidates items by resolved
    `(category, subCategory, spendingBucket, type)` and allocates exact cents
    via Largest-Remainder (`allocate_largest_remainder_cents`).
    """
    items = raw.get("items")
    base_ext_id = str(raw.get("externalId") or "").strip() or None
    base_order_id = str(raw.get("orderId") or "").strip() or None

    if not isinstance(items, list) or len(items) == 0:
        single = classify_wallet_item(raw, existing_txs, rules, source_id=item_source_id)
        single["externalId"] = base_ext_id
        single["orderId"] = base_order_id
        explicit_richness = str(raw.get("metadataRichness") or "").strip().lower()
        if explicit_richness in ("high", "medium", "low"):
            single["metadataRichness"] = explicit_richness
        elif is_opaque_marketplace(single["description"], raw.get("merchant")):
            single["metadataRichness"] = "low"
        elif re.match(r"^[a-z0-9\s]+:\s+\S+", single["description"], re.IGNORECASE):
            single["metadataRichness"] = "high"
        else:
            single["metadataRichness"] = "medium"
        return [single]

    abs_amount = abs(round(float(raw.get("amount", 0.0)), 2))
    items_subtotal = sum(
        abs(float(it.get("price") or 0.0)) * float(it.get("quantity") if it.get("quantity") is not None else 1.0)
        for it in items
        if isinstance(it, dict)
    )
    has_amount_mismatch = (
        items_subtotal > 0.0
        and abs_amount > 0.0
        and abs(items_subtotal - abs_amount) / abs_amount > 0.25
    )
    mismatch_detail = (
        f"Item subtotal (${items_subtotal:.2f}) differs from total charge (${abs_amount:.2f}) "
        "by >25% (possible gift card, promo, or partial shipment)."
        if has_amount_mismatch
        else None
    )

    merchant_prefix = resolve_merchant_prefix(raw)
    groups: List[Dict[str, Any]] = []
    group_index_by_key: Dict[Tuple[str, Optional[str], Optional[str], str], int] = {}

    for it in items:
        if not isinstance(it, dict):
            continue
        title = str(it.get("title") or "").strip()
        if not title:
            continue
        qty = float(it.get("quantity") if it.get("quantity") is not None else 1.0)
        item_weight = abs(float(it.get("price") or 0.0)) * qty
        item_raw: Dict[str, Any] = {
            "date": raw_date,
            "description": f"{merchant_prefix}: {title}",
            "merchant": merchant_prefix,
            "amount": raw.get("amount", 0.0),
            "status": raw.get("status"),
            "type": raw.get("type"),
            "isRefund": raw.get("isRefund"),
            "pending": raw.get("pending"),
            "provisional": raw.get("provisional"),
            "account": raw.get("account") or raw.get("card"),
            "notes": raw.get("notes"),
            "category": it.get("category") or raw.get("category"),
            "subCategory": it.get("subCategory") or raw.get("subCategory"),
            "spendingBucket": it.get("spendingBucket") or raw.get("spendingBucket"),
            "categoryHint": it.get("categoryHint") or raw.get("categoryHint"),
            "confidence": it.get("confidence") or raw.get("confidence"),
            "categorizedBy": it.get("categorizedBy") or raw.get("categorizedBy"),
        }
        classified_it = classify_wallet_item(item_raw, existing_txs, rules, source_id=item_source_id)
        g_key = (
            classified_it["category"],
            classified_it.get("subCategory"),
            classified_it.get("spendingBucket"),
            classified_it["type"],
        )
        if g_key in group_index_by_key:
            grp = groups[group_index_by_key[g_key]]
            grp["titles"].append(title)
            grp["weight"] += item_weight
            grp["classified"]["confidence"] = min(
                grp["classified"]["confidence"], classified_it["confidence"]
            )
            if not grp["classified"].get("reviewReason") and classified_it.get("reviewReason"):
                grp["classified"]["reviewReason"] = classified_it["reviewReason"]
                grp["classified"]["reviewDetail"] = classified_it.get("reviewDetail")
        else:
            group_index_by_key[g_key] = len(groups)
            groups.append({"classified": classified_it, "titles": [title], "weight": item_weight})

    if not groups:
        single = classify_wallet_item(raw, existing_txs, rules, source_id=item_source_id)
        single["externalId"] = base_ext_id
        single["orderId"] = base_order_id
        single["metadataRichness"] = "medium"
        return [single]

    allocated = allocate_largest_remainder_cents(abs_amount, [g["weight"] for g in groups])
    resolved_order_id = base_order_id or base_ext_id or f"order-{raw_date}-{int(round(abs_amount * 100))}"

    candidates: List[Dict[str, Any]] = []
    for idx, grp in enumerate(groups):
        c = dict(grp["classified"])
        c["amount"] = allocated[idx]
        c["description"] = format_consolidated_item_description(merchant_prefix, grp["titles"])
        c["orderId"] = resolved_order_id
        c["metadataRichness"] = "high"
        c["labels"] = list(c.get("labels") or [])
        if len(groups) == 1:
            c["externalId"] = base_ext_id
        else:
            c["externalId"] = f"{base_ext_id}#split-{idx + 1}" if base_ext_id else None
        if has_amount_mismatch:
            c["reviewReason"] = "amount-mismatch"
            c["reviewDetail"] = mismatch_detail
            if "needs-review" not in c["labels"]:
                c["labels"].append("needs-review")
        candidates.append(c)
    return candidates


def sanitize_sheet_cell(val: Any) -> str:
    if val is None:
        return ""
    return re.sub(r"[\r\n\t]+", " ", str(val)).strip()


def tx_to_sheet_row(tx: Dict[str, Any]) -> List[Any]:
    """Serializes a Transaction dict to the canonical 12-column (`Transactions!A:L`) row."""
    labels_json = json.dumps(tx.get("labels") or [], ensure_ascii=False)
    meta_json = json.dumps(tx.get("meta") or {}, ensure_ascii=False, separators=(",", ":"))
    return [
        sanitize_sheet_cell(tx["id"]),
        sanitize_sheet_cell(tx["date"]),
        sanitize_sheet_cell(tx["category"]),
        sanitize_sheet_cell(tx.get("subCategory") or ""),
        tx["amount"],
        sanitize_sheet_cell(tx["type"]),
        sanitize_sheet_cell(tx["description"]),
        sanitize_sheet_cell(tx.get("notes") or ""),
        labels_json,
        sanitize_sheet_cell(tx.get("hash") or ""),
        sanitize_sheet_cell(tx.get("spendingBucket") or ""),
        meta_json,
    ]


def parse_sheet_row_dict(
    row_dict: Dict[str, str],
    row_number: int,
    rules: Dict[str, Any],
) -> Optional[Dict[str, Any]]:
    raw_id = (row_dict.get("id") or "").strip()
    raw_date = (row_dict.get("date") or "").strip()[:10]
    raw_desc = (row_dict.get("description") or "").strip()
    raw_amt = (row_dict.get("amount") or "").strip()
    if not raw_id and not raw_date and not raw_desc and not raw_amt:
        return None

    labels_raw = row_dict.get("labels") or "[]"
    try:
        labels = json.loads(labels_raw) if labels_raw.strip() else []
    except Exception:
        labels = []
    meta_raw = row_dict.get("meta") or ""
    try:
        meta = json.loads(meta_raw) if meta_raw.strip() else {}
    except Exception:
        meta = {}
    raw_user_edited = meta.get("userEdited")
    user_edited_fields = raw_user_edited if isinstance(raw_user_edited, list) else []
    if not meta.get("account") and "account" not in user_edited_fields:
        labels_str = " ".join(str(l) for l in labels).strip()
        _, acc_label, _ = extract_account_digits(labels_str, rules)
        if not acc_label and row_dict.get("notes"):
            _, acc_label, _ = extract_account_digits(row_dict.get("notes") or "", rules)
        if acc_label:
            meta["account"] = acc_label
    try:
        amt_float = round(float(raw_amt.replace("$", "").replace(",", "") or 0.0), 2)
    except Exception:
        amt_float = 0.0

    return {
        "rowNumber": row_number,
        "id": raw_id or str(uuid.uuid4()),
        "date": raw_date,
        "category": (row_dict.get("category") or "misc").strip(),
        "subCategory": (row_dict.get("subCategory") or "").strip() or None,
        "amount": amt_float,
        "type": (row_dict.get("type") or "expense").strip(),
        "description": raw_desc,
        "notes": row_dict.get("notes") or "",
        "labels": labels,
        "hash": (row_dict.get("hash") or "").strip(),
        "spendingBucket": (row_dict.get("spendingBucket") or "").strip() or None,
        "meta": meta,
    }


def load_transactions_tsv(tsv_path: str, rules: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Loads Transactions.tsv using unquoted TSV parsing (`QUOTE_NONE`) so quotes in notes never shift `rowNumber`."""
    rows: List[Dict[str, Any]] = []
    with open(tsv_path, "r", encoding="utf-8-sig") as f:
        reader = csv.reader(f, delimiter="\t", quoting=csv.QUOTE_NONE)
        header: Optional[List[str]] = None
        for row_idx, raw_cells in enumerate(reader, start=1):
            if row_idx == 1:
                header = [c.strip() for c in raw_cells]
                continue
            if not raw_cells or all(not c.strip() for c in raw_cells):
                continue
            if not header:
                continue
            row_dict = {
                header[i]: (raw_cells[i] if i < len(raw_cells) else "")
                for i in range(len(header))
            }
            parsed = parse_sheet_row_dict(row_dict, row_idx, rules)
            if parsed:
                rows.append(parsed)
    return rows


def load_transactions_json(json_path: str, rules: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Loads a 2D JSON grid from `gsheets readonly read <ID> 'Transactions!A:L' --json`."""
    rows: List[Dict[str, Any]] = []
    with open(json_path, "r", encoding="utf-8") as f:
        payload = json.load(f)
    grid = payload.get("values", payload) if isinstance(payload, dict) else payload
    if not isinstance(grid, list) or not grid:
        return rows
    header = [str(c).strip() for c in grid[0]]
    for row_idx, raw_cells in enumerate(grid[1:], start=2):
        if not isinstance(raw_cells, list) or all(not str(c).strip() for c in raw_cells):
            continue
        row_dict = {
            header[i]: (str(raw_cells[i]) if i < len(raw_cells) and raw_cells[i] is not None else "")
            for i in range(len(header))
        }
        parsed = parse_sheet_row_dict(row_dict, row_idx, rules)
        if parsed:
            rows.append(parsed)
    return rows


def load_locks_json(locks_json_path: Optional[str]) -> Set[str]:
    """Loads locked YYYY-MM months from `Locks!A:C` JSON (`gsheets readonly read <ID> 'Locks!A:C' --json`)."""
    locked_months: Set[str] = set()
    if locks_json_path is None:
        return locked_months
    if not os.path.exists(locks_json_path):
        raise FileNotFoundError(f"Locks JSON file not found: {locks_json_path}")
    with open(locks_json_path, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)
    grid = raw_payload.get("values", raw_payload) if isinstance(raw_payload, dict) else raw_payload
    if not isinstance(grid, list):
        return locked_months
    for idx, row in enumerate(grid):
        if not isinstance(row, list) or len(row) < 2:
            continue
        month_val = str(row[0]).strip()
        if idx == 0 and month_val.lower() == "month":
            continue
        locked_raw = row[1]
        is_locked = (
            locked_raw is True
            or str(locked_raw).strip().lower() == "true"
        )
        if is_locked and re.match(r"^\d{4}-\d{2}$", month_val):
            locked_months.add(month_val)
    return locked_months


def load_ingest_state_from_notes(
    notes_json_path: Optional[str],
    now_iso: Optional[str] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    """
    Loads IngestState and row metadata from unbounded `Notes!A:B` JSON.
    Returns `(ingest_state, notes_meta)` where `notes_meta` tracks:
      - `stateRow`: first row index containing `__meta_ingest_state__`
      - `duplicateStateRows`: any duplicate `__meta_ingest_state__` or duplicate chunk row indices to clear
      - `overflowRowMap`: `{chunk_idx: row_num}` for `__meta_ingest_tombstones_1__..N__`
      - `activeLock`: active lease lock dict if `__meta_ingest_lock__` is unexpired
    """
    default_state: Dict[str, Any] = {
        "version": 1,
        "tombstones": [],
        "sources": {},
        "recentRuns": [],
    }
    notes_meta: Dict[str, Any] = {
        "stateRow": None,
        "duplicateStateRows": [],
        "overflowRowMap": {},
        "activeLock": None,
        "workspaceConfig": None,
    }
    if notes_json_path is None:
        return default_state, notes_meta
    if not os.path.exists(notes_json_path):
        raise FileNotFoundError(f"Notes JSON file not found: {notes_json_path}")

    with open(notes_json_path, "r", encoding="utf-8") as f:
        raw_payload = json.load(f)

    grid = raw_payload.get("values", raw_payload) if isinstance(raw_payload, dict) else raw_payload
    if not isinstance(grid, list):
        return default_state, notes_meta

    now_dt = (
        datetime.datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
        if now_iso
        else datetime.datetime.now(datetime.timezone.utc)
    )

    overflow_chunks: Dict[int, List[str]] = {}
    for idx, row in enumerate(grid, start=1):
        if not row or len(row) < 2:
            continue
        key = str(row[0]).strip()
        val_str = str(row[1]).strip()
        if key == "__meta_ingest_state__":
            if notes_meta["stateRow"] is None:
                notes_meta["stateRow"] = idx
                try:
                    wrapper = json.loads(val_str)
                    inner = (
                        json.loads(wrapper["text"])
                        if isinstance(wrapper, dict) and "text" in wrapper
                        else wrapper
                    )
                    if isinstance(inner, dict):
                        default_state.update(inner)
                except Exception:
                    pass
            else:
                notes_meta["duplicateStateRows"].append(idx)
        elif key.startswith("__meta_ingest_tombstones_"):
            try:
                chunk_idx = int(key.replace("__meta_ingest_tombstones_", "").replace("__", ""))
                if chunk_idx not in notes_meta["overflowRowMap"]:
                    notes_meta["overflowRowMap"][chunk_idx] = idx
                else:
                    notes_meta["duplicateStateRows"].append(idx)
                wrapper = json.loads(val_str)
                inner = (
                    json.loads(wrapper["text"])
                    if isinstance(wrapper, dict) and "text" in wrapper
                    else wrapper
                )
                if isinstance(inner, list):
                    existing_chunk = overflow_chunks.get(chunk_idx) or []
                    overflow_chunks[chunk_idx] = list(dict.fromkeys([*existing_chunk, *(str(x) for x in inner)]))
            except Exception:
                pass
        elif key == "__meta_ingest_lock__" and val_str:
            try:
                wrapper = json.loads(val_str)
                inner = (
                    json.loads(wrapper["text"])
                    if isinstance(wrapper, dict) and "text" in wrapper
                    else wrapper
                )
                if isinstance(inner, dict) and inner.get("expiresAt"):
                    exp_dt = datetime.datetime.fromisoformat(
                        str(inner["expiresAt"]).replace("Z", "+00:00")
                    )
                    if exp_dt > now_dt:
                        notes_meta["activeLock"] = inner
            except Exception:
                pass
        elif key == "__meta_workspace_config__" and val_str:
            try:
                wrapper = json.loads(val_str)
                inner = (
                    json.loads(wrapper["text"])
                    if isinstance(wrapper, dict) and "text" in wrapper
                    else wrapper
                )
                if isinstance(inner, dict):
                    notes_meta["workspaceConfig"] = inner
            except Exception:
                pass

    combined_tombstones = list(default_state.get("tombstones") or [])
    for c_idx in sorted(overflow_chunks.keys()):
        combined_tombstones.extend(overflow_chunks[c_idx])
    default_state["tombstones"] = list(dict.fromkeys(combined_tombstones))[-MAX_TOTAL_TOMBSTONES:]

    return default_state, notes_meta


def _clear_category_review(tx: Dict[str, Any], now_str: str) -> None:
    """Clears an active 'category' review reason on `tx` after rich item-level enrichment."""
    meta = dict(tx.get("meta") or {})
    rev = meta.get("review")
    if isinstance(rev, dict) and not rev.get("resolvedAt"):
        reasons = list(rev.get("reasons") or ([rev["reason"]] if rev.get("reason") else []))
        remaining = [r for r in reasons if r != "category"]
        if not remaining:
            rev = dict(rev, resolvedAt=now_str)
            meta["review"] = rev
            tx["labels"] = [l for l in (tx.get("labels") or []) if l != "needs-review"]
        else:
            rev = dict(rev, reason=remaining[0], reasons=remaining)
            meta["review"] = rev
        tx["meta"] = meta
    elif "needs-review" in (tx.get("labels") or []) and not rev:
        tx["labels"] = [l for l in (tx.get("labels") or []) if l != "needs-review"]


def _candidate_is_richer(existing: Dict[str, Any], incoming: Dict[str, Any]) -> bool:
    """Returns True when an incoming cross-source candidate has richer item/merchant detail than `existing`."""
    existing_opaque = is_opaque_marketplace(existing.get("description") or "")
    incoming_opaque = is_opaque_marketplace(incoming.get("description") or "")
    if existing_opaque and not incoming_opaque:
        return True
    if incoming.get("metadataRichness") == "high" and existing_opaque:
        return True
    if existing.get("category") == "misc" and incoming.get("category") != "misc" and not incoming_opaque:
        return True
    return False


def reconcile_wallet_batch(
    existing_txs: List[Dict[str, Any]],
    incoming_raw: List[Dict[str, Any]],
    ingest_state: Dict[str, Any],
    rules: Dict[str, Any],
    reference_date: Optional[str] = None,
    lookback_days: Optional[int] = None,
    now_iso: Optional[str] = None,
    locked_months: Optional[Set[str]] = None,
    timezone_name: str = DEFAULT_TIMEZONE,
    source_id: Optional[str] = None,
    cross_source_window_days: int = 4,
) -> Dict[str, Any]:
    now_str = now_iso or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    ref_date_str = reference_date or resolve_local_date_str(timezone_name, now_iso)
    lb_days = lookback_days if lookback_days is not None else int(rules.get("lookbackDays", 7))
    sheet_window_days = int(rules.get("sheetWindowDays", 14))
    default_source_id = (source_id or rules.get("sourceId") or "gpay-plaid").strip()
    locked_month_set: Set[str] = set(locked_months or ())

    ref_date = parse_iso_date(ref_date_str)
    cutoff_date = (ref_date - datetime.timedelta(days=lb_days)).isoformat() if ref_date and lb_days > 0 else None

    tombstone_list: List[str] = list(dict.fromkeys(ingest_state.get("tombstones") or []))
    tombstones: Set[str] = set(tombstone_list)

    summary = {
        "totalInput": len(incoming_raw),
        "inserted": 0,
        "insertedFlagged": 0,
        "updatedPendingToSettled": 0,
        "mergedTipAdjusted": 0,
        "mergedEnriched": 0,
        "skippedDuplicate": 0,
        "skippedTombstoned": 0,
        "skippedBeforeLookback": 0,
        "skippedLockedMonth": 0,
        "skippedEnrichOnly": 0,
    }

    append_rows: List[List[Any]] = []
    inserted_txs: List[Dict[str, Any]] = []
    update_ops: List[Dict[str, Any]] = []
    flagged_txs: List[Dict[str, Any]] = []
    deferred_locked: List[Dict[str, Any]] = []
    records: List[Dict[str, Any]] = []

    working_ledger = [
        dict(t, labels=list(t.get("labels") or []), meta=dict(t.get("meta") or {}))
        for t in existing_txs
    ]
    claimed_existing_ids: Set[str] = set()
    skipped_locked_ids: Set[str] = set()
    created_in_batch_ids: Set[str] = set()
    per_source_ingested: Dict[str, int] = {}

    def _upsert_update_op(tx: Dict[str, Any], status_name: str) -> None:
        row_vals = tx_to_sheet_row(tx)
        if tx["id"] in created_in_batch_ids:
            for b_idx, b_tx in enumerate(inserted_txs):
                if b_tx["id"] == tx["id"]:
                    was_flagged = any(f["id"] == tx["id"] for f in flagged_txs)
                    now_flagged = "needs-review" in (tx.get("labels") or [])
                    inserted_txs[b_idx] = tx
                    append_rows[b_idx] = row_vals
                    if was_flagged and not now_flagged:
                        summary["insertedFlagged"] = max(0, summary["insertedFlagged"] - 1)
                        summary["inserted"] += 1
                        flagged_txs[:] = [f for f in flagged_txs if f["id"] != tx["id"]]
                    elif not was_flagged and now_flagged:
                        summary["inserted"] = max(0, summary["inserted"] - 1)
                        summary["insertedFlagged"] += 1
                        flagged_txs.append(tx)
                    break
            return

        op_entry = {
            "rowNumber": tx.get("rowNumber"),
            "id": tx["id"],
            "status": status_name,
            "tx": tx,
            "row": row_vals,
        }
        for u_idx, existing_op in enumerate(update_ops):
            if existing_op["id"] == tx["id"]:
                update_ops[u_idx] = op_entry
                break
        else:
            update_ops.append(op_entry)

    def _insert_candidate_tx(
        cand: Dict[str, Any],
        tx_date: str,
        raw_date: str,
        item_source_id: str,
        explicit_id: Optional[str] = None,
        extra_sources: Optional[List[str]] = None,
        extra_external_ids: Optional[Dict[str, str]] = None,
        extra_alias_hashes: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        c_hash = compute_tx_hash(tx_date, cand["description"], cand["amount"], cand["type"])
        c_raw_hash = compute_tx_hash(raw_date, cand["description"], cand["amount"], cand["type"])
        new_id = str(explicit_id or uuid.uuid4())
        review_obj = None
        if cand.get("reviewReason"):
            review_obj = {
                "reason": cand["reviewReason"],
                "reasons": [cand["reviewReason"]],
                "detail": cand.get("reviewDetail"),
                "flaggedAt": now_str,
            }
        alias_hashes = list(
            dict.fromkeys([*(extra_alias_hashes or []), c_hash[:16], c_raw_hash[:16]])
        )
        merged_sources = list(dict.fromkeys([*(extra_sources or []), item_source_id]))
        merged_ext_ids: Dict[str, str] = dict(extra_external_ids or {})
        if cand.get("externalId"):
            merged_ext_ids[item_source_id] = str(cand["externalId"])

        meta_obj: Dict[str, Any] = {
            "sources": merged_sources,
            "aliasHashes": alias_hashes,
            "confidence": cand["confidence"],
            "categorizedBy": cand["categorizedBy"],
            "ingestedAt": now_str,
            "updatedAt": now_str,
        }
        if merged_ext_ids:
            meta_obj["externalIds"] = merged_ext_ids
        if cand.get("orderId"):
            meta_obj["orderId"] = cand["orderId"]
        if cand.get("account"):
            meta_obj["account"] = cand["account"]
        if cand.get("provisional"):
            meta_obj["provisional"] = True
        if review_obj:
            meta_obj["review"] = review_obj

        new_tx: Dict[str, Any] = {
            "id": new_id,
            "date": tx_date,
            "category": cand["category"],
            "subCategory": cand.get("subCategory"),
            "amount": cand["amount"],
            "type": cand["type"],
            "description": cand["description"],
            "notes": cand.get("notes") or "",
            "labels": list(cand.get("labels") or []),
            "hash": c_hash,
            "spendingBucket": cand.get("spendingBucket"),
            "meta": meta_obj,
        }
        working_ledger.append(new_tx)
        created_in_batch_ids.add(new_id)
        inserted_txs.append(new_tx)
        append_rows.append(tx_to_sheet_row(new_tx))
        return new_tx

    for idx, raw in enumerate(incoming_raw):
        item_source_id = str(raw.get("sourceId") or default_source_id).strip() or default_source_id
        per_source_ingested.setdefault(item_source_id, 0)
        raw_date = str(raw.get("date") or "").strip()[:10]
        candidates = expand_raw_to_candidates(raw, working_ledger, rules, item_source_id, raw_date)
        classified = candidates[0]
        total_input_amount = abs(round(float(raw.get("amount", classified["amount"])), 2))

        # Month-end Bilt housing date normalization (days 28..31 and amount >= minAmount -> 1st of next month)
        tx_date = raw_date
        if (
            len(candidates) == 1
            and classified.get("normalizeMonthEndToFirstOfNextMonth")
            and classified["amount"] >= float(classified.get("minAmount") or 1000.0)
        ):
            d_obj = parse_iso_date(raw_date)
            if d_obj and d_obj.day >= 28:
                next_year = d_obj.year + (1 if d_obj.month == 12 else 0)
                next_month = 1 if d_obj.month == 12 else d_obj.month + 1
                tx_date = datetime.date(next_year, next_month, 1).isoformat()
                posted_tag = f"Posted {raw_date}"
                if posted_tag.lower() not in (classified.get("notes") or "").lower():
                    classified["notes"] = (
                        f"{classified['notes']} • {posted_tag}"
                        if classified.get("notes")
                        else posted_tag
                    )

        # Check lookback cutoff AFTER month-end normalization
        if cutoff_date and tx_date < cutoff_date:
            summary["skippedBeforeLookback"] += 1
            records.append({"inputIndex": idx, "status": "skipped_before_lookback", "date": tx_date})
            continue

        tx_hash = compute_tx_hash(
            tx_date,
            classified["description"],
            classified["amount"],
            classified["type"],
        )
        raw_hash = compute_tx_hash(
            raw_date,
            classified["description"],
            classified["amount"],
            classified["type"],
        )
        short_h = tx_hash[:16]
        raw_short_h = raw_hash[:16]
        candidate_hashes = {tx_hash, raw_hash}
        candidate_short_hashes = {short_h, raw_short_h}
        ext_id = str(raw.get("externalId") or "").strip() or None
        all_cand_ext_ids = {
            e for e in [ext_id, *(c.get("externalId") for c in candidates)] if e
        }
        all_cand_hashes = set(candidate_hashes)
        all_cand_short_hashes = set(candidate_short_hashes)
        for c in candidates:
            ch = compute_tx_hash(tx_date, c["description"], c["amount"], c["type"])
            all_cand_hashes.add(ch)
            all_cand_short_hashes.add(ch[:16])

        # 1. Check Tombstones (against externalIds, split externalIds, normalized and raw hashes)
        if (
            bool(all_cand_ext_ids & tombstones)
            or bool(all_cand_short_hashes & tombstones)
            or bool(all_cand_hashes & tombstones)
        ):
            summary["skippedTombstoned"] += 1
            records.append({"inputIndex": idx, "status": "skipped_tombstoned", "hash": tx_hash})
            continue

        # 1b. Same-Source `externalId` Idempotency (matches single rows and `#split-N` children)
        if ext_id:
            same_ext_matches = [
                t
                for t in working_ledger
                if (
                    ((t.get("meta") or {}).get("externalIds") or {}).get(item_source_id) == ext_id
                    or str(((t.get("meta") or {}).get("externalIds") or {}).get(item_source_id) or "").startswith(
                        f"{ext_id}#split-"
                    )
                )
            ]
            if same_ext_matches:
                for m_tx in same_ext_matches:
                    if m_tx["id"] not in created_in_batch_ids:
                        claimed_existing_ids.add(m_tx["id"])
                summary["skippedDuplicate"] += 1
                records.append(
                    {
                        "inputIndex": idx,
                        "status": "skipped_exact_duplicate",
                        "id": same_ext_matches[0]["id"],
                    }
                )
                continue

        # 1c. Same-Source `orderId` + amount idempotency (M1: prevents order-confirm + shipment emails double-inserting)
        cand_order_id = classified.get("orderId")
        if item_source_id == "amazon-email" and cand_order_id:
            same_order_rows = [
                t
                for t in working_ledger
                if item_source_id in ((t.get("meta") or {}).get("sources") or [])
                and (t.get("meta") or {}).get("orderId") == cand_order_id
                and t["type"] == classified["type"]
            ]
            if same_order_rows:
                # Check per-email/shipment groups or whole order sum
                by_ext_grp: Dict[str, List[Dict[str, Any]]] = {}
                for r_tx in same_order_rows:
                    r_ext = str(((r_tx.get("meta") or {}).get("externalIds") or {}).get(item_source_id) or r_tx["id"])
                    base_ext = re.sub(r"#split-\d+$", "", r_ext)
                    by_ext_grp.setdefault(base_ext, []).append(r_tx)
                matched_existing_order = any(
                    abs(round(sum(float(x["amount"]) for x in grp), 2) - total_input_amount) <= 0.01
                    for grp in by_ext_grp.values()
                ) or (
                    abs(round(sum(float(x["amount"]) for x in same_order_rows), 2) - total_input_amount) <= 0.01
                )
                if matched_existing_order:
                    for m_tx in same_order_rows:
                        if m_tx["id"] not in created_in_batch_ids:
                            claimed_existing_ids.add(m_tx["id"])
                    summary["skippedDuplicate"] += 1
                    records.append(
                        {
                            "inputIndex": idx,
                            "status": "skipped_exact_duplicate",
                            "id": same_order_rows[0]["id"],
                        }
                    )
                    continue

        is_enrich_only = bool(raw.get("enrichOnly"))
        is_email_producer = item_source_id in ("amazon-email", "amazon-synchrony")

        # 2. Check Exact Hash or Alias Hash Match (Unclaimed existing rows with compatible account first)
        exact_match = None
        if len(candidates) == 1 and not is_enrich_only:
            exact_match = next(
                (
                    t
                    for t in working_ledger
                    if t["id"] not in created_in_batch_ids
                    and t["id"] not in claimed_existing_ids
                    and t["id"] not in skipped_locked_ids
                    and accounts_are_compatible(
                        t.get("meta", {}).get("account"), classified["account"], rules
                    )
                    and (
                        t.get("hash") in candidate_hashes
                        or bool(candidate_short_hashes & set(t.get("meta", {}).get("aliasHashes") or []))
                    )
                    # I4: distinct externalIds from the same source represent separate charges, not duplicates
                    and not (
                        ext_id
                        and ((t.get("meta") or {}).get("externalIds") or {}).get(item_source_id)
                        and re.sub(
                            r"#split-\d+$",
                            "",
                            str(((t.get("meta") or {}).get("externalIds") or {}).get(item_source_id) or ""),
                        )
                        != ext_id
                    )
                ),
                None,
            )
        if exact_match:
            existing_sources = list((exact_match.get("meta") or {}).get("sources") or [])
            is_cross_source = bool(existing_sources) and item_source_id not in existing_sources
            is_cross_source_richer = is_cross_source and _candidate_is_richer(exact_match, classified)
            if not is_cross_source_richer and not (is_email_producer and is_cross_source):
                if row_is_pending(exact_match) and not classified["provisional"]:
                    exact_month = (exact_match.get("date") or "")[:7]
                    if exact_month in locked_month_set:
                        skipped_locked_ids.add(exact_match["id"])
                        summary["skippedLockedMonth"] += 1
                        deferred_item = {
                            "inputIndex": idx,
                            "action": "updated_pending_to_settled",
                            "lockedMonth": exact_month,
                            "date": tx_date,
                            "description": classified["description"],
                            "amount": classified["amount"],
                            "type": classified["type"],
                            "existingId": exact_match["id"],
                        }
                        deferred_locked.append(deferred_item)
                        records.append({"inputIndex": idx, "status": "skipped_locked_month", **deferred_item})
                        continue
                    claimed_existing_ids.add(exact_match["id"])
                    user_edited = set(exact_match.get("meta", {}).get("userEdited") or [])
                    if "notes" not in user_edited:
                        exact_match["notes"] = (
                            strip_pending_from_notes(exact_match.get("notes") or "")
                            or strip_pending_from_notes(classified.get("notes") or "")
                        )
                    if (
                        "description" not in user_edited
                        and re.search(r"\bpending\b", exact_match.get("description") or "", re.IGNORECASE)
                        and not re.search(r"\bpending\b", classified["description"], re.IGNORECASE)
                    ):
                        exact_match["description"] = classified["description"]
                        exact_match["hash"] = compute_tx_hash(
                            exact_match["date"],
                            exact_match["description"],
                            exact_match["amount"],
                            exact_match["type"],
                        )
                    meta = dict(exact_match.get("meta") or {})
                    meta["provisional"] = False
                    meta["updatedAt"] = now_str
                    meta["aliasHashes"] = list(
                        dict.fromkeys([*(meta.get("aliasHashes") or []), short_h, raw_short_h])
                    )
                    if item_source_id not in (meta.get("sources") or []):
                        meta["sources"] = list(dict.fromkeys([*(meta.get("sources") or []), item_source_id]))
                    if ext_id:
                        ext_map = dict(meta.get("externalIds") or {})
                        ext_map[item_source_id] = ext_id
                        meta["externalIds"] = ext_map
                    exact_match["meta"] = meta
                    _upsert_update_op(exact_match, "updated_pending_to_settled")
                    summary["updatedPendingToSettled"] += 1
                    per_source_ingested[item_source_id] += 1
                    records.append({"inputIndex": idx, "status": "updated_pending_to_settled", "id": exact_match["id"]})
                    continue

                claimed_existing_ids.add(exact_match["id"])
                summary["skippedDuplicate"] += 1
                records.append({"inputIndex": idx, "status": "skipped_exact_duplicate", "id": exact_match["id"]})
                continue

        # 2b. Check if an identical hash was already claimed or created in this batch on a compatible account (2nd identical charge)
        claimed_or_batch_exact = None
        if len(candidates) == 1 and not is_enrich_only:
            claimed_or_batch_exact = next(
                (
                    t
                    for t in working_ledger
                    if (t["id"] in created_in_batch_ids or t["id"] in claimed_existing_ids)
                    and (
                        item_source_id in ((t.get("meta") or {}).get("sources") or [])
                        or not ((t.get("meta") or {}).get("sources") or [])
                    )
                    and accounts_are_compatible(
                        t.get("meta", {}).get("account"), classified["account"], rules
                    )
                    and (
                        t.get("hash") in candidate_hashes
                        or bool(candidate_short_hashes & set(t.get("meta", {}).get("aliasHashes") or []))
                    )
                ),
                None,
            )
            if claimed_or_batch_exact and not ext_id:
                classified["reviewReason"] = "duplicate"
                classified["reviewDetail"] = (
                    f"Same-day identical charge (${classified['amount']:.2f} at {classified['description']}); "
                    "verify not a duplicate."
                )
                if "needs-review" not in classified["labels"]:
                    classified["labels"].append("needs-review")

        # 3 & 4. Pending -> Settled Upgrade & Restaurant Tip Drift
        # M3: Never run bank settlement / tip-drift mutations for enrichOnly or email sources
        if (
            len(candidates) == 1
            and not is_enrich_only
            and not is_email_producer
            and not classified["provisional"]
            and not claimed_or_batch_exact
        ):
            max_pending_drift = 7 if classified.get("normalizeMonthEndToFirstOfNextMonth") else 3
            pending_candidates = [
                t
                for t in working_ledger
                if t["id"] not in created_in_batch_ids
                and t["id"] not in claimed_existing_ids
                and t["id"] not in skipped_locked_ids
                and row_is_pending(t)
                and days_between(t["date"], ref_date_str) <= sheet_window_days
                and days_between(t["date"], tx_date) <= max_pending_drift
                and t["type"] == classified["type"]
                and abs(t["amount"] - classified["amount"]) <= 0.01
                and accounts_are_compatible(
                    t.get("meta", {}).get("account"), classified["account"], rules
                )
                and (
                    merchants_match(t["description"], classified["description"])
                    or (
                        t["type"] == "transfer"
                        and classified["type"] == "transfer"
                        and t.get("subCategory") == "transfers-cc"
                        and classified.get("subCategory") == "transfers-cc"
                    )
                )
            ]
            pending_candidates.sort(key=lambda t: days_between(t["date"], tx_date))

            if len(pending_candidates) >= 1:
                target = pending_candidates[0]
                user_edited = set(target.get("meta", {}).get("userEdited") or [])
                target_existing_month = (target.get("date") or "")[:7]
                effective_next_month = target_existing_month if "date" in user_edited else tx_date[:7]
                if target_existing_month in locked_month_set or effective_next_month in locked_month_set:
                    skipped_locked_ids.add(target["id"])
                    summary["skippedLockedMonth"] += 1
                    deferred_item = {
                        "inputIndex": idx,
                        "action": "updated_pending_to_settled",
                        "lockedMonth": (
                            target_existing_month
                            if target_existing_month in locked_month_set
                            else effective_next_month
                        ),
                        "date": tx_date,
                        "description": classified["description"],
                        "amount": classified["amount"],
                        "type": classified["type"],
                        "existingId": target["id"],
                    }
                    deferred_locked.append(deferred_item)
                    records.append({"inputIndex": idx, "status": "skipped_locked_month", **deferred_item})
                    continue
                claimed_existing_ids.add(target["id"])
                old_short = (target.get("hash") or "")[:16]
                if "date" not in user_edited:
                    target["date"] = tx_date
                if (
                    "description" not in user_edited
                    and re.search(r"\bpending\b", target.get("description") or "", re.IGNORECASE)
                    and not re.search(r"\bpending\b", classified["description"], re.IGNORECASE)
                ):
                    target["description"] = classified["description"]
                if "notes" not in user_edited:
                    target["notes"] = (
                        strip_pending_from_notes(target.get("notes") or "")
                        or strip_pending_from_notes(classified.get("notes") or "")
                    )
                target["hash"] = compute_tx_hash(
                    target["date"], target["description"], target["amount"], target["type"]
                )
                new_short = target["hash"][:16]
                meta = dict(target.get("meta") or {})
                aliases = list(
                    dict.fromkeys(
                        [
                            *(meta.get("aliasHashes") or []),
                            *([old_short] if old_short else []),
                            short_h,
                            raw_short_h,
                            new_short,
                        ]
                    )
                )
                meta["aliasHashes"] = aliases
                meta["provisional"] = False
                meta["updatedAt"] = now_str
                if item_source_id not in (meta.get("sources") or []):
                    meta["sources"] = list(dict.fromkeys([*(meta.get("sources") or []), item_source_id]))
                if ext_id:
                    ext_map = dict(meta.get("externalIds") or {})
                    ext_map[item_source_id] = ext_id
                    meta["externalIds"] = ext_map
                target["meta"] = meta
                _upsert_update_op(target, "updated_pending_to_settled")
                summary["updatedPendingToSettled"] += 1
                per_source_ingested[item_source_id] += 1
                records.append({"inputIndex": idx, "status": "updated_pending_to_settled", "id": target["id"]})
                continue

            # 4. Check Restaurant Tip Drift (+0..3d, +1%..35% tip on Pending expense rows)
            if classified["type"] == "expense":
                tip_candidates = []
                for t in working_ledger:
                    if (
                        t["id"] in created_in_batch_ids
                        or t["id"] in claimed_existing_ids
                        or t["id"] in skipped_locked_ids
                    ):
                        continue
                    if not row_is_pending(t) or t["type"] != "expense":
                        continue
                    delta_d = signed_days_between(t["date"], tx_date)
                    if delta_d < 0 or delta_d > 3:
                        continue
                    if not accounts_are_compatible(
                        t.get("meta", {}).get("account"), classified["account"], rules
                    ):
                        continue
                    if not merchants_match(t["description"], classified["description"]):
                        continue
                    tip_delta = classified["amount"] - t["amount"]
                    min_tip = max(1.0, t["amount"] * 0.01)
                    max_tip = max(5.0, t["amount"] * 0.35)
                    if min_tip - 0.005 <= tip_delta <= max_tip + 0.005:
                        tip_candidates.append(t)

                tip_candidates.sort(key=lambda t: days_between(t["date"], tx_date))
                if len(tip_candidates) >= 1:
                    target = tip_candidates[0]
                    user_edited = set(target.get("meta", {}).get("userEdited") or [])
                    target_existing_month = (target.get("date") or "")[:7]
                    effective_next_month = target_existing_month if "date" in user_edited else tx_date[:7]
                    if target_existing_month in locked_month_set or effective_next_month in locked_month_set:
                        skipped_locked_ids.add(target["id"])
                        summary["skippedLockedMonth"] += 1
                        deferred_item = {
                            "inputIndex": idx,
                            "action": "merged_tip_adjusted",
                            "lockedMonth": (
                                target_existing_month
                                if target_existing_month in locked_month_set
                                else effective_next_month
                            ),
                            "date": tx_date,
                            "description": classified["description"],
                            "amount": classified["amount"],
                            "type": classified["type"],
                            "existingId": target["id"],
                        }
                        deferred_locked.append(deferred_item)
                        records.append({"inputIndex": idx, "status": "skipped_locked_month", **deferred_item})
                        continue
                    claimed_existing_ids.add(target["id"])
                    old_short = (target.get("hash") or "")[:16]
                    if "date" not in user_edited:
                        target["date"] = tx_date
                    if "amount" not in user_edited:
                        target["amount"] = classified["amount"]
                    if "notes" not in user_edited:
                        target["notes"] = (
                            strip_pending_from_notes(target.get("notes") or "")
                            or strip_pending_from_notes(classified.get("notes") or "")
                        )
                    target["hash"] = compute_tx_hash(
                        target["date"], target["description"], target["amount"], target["type"]
                    )
                    new_short = target["hash"][:16]
                    meta = dict(target.get("meta") or {})
                    aliases = list(
                        dict.fromkeys(
                            [
                                *(meta.get("aliasHashes") or []),
                                *([old_short] if old_short else []),
                                short_h,
                                new_short,
                            ]
                        )
                    )
                    meta["aliasHashes"] = aliases
                    meta["provisional"] = False
                    meta["updatedAt"] = now_str
                    if item_source_id not in (meta.get("sources") or []):
                        meta["sources"] = list(dict.fromkeys([*(meta.get("sources") or []), item_source_id]))
                    target["meta"] = meta
                    _upsert_update_op(target, "merged_tip_adjusted")
                    summary["mergedTipAdjusted"] += 1
                    per_source_ingested[item_source_id] += 1
                    records.append({"inputIndex": idx, "status": "merged_tip_adjusted", "id": target["id"]})
                    continue

        # 4a. Cross-Source Enrichment & Split-Group Claiming (`merged_enriched`, ±cross_source_window_days, ±$0.01)
        # 4a-i. Split-group sum match keyed per-shipment by base `externalIds["amazon-email"]` (M4), fallback to `orderId`
        if len(candidates) == 1 and not claimed_or_batch_exact:
            order_groups: Dict[str, List[Dict[str, Any]]] = {}
            for t in working_ledger:
                if t["id"] in skipped_locked_ids:
                    continue
                t_meta = t.get("meta") or {}
                t_ext_ids = t_meta.get("externalIds") or {}
                amzn_ext = t_ext_ids.get("amazon-email")
                oid = t_meta.get("orderId")
                if not amzn_ext and not oid:
                    continue
                if item_source_id in (t_meta.get("sources") or []):
                    continue
                if t_ext_ids.get(item_source_id):
                    continue
                if not accounts_are_compatible(t_meta.get("account"), classified["account"], rules):
                    continue
                group_key = (
                    f"ext:{re.sub(r'#split-\d+$', '', str(amzn_ext))}"
                    if amzn_ext
                    else f"oid:{oid}"
                )
                order_groups.setdefault(group_key, []).append(t)

            matched_group: Optional[List[Dict[str, Any]]] = None
            for grp_txs in order_groups.values():
                if len(grp_txs) < 2:
                    continue
                grp_sum = round(sum(float(gt["amount"]) for gt in grp_txs), 2)
                first_tx = grp_txs[0]
                if (
                    all(gt["type"] == classified["type"] for gt in grp_txs)
                    and abs(grp_sum - total_input_amount) <= 0.01
                    and all(days_between(gt["date"], tx_date) <= cross_source_window_days for gt in grp_txs)
                    and merchants_match(first_tx["description"], classified["description"])
                ):
                    matched_group = grp_txs
                    break

            if matched_group:
                locked_hit = next(
                    ((gt.get("date") or "")[:7] for gt in matched_group if (gt.get("date") or "")[:7] in locked_month_set),
                    None,
                )
                if locked_hit:
                    for gt in matched_group:
                        skipped_locked_ids.add(gt["id"])
                    summary["skippedLockedMonth"] += 1
                    deferred_item = {
                        "inputIndex": idx,
                        "action": "merged_enriched",
                        "lockedMonth": locked_hit,
                        "date": tx_date,
                        "description": classified["description"],
                        "amount": total_input_amount,
                        "type": classified["type"],
                        "existingId": matched_group[0]["id"],
                    }
                    deferred_locked.append(deferred_item)
                    records.append({"inputIndex": idx, "status": "skipped_locked_month", **deferred_item})
                    continue

                for g_idx, part in enumerate(matched_group):
                    meta = dict(part.get("meta") or {})
                    meta["sources"] = list(dict.fromkeys([*(meta.get("sources") or []), item_source_id]))
                    if ext_id:
                        ext_map = dict(meta.get("externalIds") or {})
                        ext_map[item_source_id] = f"{ext_id}#split-{g_idx + 1}"
                        meta["externalIds"] = ext_map
                    meta["aliasHashes"] = list(dict.fromkeys([*(meta.get("aliasHashes") or []), short_h]))
                    if not meta.get("account") and classified.get("account"):
                        meta["account"] = classified["account"]
                    if not classified.get("provisional") and meta.get("provisional") and not is_email_producer:
                        meta["provisional"] = False
                    meta["updatedAt"] = now_str
                    part["meta"] = meta
                    _upsert_update_op(part, "merged_enriched")

                summary["mergedEnriched"] += 1
                per_source_ingested[item_source_id] += 1
                records.append(
                    {
                        "inputIndex": idx,
                        "status": "merged_enriched",
                        "id": matched_group[0]["id"],
                        "matchedIds": [gt["id"] for gt in matched_group],
                    }
                )
                continue

        # 4a-ii. Single unclaimed cross-source match (e.g. Amazon email enriching opaque Synchrony/Wallet row, or vice versa)
        cross_matches = [
            t
            for t in working_ledger
            if t["id"] not in skipped_locked_ids
            and item_source_id not in ((t.get("meta") or {}).get("sources") or [])
            and not ((t.get("meta") or {}).get("externalIds") or {}).get(item_source_id)
            and t["type"] == classified["type"]
            and abs(float(t["amount"]) - total_input_amount) <= 0.01
            and days_between(t["date"], tx_date) <= cross_source_window_days
            and accounts_are_compatible(
                (t.get("meta") or {}).get("account"), classified["account"], rules
            )
            and merchants_match(t["description"], classified["description"])
        ]
        # I6: prefer un-enriched opaque rows first, then closest date match
        cross_matches.sort(
            key=lambda t: (
                0 if is_opaque_marketplace(t.get("description") or "") else 1,
                days_between(t["date"], tx_date),
            )
        )
        if len(cross_matches) >= 1:
            target = cross_matches[0]
            target_month = (target.get("date") or "")[:7]
            if target_month in locked_month_set:
                skipped_locked_ids.add(target["id"])
                summary["skippedLockedMonth"] += 1
                deferred_item = {
                    "inputIndex": idx,
                    "action": "merged_enriched",
                    "lockedMonth": target_month,
                    "date": tx_date,
                    "description": classified["description"],
                    "amount": total_input_amount,
                    "type": classified["type"],
                    "existingId": target["id"],
                }
                deferred_locked.append(deferred_item)
                records.append({"inputIndex": idx, "status": "skipped_locked_month", **deferred_item})
                continue

            user_edited = set((target.get("meta") or {}).get("userEdited") or [])
            old_short = (target.get("hash") or "")[:16]

            if len(candidates) == 1:
                richer = _candidate_is_richer(target, classified)
                meta = dict(target.get("meta") or {})
                if richer:
                    if "description" not in user_edited:
                        target["description"] = classified["description"]
                    if "category" not in user_edited:
                        target["category"] = classified["category"]
                    if "subCategory" not in user_edited:
                        target["subCategory"] = classified.get("subCategory")
                    if "spendingBucket" not in user_edited:
                        target["spendingBucket"] = classified.get("spendingBucket")
                    if "notes" not in user_edited and classified.get("notes"):
                        existing_notes = (target.get("notes") or "").strip()
                        if classified["notes"].lower() not in existing_notes.lower():
                            target["notes"] = (
                                f"{existing_notes} • {classified['notes']}"
                                if existing_notes
                                else classified["notes"]
                            )
                    meta["confidence"] = classified["confidence"]
                    meta["categorizedBy"] = classified["categorizedBy"]
                    if classified.get("reviewReason") != "category":
                        target["meta"] = meta
                        _clear_category_review(target, now_str)
                        meta = dict(target.get("meta") or {})
                    if classified.get("reviewReason") == "amount-mismatch":
                        meta["review"] = {
                            "reason": "amount-mismatch",
                            "reasons": ["amount-mismatch"],
                            "detail": classified.get("reviewDetail"),
                            "flaggedAt": now_str,
                        }
                        if "needs-review" not in target["labels"]:
                            target["labels"].append("needs-review")
                if not classified.get("provisional") and meta.get("provisional") and not is_email_producer:
                    meta["provisional"] = False
                if classified.get("orderId") and not meta.get("orderId"):
                    meta["orderId"] = classified["orderId"]
                if not meta.get("account") and classified.get("account"):
                    meta["account"] = classified["account"]
                meta["sources"] = list(dict.fromkeys([*(meta.get("sources") or []), item_source_id]))
                if ext_id:
                    ext_map = dict(meta.get("externalIds") or {})
                    ext_map[item_source_id] = ext_id
                    meta["externalIds"] = ext_map
                target["hash"] = compute_tx_hash(
                    target["date"], target["description"], target["amount"], target["type"]
                )
                meta["aliasHashes"] = list(
                    dict.fromkeys(
                        [
                            *(meta.get("aliasHashes") or []),
                            *([old_short] if old_short else []),
                            short_h,
                            target["hash"][:16],
                        ]
                    )
                )
                meta["updatedAt"] = now_str
                target["meta"] = meta
                _upsert_update_op(target, "merged_enriched")
                summary["mergedEnriched"] += 1
                per_source_ingested[item_source_id] += 1
                records.append({"inputIndex": idx, "status": "merged_enriched", "id": target["id"]})
                continue

            # Multi-category split expansion (len(candidates) >= 2) onto an existing single opaque row
            has_user_split_conflict = bool(user_edited & {"category", "subCategory", "spendingBucket", "amount"})
            if has_user_split_conflict:
                meta = dict(target.get("meta") or {})
                if "description" not in user_edited:
                    all_titles = [
                        str(it.get("title") or "").strip()
                        for it in (raw.get("items") or [])
                        if isinstance(it, dict) and str(it.get("title") or "").strip()
                    ]
                    target["description"] = format_consolidated_item_description(
                        resolve_merchant_prefix(raw), all_titles
                    )
                if classified.get("orderId") and not meta.get("orderId"):
                    meta["orderId"] = classified["orderId"]
                meta["sources"] = list(dict.fromkeys([*(meta.get("sources") or []), item_source_id]))
                if ext_id:
                    ext_map = dict(meta.get("externalIds") or {})
                    ext_map[item_source_id] = ext_id
                    meta["externalIds"] = ext_map
                target["hash"] = compute_tx_hash(
                    target["date"], target["description"], target["amount"], target["type"]
                )
                meta["aliasHashes"] = list(
                    dict.fromkeys([*(meta.get("aliasHashes") or []), *([old_short] if old_short else []), target["hash"][:16]])
                )
                meta["updatedAt"] = now_str
                target["meta"] = meta
                _upsert_update_op(target, "merged_enriched")
                summary["mergedEnriched"] += 1
                per_source_ingested[item_source_id] += 1
                records.append({"inputIndex": idx, "status": "merged_enriched", "id": target["id"]})
                continue

            # Reuse `target["id"]` & `rowNumber` for child 0 and append children 1..K-1
            base_existing_sources = list((target.get("meta") or {}).get("sources") or [])
            base_existing_ext_ids = dict((target.get("meta") or {}).get("externalIds") or {})
            base_existing_account = (target.get("meta") or {}).get("account") or classified.get("account")
            split_result_ids: List[str] = []

            for c_idx, cand in enumerate(candidates):
                suffixed_existing_ext: Dict[str, str] = {}
                for src_k, ext_v in base_existing_ext_ids.items():
                    if ext_v:
                        base_v = re.sub(r"#split-\d+$", "", str(ext_v))
                        suffixed_existing_ext[src_k] = f"{base_v}#split-{c_idx + 1}"

                if c_idx == 0:
                    target["amount"] = cand["amount"]
                    if "description" not in user_edited:
                        target["description"] = cand["description"]
                    target["category"] = cand["category"]
                    target["subCategory"] = cand.get("subCategory")
                    target["spendingBucket"] = cand.get("spendingBucket")
                    if "notes" not in user_edited and cand.get("notes"):
                        existing_notes = (target.get("notes") or "").strip()
                        if cand["notes"].lower() not in existing_notes.lower():
                            target["notes"] = (
                                f"{existing_notes} • {cand['notes']}"
                                if existing_notes
                                else cand["notes"]
                            )
                    target["labels"] = list(dict.fromkeys([*(target.get("labels") or []), *(cand.get("labels") or [])]))
                    meta = dict(target.get("meta") or {})
                    meta["sources"] = list(dict.fromkeys([*base_existing_sources, item_source_id]))
                    if cand.get("externalId"):
                        suffixed_existing_ext[item_source_id] = str(cand["externalId"])
                    if suffixed_existing_ext:
                        meta["externalIds"] = suffixed_existing_ext
                    if cand.get("orderId"):
                        meta["orderId"] = cand["orderId"]
                    if base_existing_account:
                        meta["account"] = base_existing_account
                    meta["confidence"] = cand["confidence"]
                    meta["categorizedBy"] = cand["categorizedBy"]
                    target["hash"] = compute_tx_hash(
                        target["date"], target["description"], target["amount"], target["type"]
                    )
                    meta["aliasHashes"] = list(
                        dict.fromkeys(
                            [*(meta.get("aliasHashes") or []), *([old_short] if old_short else []), target["hash"][:16]]
                        )
                    )
                    meta["updatedAt"] = now_str
                    target["meta"] = meta
                    if cand.get("reviewReason") != "category":
                        _clear_category_review(target, now_str)
                    if cand.get("reviewReason") == "amount-mismatch":
                        target["meta"]["review"] = {
                            "reason": "amount-mismatch",
                            "reasons": ["amount-mismatch"],
                            "detail": cand.get("reviewDetail"),
                            "flaggedAt": now_str,
                        }
                        if "needs-review" not in target["labels"]:
                            target["labels"].append("needs-review")
                    _upsert_update_op(target, "merged_enriched")
                    split_result_ids.append(target["id"])
                else:
                    child_cand = dict(cand)
                    if base_existing_account and not child_cand.get("account"):
                        child_cand["account"] = base_existing_account
                    child_tx = _insert_candidate_tx(
                        child_cand,
                        target["date"],
                        raw_date,
                        item_source_id,
                        extra_sources=base_existing_sources,
                        extra_external_ids=suffixed_existing_ext,
                    )
                    if "needs-review" in child_tx["labels"]:
                        flagged_txs.append(child_tx)
                    split_result_ids.append(child_tx["id"])

            summary["mergedEnriched"] += 1
            per_source_ingested[item_source_id] += 1
            records.append(
                {
                    "inputIndex": idx,
                    "status": "merged_enriched",
                    "id": split_result_ids[0],
                    "matchedIds": split_result_ids,
                }
            )
            continue

        # 4a-iii. `enrichOnly` Guard (e.g., Amazon order paid on Bilt/BofA card that syncs via Google Wallet)
        if raw.get("enrichOnly"):
            summary["skippedEnrichOnly"] += 1
            records.append(
                {
                    "inputIndex": idx,
                    "status": "skipped_enrich_only_unmatched",
                    "date": tx_date,
                    "amount": total_input_amount,
                    "account": classified.get("account"),
                }
            )
            continue

        # 4b. Check Ambiguous Duplicate Collision (±2d same merchant + amount + type + compatible account)
        if len(candidates) == 1 and not classified.get("reviewReason"):
            collision = next(
                (
                    t
                    for t in working_ledger
                    if t["type"] == classified["type"]
                    and abs(t["amount"] - classified["amount"]) <= 0.01
                    and days_between(t["date"], tx_date) <= 2
                    and accounts_are_compatible(
                        t.get("meta", {}).get("account"), classified["account"], rules
                    )
                    and merchants_match(t["description"], classified["description"])
                ),
                None,
            )
            if collision:
                classified["reviewReason"] = "duplicate"
                classified["reviewDetail"] = (
                    f'Same merchant and amount (${classified["amount"]:.2f}) within '
                    f'{days_between(collision["date"], tx_date)}d of "{collision["description"]}"; '
                    "verify not a duplicate."
                )
                if "needs-review" not in classified["labels"]:
                    classified["labels"].append("needs-review")

        # 4c. Enforce Monthly Locks before inserting a new row
        if tx_date[:7] in locked_month_set:
            summary["skippedLockedMonth"] += 1
            deferred_item = {
                "inputIndex": idx,
                "action": "insert",
                "lockedMonth": tx_date[:7],
                "date": tx_date,
                "description": classified["description"],
                "amount": total_input_amount,
                "type": classified["type"],
            }
            deferred_locked.append(deferred_item)
            records.append({"inputIndex": idx, "status": "skipped_locked_month", **deferred_item})
            continue

        # 5. Insert 1..K New Transaction(s)
        inserted_group: List[Dict[str, Any]] = []
        any_flagged = False
        first_review_reason = None
        for c_idx, cand in enumerate(candidates):
            explicit_row_id = str(raw.get("id")) if (c_idx == 0 and raw.get("id")) else None
            new_tx = _insert_candidate_tx(
                cand,
                tx_date,
                raw_date,
                item_source_id,
                explicit_id=explicit_row_id,
            )
            inserted_group.append(new_tx)
            if "needs-review" in new_tx["labels"]:
                any_flagged = True
                if first_review_reason is None:
                    first_review_reason = cand.get("reviewReason")
                flagged_txs.append(new_tx)

        per_source_ingested[item_source_id] += 1
        if any_flagged:
            summary["insertedFlagged"] += 1
            records.append(
                {
                    "inputIndex": idx,
                    "status": "inserted_flagged",
                    "id": inserted_group[0]["id"],
                    "ids": [t["id"] for t in inserted_group],
                    "reviewReason": first_review_reason,
                    "tx": inserted_group[0],
                }
            )
        else:
            summary["inserted"] += 1
            records.append(
                {
                    "inputIndex": idx,
                    "status": "inserted",
                    "id": inserted_group[0]["id"],
                    "ids": [t["id"] for t in inserted_group],
                    "tx": inserted_group[0],
                }
            )

    # I8: Reconcile inserted / insertedFlagged counts directly from final appended row set
    summary["inserted"] = sum(
        1 for t in inserted_txs if "needs-review" not in (t.get("labels") or [])
    )
    summary["insertedFlagged"] = sum(
        1 for t in inserted_txs if "needs-review" in (t.get("labels") or [])
    )

    # Update IngestState (preserve deterministic tombstone order up to 2000 items)
    prev_sources = dict(ingest_state.get("sources") or {})
    if not per_source_ingested:
        per_source_ingested[default_source_id] = 0
    for src_key, src_count in per_source_ingested.items():
        prev_src = dict(prev_sources.get(src_key) or {})
        next_src_state: Dict[str, Any] = {
            "sourceId": src_key,
            "lastSyncAt": now_str,
            "totalIngested": int(prev_src.get("totalIngested") or 0) + src_count,
        }
        if prev_src.get("syncStartDate"):
            next_src_state["syncStartDate"] = prev_src["syncStartDate"]
        prev_sources[src_key] = next_src_state

    touched_sources = sorted(per_source_ingested.keys())
    run_source_label = touched_sources[0] if len(touched_sources) == 1 else "+".join(touched_sources)
    recent_runs = list(ingest_state.get("recentRuns") or [])[-(MAX_RECENT_RUNS - 1):]
    recent_runs.append(
        {
            "runId": f"run-{int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)}",
            "sourceId": run_source_label,
            "timestamp": now_str,
            "inserted": summary["inserted"],
            "flagged": summary["insertedFlagged"],
            "merged": summary["mergedTipAdjusted"] + summary["mergedEnriched"],
            "updated": summary["updatedPendingToSettled"],
            "removed": 0,
            "skipped": summary["skippedDuplicate"]
            + summary["skippedTombstoned"]
            + summary["skippedBeforeLookback"]
            + summary["skippedLockedMonth"]
            + summary["skippedEnrichOnly"],
        }
    )

    ordered_tombstones = tombstone_list[-MAX_TOTAL_TOMBSTONES:]
    next_ingest_state = {
        "version": 1,
        "tombstones": ordered_tombstones,
        "sources": prev_sources,
        "recentRuns": recent_runs,
    }

    return {
        "summary": summary,
        "appendRows": append_rows,
        "insertedTransactions": inserted_txs,
        "updateOps": update_ops,
        "flaggedTransactions": flagged_txs,
        "deferredLocked": deferred_locked,
        "nextIngestState": next_ingest_state,
        "records": records,
    }


def format_digest_markdown(plan: Dict[str, Any]) -> str:
    s = plan["summary"]
    lines = [
        "### 🌅 Nebula Expense — Morning Sync Digest",
        "",
        "| Metric | Count |",
        "| :--- | ---: |",
        f"| Total Incoming Examined | {s['totalInput']} |",
        f"| Inserted (Clean) | {s['inserted']} |",
        f"| Inserted (`needs-review`) | {s['insertedFlagged']} |",
        f"| Upgraded Pending -> Settled | {s['updatedPendingToSettled']} |",
        f"| Restaurant Tip Adjusted | {s['mergedTipAdjusted']} |",
        f"| Cross-Source Enriched / Split | {s.get('mergedEnriched', 0)} |",
        f"| Skipped (Duplicate / Tombstoned) | {s['skippedDuplicate'] + s['skippedTombstoned']} |",
    ]
    if s.get("skippedEnrichOnly", 0) > 0:
        lines.append(f"| Skipped (Enrich-Only Unmatched) | {s['skippedEnrichOnly']} |")
    if s.get("skippedLockedMonth", 0) > 0:
        lines.append(f"| Skipped (Locked Month) | {s['skippedLockedMonth']} |")

    if plan["insertedTransactions"]:
        lines.extend(
            [
                "",
                "#### ➕ Newly Ingested Transactions",
                "| Date | Description | Amount | Type | Category | Account | Flags / Tags |",
                "| :--- | :--- | ---: | :--- | :--- | :--- | :--- |",
            ]
        )
        for tx in plan["insertedTransactions"]:
            cat_str = f"{tx['category']}/{tx['subCategory']}" if tx.get("subCategory") else tx["category"]
            acc_str = (tx.get("meta") or {}).get("account") or "—"
            lbl_str = ", ".join(tx.get("labels") or []) or "—"
            lines.append(
                f"| {tx['date']} | {tx['description']} | ${tx['amount']:.2f} | {tx['type']} | `{cat_str}` | {acc_str} | {lbl_str} |"
            )

    if plan["updateOps"]:
        lines.extend(
            [
                "",
                "#### 🔄 Updated In-Place (Settled / Tip Drift / Cross-Source Enriched)",
                "| Row | Date | Description | Amount | Status |",
                "| ---: | :--- | :--- | ---: | :--- |",
            ]
        )
        for op in plan["updateOps"]:
            tx = op["tx"]
            lines.append(
                f"| {op.get('rowNumber') or '-'} | {tx['date']} | {tx['description']} | ${tx['amount']:.2f} | `{op['status']}` |"
            )

    if plan["flaggedTransactions"]:
        lines.extend(
            [
                "",
                "#### ⚠️ Needs Review Queue",
                "| Date | Description | Amount | Best-Guess Category | Reason |",
                "| :--- | :--- | ---: | :--- | :--- |",
            ]
        )
        for tx in plan["flaggedTransactions"]:
            rev = (tx.get("meta") or {}).get("review") or {}
            cat_str = f"{tx['category']}/{tx['subCategory']}" if tx.get("subCategory") else tx["category"]
            lines.append(
                f"| {tx['date']} | {tx['description']} | ${tx['amount']:.2f} | `{cat_str}` | {rev.get('detail') or rev.get('reason') or 'category'} |"
            )

    if plan.get("deferredLocked"):
        lines.extend(
            [
                "",
                "#### 🔒 Skipped (Locked Month — Unlock to Import)",
                "| Locked Month | Date | Description | Amount | Action |",
                "| :--- | :--- | :--- | ---: | :--- |",
            ]
        )
        for item in plan["deferredLocked"]:
            lines.append(
                f"| {item['lockedMonth']} | {item['date']} | {item['description']} | ${item['amount']:.2f} | `{item['action']}` |"
            )
    return "\n".join(lines)


def build_gsheets_batch_requests(
    plan: Dict[str, Any],
    notes_meta: Optional[Dict[str, Any]] = None,
) -> List[Dict[str, Any]]:
    meta_info = notes_meta or {}
    notes_state_row: Optional[int] = meta_info.get("stateRow")
    duplicate_state_rows: List[int] = meta_info.get("duplicateStateRows") or []
    overflow_row_map: Dict[int, int] = meta_info.get("overflowRowMap") or {}

    batch: List[Dict[str, Any]] = []
    for op in plan["updateOps"]:
        row_num = op.get("rowNumber")
        if row_num:
            batch.append(
                {
                    "op": "write",
                    "range": f"Transactions!A{row_num}:L{row_num}",
                    "data": [op["row"]],
                    "value_input": "RAW",
                }
            )
    if plan["appendRows"]:
        batch.append(
            {
                "op": "append",
                "range": "Transactions!A1",
                "data": plan["appendRows"],
                "value_input": "RAW",
            }
        )

    now_str = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    full_state = dict(plan["nextIngestState"])
    all_tombstones = list(full_state.get("tombstones") or [])[-MAX_TOTAL_TOMBSTONES:]
    inline_tombstones = all_tombstones[:MAX_INLINE_TOMBSTONES]
    overflow_tombstones = all_tombstones[MAX_INLINE_TOMBSTONES:]

    overflow_chunks: List[List[str]] = [
        overflow_tombstones[i : i + TOMBSTONE_CHUNK_SIZE]
        for i in range(0, len(overflow_tombstones), TOMBSTONE_CHUNK_SIZE)
    ][:MAX_TOMBSTONE_CHUNKS]

    inline_state = dict(
        full_state,
        tombstones=inline_tombstones,
        tombstoneChunks=len(overflow_chunks),
    )
    note_cell = json.dumps(
        {
            "text": json.dumps(inline_state, separators=(",", ":")),
            "updatedAt": now_str,
        },
        separators=(",", ":"),
    )
    if notes_state_row:
        batch.append(
            {
                "op": "write",
                "range": f"Notes!A{notes_state_row}:B{notes_state_row}",
                "data": [["__meta_ingest_state__", note_cell]],
                "value_input": "RAW",
            }
        )
    else:
        batch.append(
            {
                "op": "append",
                "range": "Notes!A1",
                "data": [["__meta_ingest_state__", note_cell]],
                "value_input": "RAW",
            }
        )

    # Clear any duplicate `__meta_ingest_state__` rows discovered in Notes
    for dup_row in duplicate_state_rows:
        batch.append(
            {
                "op": "clear",
                "range": f"Notes!A{dup_row}:B{dup_row}",
            }
        )

    # Write active overflow tombstone chunks and clear any unused or legacy chunks (e.g. chunk 5)
    all_chunk_indices = sorted(
        set(range(1, MAX_TOMBSTONE_CHUNKS + 1)) | set(overflow_row_map.keys())
    )
    for chunk_idx in all_chunk_indices:
        chunk_items = (
            overflow_chunks[chunk_idx - 1]
            if 1 <= chunk_idx <= len(overflow_chunks)
            else []
        )
        key_name = f"__meta_ingest_tombstones_{chunk_idx}__"
        existing_row = overflow_row_map.get(chunk_idx)

        if chunk_items:
            chunk_cell = json.dumps(
                {
                    "text": json.dumps(chunk_items, separators=(",", ":")),
                    "updatedAt": now_str,
                },
                separators=(",", ":"),
            )
            if existing_row:
                batch.append(
                    {
                        "op": "write",
                        "range": f"Notes!A{existing_row}:B{existing_row}",
                        "data": [[key_name, chunk_cell]],
                        "value_input": "RAW",
                    }
                )
            else:
                batch.append(
                    {
                        "op": "append",
                        "range": "Notes!A1",
                        "data": [[key_name, chunk_cell]],
                        "value_input": "RAW",
                    }
                )
        elif existing_row:
            batch.append(
                {
                    "op": "clear",
                    "range": f"Notes!A{existing_row}:B{existing_row}",
                }
            )

    return batch


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Nebula Expense Tracker — Pure-Python Multi-Source Cloud Reconciler (Google Wallet + Gmail Amazon/Synchrony)"
    )
    parser.add_argument("--input", "-i", required=True, help="Path to incoming JSON array/object or '-' for stdin")
    parser.add_argument(
        "--source",
        "-s",
        help="Default sourceId for incoming items without per-row sourceId (e.g. 'gpay-plaid', 'amazon-synchrony', 'amazon-email')",
    )
    parser.add_argument("--transactions-tsv", help="Path to exported Transactions.tsv from Google Sheets")
    parser.add_argument(
        "--transactions-json",
        help="Path to unbounded Transactions!A:L JSON read from Google Sheets (`gsheets readonly read --json`)",
    )
    parser.add_argument("--notes-json", help="Path to unbounded Notes!A:B JSON read from Google Sheets")
    parser.add_argument("--locks-json", help="Path to Locks!A:C JSON read from Google Sheets (`gsheets readonly read --json`)")
    parser.add_argument(
        "--override-locks",
        action="store_true",
        help="Allow writing into locked months even when --locks-json marks them locked",
    )
    parser.add_argument(
        "--allow-notes-init",
        action="store_true",
        help="Allow `--batch-out` even when `--notes-json` is omitted (initializes a new Notes state row)",
    )
    parser.add_argument("--rules", help="Path to wallet_rules.json (optional; uses bundled rules by default)")
    parser.add_argument("--reference-date", help="Reference YYYY-MM-DD date for lookback window (default: today in --timezone)")
    parser.add_argument("--timezone", default=DEFAULT_TIMEZONE, help=f"IANA timezone for default date (default: {DEFAULT_TIMEZONE})")
    parser.add_argument("--lookback-days", type=int, default=7, help="Rolling lookback window in days (default: 7)")
    parser.add_argument(
        "--cross-source-window-days",
        type=int,
        default=4,
        help="Cross-source enrichment matching window in days (default: 4)",
    )
    parser.add_argument("--batch-out", help="Write `gsheets mutate batch -f` JSON payload to this file path")
    parser.add_argument("--format", choices=["json", "summary"], default="json", help="Output format")
    args = parser.parse_args()

    if args.batch_out and not args.notes_json and not args.allow_notes_init:
        sys.stderr.write(
            "Error: --notes-json is required when --batch-out is specified so existing __meta_ingest_state__ "
            "and lease locks in Notes!A:B are preserved (or pass --allow-notes-init for a brand-new sheet).\n"
        )
        return 2

    script_dir = os.path.dirname(os.path.abspath(__file__))
    default_rules_path = os.path.abspath(os.path.join(script_dir, "..", "references", "wallet_rules.json"))
    rules = dict(DEFAULT_RULES)
    rules_path = args.rules or (default_rules_path if os.path.exists(default_rules_path) else None)
    if rules_path and os.path.exists(rules_path):
        with open(rules_path, "r", encoding="utf-8") as rf:
            rules.update(json.load(rf))

    if args.input == "-":
        raw_payload = json.load(sys.stdin)
    else:
        with open(args.input, "r", encoding="utf-8") as inf:
            raw_payload = json.load(inf)

    payload_source = raw_payload.get("sourceId") if isinstance(raw_payload, dict) else None
    incoming_list = (
        raw_payload.get("transactions", raw_payload) if isinstance(raw_payload, dict) else raw_payload
    )

    ingest_state, notes_meta = load_ingest_state_from_notes(args.notes_json)
    if args.batch_out and notes_meta.get("activeLock"):
        lock_info = notes_meta["activeLock"]
        holder = lock_info.get("holderId") or lock_info.get("holder") or "another process"
        sys.stderr.write(
            f"Error: Active ingestion lease lock held by {holder} "
            f"until {lock_info.get('expiresAt')}. Aborting batch output.\n"
        )
        return 3

    ws_cfg = notes_meta.get("workspaceConfig")
    if isinstance(ws_cfg, dict):
        ignored_keys: List[str] = []
        for cfg_key, cfg_val in ws_cfg.items():
            if cfg_key == "accountMap" and isinstance(cfg_val, dict):
                merged_acc = dict(rules.get("accountMap") or {})
                for digits_k, entry_v in cfg_val.items():
                    if (
                        isinstance(digits_k, str)
                        and re.fullmatch(r"\d{4}", digits_k)
                        and isinstance(entry_v, dict)
                        and isinstance(entry_v.get("label"), str)
                        and 1 <= len(entry_v["label"].strip()) <= 64
                    ):
                        clean_entry: Dict[str, str] = {"label": entry_v["label"].strip()}
                        disp = entry_v.get("displayName")
                        if isinstance(disp, str) and 1 <= len(disp.strip()) <= 64:
                            clean_entry["displayName"] = disp.strip()
                        merged_acc[digits_k] = clean_entry
                rules["accountMap"] = merged_acc
            else:
                ignored_keys.append(str(cfg_key))
        if ignored_keys:
            sys.stderr.write(
                f"Warning: Ignored non-allowlisted __meta_workspace_config__ keys: {', '.join(sorted(ignored_keys))}\n"
            )

    if args.transactions_json:
        existing_txs = load_transactions_json(args.transactions_json, rules)
    elif args.transactions_tsv:
        existing_txs = load_transactions_tsv(args.transactions_tsv, rules)
    else:
        existing_txs = []

    locked_months = set() if args.override_locks else load_locks_json(args.locks_json)

    plan = reconcile_wallet_batch(
        existing_txs=existing_txs,
        incoming_raw=incoming_list,
        ingest_state=ingest_state,
        rules=rules,
        reference_date=args.reference_date,
        lookback_days=args.lookback_days,
        locked_months=locked_months,
        timezone_name=args.timezone,
        source_id=args.source or payload_source,
        cross_source_window_days=args.cross_source_window_days,
    )

    batch_reqs = build_gsheets_batch_requests(plan, notes_meta)
    plan["gsheetsBatchRequests"] = batch_reqs
    plan["digestMarkdown"] = format_digest_markdown(plan)

    if args.batch_out:
        with open(args.batch_out, "w", encoding="utf-8") as bf:
            json.dump(batch_reqs, bf, indent=2, ensure_ascii=False)

    if args.format == "summary":
        print(plan["digestMarkdown"])
    else:
        print(json.dumps(plan, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
