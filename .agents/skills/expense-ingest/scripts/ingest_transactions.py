#!/usr/bin/env python3
"""
Transaction Ingestion Script (`expense-ingest`)

Ingests transactions from Bilt (Plaid JSON/sync), Amazon Store Card
(order/shipment emails, Synchrony statements), CSVs, or natural language
into the Nebula Expense Tracker with automatic deduplication, cross-source
enrichment, multi-item splitting, and 3-stage categorization.

Usage:
  python3 .agents/skills/expense-ingest/scripts/ingest_transactions.py [options]

Options:
  --input, -i <file|->        JSON payload (IngestRequest, RawTransactionInput[], or Plaid {added,modified,removed})
  --project, -p <id>          Target project ID (default: "personal-finances")
  --source, -s <sourceId>     Source identifier, e.g. "bilt-plaid", "amazon-email" (default: "cli-agent")
  --mode, -m <mode>           "automated" (default) or "interactive"
  --spreadsheet-id <id>       Google Spreadsheet ID (or GOOGLE_SHEETS_SPREADSHEET_ID env)
  --access-token <token>      Google OAuth2 access token (or GOOGLE_ACCESS_TOKEN env)
  --service-account <file>    Google Service Account JSON path (or GOOGLE_APPLICATION_CREDENTIALS / GOOGLE_SERVICE_ACCOUNT_JSON env)
  --state-file <file>         Local JSON file persisting { transactions, categories, ingestState }
  --sync-start <YYYY-MM-DD>   Optional cutoff date watermark
  --dry-run                   Preview IngestPlan without mutating state
  --apply                     Required opt-in for live Google Sheets writes (--spreadsheet-id)
  --skip-llm                  Skip Gemini LLM calls (use Stage 1 History + Stage 2 Keywords)
  --format, -f <json|summary> Output format: "json" or "summary" (default: "json")
  --json                      Output as JSON (alias for --format json)
  --help, -h                  Show this help message

Safety:
  - Executes only the checked-in repo `scripts/ingest_runner.mjs` file (no inline `node -e`, no shell=True).
  - Passes an explicit environment variable allowlist to the Node runner.
  - Hardcodes Google OAuth token endpoint (`https://oauth2.googleapis.com/token`) inside `scripts/ingest_runner.mjs`.
  - Requires explicit `--apply` before performing live Google Sheets writes (`--spreadsheet-id`).
"""

import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys


# ─── Payload Normalization ────────────────────────────────────────────────────

def map_plaid_tx(tx):
    """Map a single Plaid transaction object into RawTransactionInput."""
    # Prefer `authorized_date` (actual purchase date) when available, falling back to posted `date`.
    # Same-source reconciliation uses `transaction_id` / `pending_transaction_id` so pending->posted date shifts update in place.
    pfc = tx.get("personal_finance_category") or {}
    raw_cat_list = tx.get("category")
    category_hint = (
        pfc.get("detailed")
        or pfc.get("primary")
        or (" ".join(raw_cat_list) if isinstance(raw_cat_list, list) else None)
    )

    mapped = {
        "externalId": tx.get("transaction_id") or tx.get("externalId"),
        "op": "upsert",
        "date": tx.get("authorized_date") or tx.get("date"),
        "description": (
            tx.get("name")
            or tx.get("original_description")
            or tx.get("merchant_name")
            or "Plaid Transaction"
        ),
        "amount": float(tx.get("amount") or 0),
        "metadataRichness": "medium",
    }
    if tx.get("pending_transaction_id"):
        mapped["supersedesExternalId"] = tx["pending_transaction_id"]
    if tx.get("merchant_name"):
        mapped["merchant"] = tx["merchant_name"]
    if tx.get("account"):
        mapped["account"] = tx["account"]
    if category_hint:
        mapped["categoryHint"] = category_hint
    return mapped


def normalize_payload(parsed, options):
    """
    Normalize flexible input formats into a canonical IngestRequest dict:
    1. Array of RawTransactionInput[]
    2. Plaid /transactions/sync response ({ added: [], modified: [], removed: [] })
    3. Full IngestRequest object ({ projectId, sourceId, triggerMode, transactions, options })
    """
    if isinstance(parsed, list):
        req_opts = {
            "dryRun": bool(options.dry_run),
            "skipLlm": bool(options.skip_llm),
        }
        if options.sync_start:
            req_opts["syncStartDate"] = options.sync_start
        return {
            "projectId": options.project,
            "sourceId": options.source,
            "triggerMode": options.mode,
            "transactions": parsed,
            "options": req_opts,
        }

    if isinstance(parsed, dict) and (
        isinstance(parsed.get("added"), list)
        or isinstance(parsed.get("modified"), list)
        or isinstance(parsed.get("removed"), list)
    ):
        added_mapped = [map_plaid_tx(tx) for tx in (parsed.get("added") or [])]
        modified_mapped = [map_plaid_tx(tx) for tx in (parsed.get("modified") or [])]
        superseded_pending_ids = {
            t["supersedesExternalId"]
            for t in (added_mapped + modified_mapped)
            if t.get("supersedesExternalId")
        }

        today_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        removed_mapped = []
        for r in parsed.get("removed") or []:
            rem_id = r.get("transaction_id") or r.get("externalId")
            if rem_id and rem_id in superseded_pending_ids:
                continue
            removed_mapped.append({
                "externalId": rem_id,
                "op": "remove",
                "date": r.get("date") or today_iso,
                "description": r.get("name") or "Removed Transaction",
                "amount": float(r.get("amount") or 0),
            })

        base_opts = dict(parsed.get("options") or {})
        base_opts["dryRun"] = bool(options.dry_run or base_opts.get("dryRun"))
        base_opts["skipLlm"] = bool(options.skip_llm or base_opts.get("skipLlm"))
        sync_start = options.sync_start or base_opts.get("syncStartDate")
        if sync_start:
            base_opts["syncStartDate"] = sync_start

        resolved_source = parsed.get("sourceId") or (
            "bilt-plaid" if options.source == "cli-agent" else options.source
        )
        return {
            "projectId": parsed.get("projectId") or options.project,
            "sourceId": resolved_source,
            "triggerMode": parsed.get("triggerMode") or options.mode,
            "transactions": added_mapped + modified_mapped + removed_mapped,
            "options": base_opts,
        }

    if isinstance(parsed, dict):
        base_opts = dict(parsed.get("options") or {})
        base_opts["dryRun"] = bool(options.dry_run or base_opts.get("dryRun"))
        base_opts["skipLlm"] = bool(options.skip_llm or base_opts.get("skipLlm"))
        sync_start = options.sync_start or base_opts.get("syncStartDate")
        if sync_start:
            base_opts["syncStartDate"] = sync_start

        return {
            "projectId": parsed.get("projectId") or options.project,
            "sourceId": parsed.get("sourceId") or options.source,
            "triggerMode": parsed.get("triggerMode") or options.mode,
            "transactions": parsed.get("transactions") or [],
            "options": base_opts,
        }

    raise ValueError("Unsupported JSON payload format for transaction ingestion.")


# ─── Ingestion Bridge (Single Source of Truth TypeScript Engine) ──────────────

ALLOWED_CHILD_ENV_KEYS = (
    "PATH",
    "HOME",
    "TMPDIR",
    "TEMP",
    "TMP",
    "TZ",
    "LANG",
    "LC_ALL",
    "GEMINI_API_KEY",
    "VITE_GEMINI_API_KEY",
)


def check_node(minimum_version=(22, 18)):
    """Fail early with a clear message if Node is missing or too old."""
    node = shutil.which("node")
    min_label = f"{minimum_version[0]}.{minimum_version[1]}"
    if not node:
        raise RuntimeError(
            f"Node.js >= {min_label} is required to run the TypeScript ingestion engine, "
            "but `node` was not found on PATH."
        )
    try:
        out = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=15)
        version_parts = out.stdout.strip().lstrip("v").split(".")
        major = int(version_parts[0])
        minor = int(version_parts[1]) if len(version_parts) > 1 else 0
    except (ValueError, subprocess.SubprocessError, OSError) as exc:
        raise RuntimeError(f"Could not determine the Node.js version: {exc}") from exc
    if (major, minor) < minimum_version:
        raise RuntimeError(
            f"Node.js >= {min_label} is required (found {out.stdout.strip()}); "
            "it needs native TypeScript stripping and module.registerHooks."
        )


def concise_node_error(stderr):
    """Reduce a Node failure to its meaningful 'Error: ...' line."""
    lines = [ln.strip() for ln in stderr.strip().splitlines() if ln.strip()]
    for ln in lines:
        if re.match(r"^(\w+)?Error\b.*:", ln) or ln.startswith("Error"):
            return ln
    return lines[-1] if lines else "Unknown ingestion error"


def build_child_env(include_sa_env=False):
    """Build a minimal allowlisted environment for the Node runner subprocess."""
    child_env = {k: os.environ[k] for k in ALLOWED_CHILD_ENV_KEYS if k in os.environ}
    if include_sa_env and "GOOGLE_SERVICE_ACCOUNT_JSON" in os.environ:
        child_env["GOOGLE_SERVICE_ACCOUNT_JSON"] = os.environ["GOOGLE_SERVICE_ACCOUNT_JSON"]
    return child_env


def run_ingestion_engine(repo_root, request, options):
    """Execute the checked-in TypeScript ingestion runner (`scripts/ingest_runner.mjs`)."""
    runner_path = Path(repo_root).resolve() / "scripts" / "ingest_runner.mjs"
    if not runner_path.is_file():
        raise RuntimeError(f"Checked-in Node runner script not found: {runner_path}")

    bridge_input = {
        "request": request,
        "config": {
            "stateFile": options.state_file,
            "spreadsheetId": options.spreadsheet_id,
            "accessToken": options.access_token,
            "serviceAccountFile": options.service_account,
        },
    }
    env = build_child_env(include_sa_env=bool(options.spreadsheet_id))

    proc = subprocess.run(
        ["node", str(runner_path)],
        input=json.dumps(bridge_input),
        text=True,
        capture_output=True,
        cwd=str(repo_root),
        env=env,
    )
    if proc.returncode != 0:
        raw = (proc.stderr or proc.stdout or "Unknown ingestion error").strip()
        if getattr(options, "verbose", False):
            raise RuntimeError(raw)
        raise RuntimeError(f"{concise_node_error(raw)} (re-run with --verbose for the full trace)")

    return json.loads(proc.stdout)


# ─── Output Formatting ───────────────────────────────────────────────────────

def format_summary(response):
    """Render a clean Markdown summary of the ingestion run."""
    s = response.get("summary") or {}
    dry_suffix = " | DRY RUN" if response.get("dryRun") else ""
    lines = [
        f'# Ingestion Summary ({response.get("sourceId")} | {response.get("triggerMode")}{dry_suffix})',
        f'- Total Input: {s.get("totalInput", 0)}',
        f'- Inserted (Clean): {s.get("inserted", 0)}',
        f'- Inserted (Needs Review): {s.get("insertedFlagged", 0)}',
        f'- Updated in Place: {s.get("updatedFromSource", 0)}',
        f'- Cross-Source Enriched: {s.get("mergedEnriched", 0)}',
        f'- Tip-Adjusted: {s.get("mergedTipAdjusted", 0)}',
        f'- Removed (Voided): {s.get("removed", 0)}',
        f'- Skipped (Exact Duplicate): {s.get("skippedDuplicate", 0)}',
        f'- Skipped (Tombstoned): {s.get("skippedTombstoned", 0)}',
        f'- Skipped (Before Cutoff): {s.get("skippedBeforeCutoff", 0)}',
    ]

    flagged = response.get("flaggedTransactions") or []
    if flagged:
        lines.append("")
        lines.append(f"## Flagged for Review ({len(flagged)})")
        for tx in flagged:
            sub = f'/{tx["subCategory"]}' if tx.get("subCategory") else ""
            rev = (tx.get("meta") or {}).get("review") or {}
            reason = rev.get("reason", "unknown")
            detail = rev.get("detail", "")
            amt = float(tx.get("amount") or 0)
            lines.append(
                f'- [{tx.get("date")}] {tx.get("description")} (${amt:.2f}) -> '
                f'{tx.get("category")}{sub} | Reason: {reason} ({detail})'
            )

    return "\n".join(lines)


# ─── Main ─────────────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(
        description="Ingest transactions into the Nebula Expense Tracker."
    )
    parser.add_argument(
        "--input", "-i", default="-", help="JSON input file or '-' for stdin (default: '-')"
    )
    parser.add_argument(
        "--project", "-p", default="personal-finances", help="Project ID (default: 'personal-finances')"
    )
    parser.add_argument(
        "--source", "-s", default="cli-agent", help="Source ID, e.g. 'bilt-plaid', 'amazon-email'"
    )
    parser.add_argument(
        "--mode",
        "-m",
        default="automated",
        choices=["automated", "interactive"],
        help="Ingestion trigger mode (default: 'automated')",
    )
    parser.add_argument(
        "--spreadsheet-id",
        default=os.environ.get("GOOGLE_SHEETS_SPREADSHEET_ID"),
        help="Google Spreadsheet ID (or GOOGLE_SHEETS_SPREADSHEET_ID env)",
    )
    parser.add_argument(
        "--access-token",
        default=os.environ.get("GOOGLE_ACCESS_TOKEN"),
        help="Google OAuth2 access token (or GOOGLE_ACCESS_TOKEN env)",
    )
    parser.add_argument(
        "--service-account",
        default=os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"),
        help="Google Service Account JSON path (or GOOGLE_APPLICATION_CREDENTIALS env)",
    )
    parser.add_argument(
        "--state-file",
        default=os.environ.get("EXPENSE_STATE_FILE"),
        help="Local JSON state file to load & persist ledger data",
    )
    parser.add_argument(
        "--sync-start",
        default=None,
        help="Ignore transactions strictly older than cutoff date (YYYY-MM-DD)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview ingestion plan without writing to storage",
    )
    parser.add_argument(
        "--apply",
        action="store_true",
        help="Explicit opt-in required to commit live writes to Google Sheets (--spreadsheet-id)",
    )
    parser.add_argument(
        "--skip-llm",
        action="store_true",
        help="Use History + Keyword rules only (no Gemini API call)",
    )
    parser.add_argument(
        "--format",
        "-f",
        default="json",
        choices=["json", "summary"],
        help="Output format: 'json' or 'summary' (default: 'json')",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="output_json",
        help="Output JSON (alias for --format json; conflicts with --format summary)",
    )
    parser.add_argument(
        "--verbose",
        "-v",
        action="store_true",
        help="Show full Node stack traces on engine failure",
    )

    options = parser.parse_args()
    repo_root = Path(__file__).resolve().parents[4]

    if options.output_json and options.format == "summary":
        parser.error("--json conflicts with --format summary")

    try:
        check_node()

        if options.input == "-":
            raw_input_text = sys.stdin.read()
        else:
            raw_input_text = Path(options.input).resolve().read_text(encoding="utf-8")

        if not raw_input_text.strip():
            raise ValueError("Empty input provided to ingest_transactions.py")

        try:
            parsed_input = json.loads(raw_input_text)
        except json.JSONDecodeError as exc:
            raise ValueError(
                f"Input is not valid JSON (line {exc.lineno}, column {exc.colno}): {exc.msg}"
            ) from exc
        request = normalize_payload(parsed_input, options)
        is_dry_run = bool((request.get("options") or {}).get("dryRun"))

        if not is_dry_run and not options.spreadsheet_id and not options.state_file:
            raise ValueError(
                "Non-dry-run CLI execution requires a persistent storage target: "
                "pass `--spreadsheet-id <id>` (with `--access-token` or `--service-account`) "
                "for Google Sheets, `--state-file <path>` for a local JSON ledger file, "
                "or `--dry-run` to preview only."
            )

        has_sa_env = bool(os.environ.get("GOOGLE_SERVICE_ACCOUNT_JSON"))
        if options.spreadsheet_id and not (options.access_token or options.service_account or has_sa_env):
            raise ValueError(
                "`--spreadsheet-id` was provided without credentials. Supply `--access-token` / "
                "`GOOGLE_ACCESS_TOKEN` or `--service-account` / `GOOGLE_APPLICATION_CREDENTIALS` / `GOOGLE_SERVICE_ACCOUNT_JSON`."
            )
        if options.service_account and not Path(options.service_account).is_file():
            if not options.access_token and not has_sa_env:
                raise ValueError(f"Service account file not found: {options.service_account}")
        if options.spreadsheet_id and not is_dry_run and not options.apply:
            raise ValueError(
                "Live Google Sheets writes via `--spreadsheet-id` require explicit `--apply` "
                "(or pass `--dry-run` to preview safely first)."
            )

        print("📥 Ingesting transactions...", file=sys.stderr)
        print(
            f'   Project: {request["projectId"]} | Source: {request["sourceId"]} | '
            f'Mode: {request["triggerMode"]} | Dry Run: {is_dry_run}',
            file=sys.stderr,
        )

        response = run_ingestion_engine(repo_root, request, options)

        if options.format == "summary" and not options.output_json:
            print(format_summary(response))
        else:
            print(json.dumps(response, indent=2))

        print("\n✅ Done.", file=sys.stderr)

    except Exception as exc:
        print(f"Error in ingest_transactions.py: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
