"""
Homesavers Scanner -- Promotions sync (2026-12-07)

Reads the newest PromotionMaster_YYYY_MM_DD VRS.xlsx (written at 06:00 daily),
FIRST TAB ONLY, keeps the rows whose Offer Start Date <= today <= Offer End Date,
and posts them to /api/promotions/sync in chunks.

Drop-outs: every chunk is an upsert that stamps updated_at. Only after the
WHOLE file has landed does it call /api/promotions/flush-stale, which deletes
the rows this run did not touch. Any failure before that exits without
flushing, so the app keeps yesterday's promotions.

The file's own ExecutionInfo tab states how many rows it should hold; a file
with fewer rows (cut short while being written) is refused. That tab is only
read for this check -- the data comes from the first tab.

Usage:  "<python>" sync-promotions.py [--dry-run]
"""
import argparse, datetime as dt, importlib.util, os, pathlib, re, sys

import openpyxl

HERE = os.path.dirname(os.path.abspath(__file__))
FOLDER   = r"B:\Supply Chain & Buying - Shared\Data\VRSDAILYDATADUMP\Promotions\2026"
PATTERN  = "PromotionMaster_*.xlsx"
LOG_FILE = r"C:\Homesavers\logs\sync-promotions.log"
CHUNK    = 1000

# Reuse sync-prices.py's retrying http(), secret and base URL.
_spec = importlib.util.spec_from_file_location("sp", os.path.join(HERE, "sync-prices.py"))
sp = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(sp)
sp.LOG_FILE = LOG_FILE
log, http = sp.log, sp.http

COLS = {  # file header -> payload field
    "Promo ID": "promo_id", "Promo Name": "promo_name", "Product ID": "product_id",
    "Offer Quantity (Offer To)": "offer_qty", "Offer Price": "offer_price",
    "Offer Type 1": "offer_type", "Offer Start Date": "start_date", "Offer End Date": "end_date",
}


def latest_file():
    # Look in this year's folder and the next (the folder is per year).
    base = pathlib.Path(FOLDER).parent
    files = []
    for y in (dt.date.today().year, dt.date.today().year + 1):
        d = base / str(y)
        if d.is_dir():
            files += list(d.glob(PATTERN))
    if not files:
        raise RuntimeError(f"No {PATTERN} under {base}")
    return max(files, key=sp._file_key)


def as_date(v):
    if isinstance(v, dt.datetime):
        return v.date()
    if isinstance(v, dt.date):
        return v
    return None


def read_rows(path, today):
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        stated = None
        if "ExecutionInfo" in wb.sheetnames:
            for k, v in wb["ExecutionInfo"].iter_rows(values_only=True):
                if str(k).strip().lower() == "rows returned (all)":
                    stated = int(v)
        it = wb.worksheets[0].iter_rows(values_only=True)
        header = [str(h).strip() if h is not None else "" for h in next(it)]
        idx = {}
        for col, field in COLS.items():
            if col not in header:
                raise RuntimeError(f"Column '{col}' missing from the first tab")
            idx[field] = header.index(col)
        total, out = 0, []
        for r in it:
            if not any(c not in (None, "") for c in r):
                continue
            total += 1
            s, e = as_date(r[idx["start_date"]]), as_date(r[idx["end_date"]])
            if not s or not e or not (s <= today <= e):
                continue
            name = str(r[idx["promo_name"]] or "").replace("\ufffd", "€").replace("£", "€").strip()
            price = r[idx["offer_price"]]
            if str(r[idx["offer_type"]] or "").strip().lower() == "percentage":
                price = None
            out.append({
                "promo_id":    str(r[idx["promo_id"]] or "").strip(),
                "product_id":  str(r[idx["product_id"]] or "").strip(),
                "promo_name":  name,
                "offer_qty":   r[idx["offer_qty"]],
                "offer_price": price,
                "offer_type":  r[idx["offer_type"]],
                "start_date":  s.isoformat(),
                "end_date":    e.isoformat(),
            })
        return total, stated, out
    finally:
        wb.close()


def record_run(*, file_name, file_size, imported, skipped, status, message, started_at):
    """Post the run to /api/sync-runs (kind 'promotions') for Settings -> Data Sync."""
    try:
        secret = open(sp.SECRET_FILE, encoding="utf-8").read().strip()
        http("POST", f"{sp.BASE_URL}/api/sync-runs", timeout=30,
             headers={"X-Sync-Secret": secret, "Content-Type": "application/json"},
             json={"kind": "promotions", "file_name": file_name, "file_size_bytes": file_size,
                   "records_imported": imported, "records_skipped": skipped,
                   "status": status, "message": message, "started_at": started_at})
    except Exception as e:
        log(f"Could not record run to dashboard: {e}", "WARN")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    log("=== Promotions sync starting ===")
    started_at = dt.datetime.now(dt.timezone.utc).replace(tzinfo=None).isoformat() + "Z"
    today = dt.date.today()
    file_name, file_size = None, None

    def fail(msg):
        log(f"FAILED: {msg}", "ERROR")
        if not args.dry_run:
            record_run(file_name=file_name, file_size=file_size, imported=0, skipped=0,
                       status="error", message=msg, started_at=started_at)
        sys.exit(1)

    try:
        path = latest_file()
    except Exception as e:
        fail(str(e))
    file_name, file_size = path.name, path.stat().st_size
    log(f"File: {path.name}")
    if not re.search(today.strftime("%Y_%m_%d"), path.name):
        log(f"Newest file is not today's ({today:%Y_%m_%d}) -- using it anyway.", "WARN")

    try:
        total, stated, rows = read_rows(path, today)
    except Exception as e:
        fail(f"Could not read the file: {e}")
    log(f"First tab: {total} rows, file says {stated}; in date today: {len(rows)}")
    if stated is not None and total != stated:
        fail(f"file has {total} rows but says {stated} -- incomplete file, nothing changed.")
    rows = [r for r in rows if r["promo_id"] and r["product_id"]]
    if not rows:
        fail("no in-date promotions -- nothing changed.")
    if args.dry_run:
        log(f"DRY RUN -- would upload {len(rows)} rows. Sample: {rows[0]}")
        return

    secret = open(sp.SECRET_FILE, encoding="utf-8").read().strip()
    headers = {"X-Sync-Secret": secret, "Content-Type": "application/json"}
    try:
        # Server clock, taken BEFORE the upload: rows older than this after a
        # full upload are the drop-outs.
        cutoff = http("GET", f"{sp.BASE_URL}/api/sync/server-time", headers=headers, timeout=30).json().get("now")
        if not cutoff:
            fail("no server time -- nothing changed.")

        for i in range(0, len(rows), CHUNK):
            resp = http("POST", f"{sp.BASE_URL}/api/promotions/sync", headers=headers,
                        json=rows[i:i + CHUNK], timeout=(15, 120))
            if not resp.ok:
                fail(f"chunk {i // CHUNK + 1}: HTTP {resp.status_code} {resp.text[:300]} -- no flush.")
            log(f"Chunk {i // CHUNK + 1}: written={resp.json().get('written')}")

        d = http("POST", f"{sp.BASE_URL}/api/promotions/flush-stale", headers=headers,
                 json={"before": cutoff}, timeout=120)
        if not d.ok:
            fail(f"flush: HTTP {d.status_code} {d.text[:300]}")
    except SystemExit:
        raise
    except Exception as e:
        fail(f"{type(e).__name__}: {e}")
    flushed = d.json().get('deleted', 0)
    log(f"Flushed {flushed} promotion row(s) no longer in the file.")
    record_run(file_name=file_name, file_size=file_size, imported=len(rows), skipped=0,
               status="ok", message=f"{flushed} dropped out", started_at=started_at)
    log("=== Promotions sync finished OK ===")


if __name__ == "__main__":
    main()
