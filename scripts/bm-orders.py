#!/usr/bin/env python3
"""B&M order files between the B: drive and B&M's SFTP (same server and login
as sync-bm-daily.py / manifest-generator.py).

  send      B:\\Buying Team\\B&M SFTP FOLDER\\New Order  ->  SFTP "Outbound File/New Orders"
            Each file is uploaded, its size checked on the server, and only then
            deleted from B: -- so it can never be sent twice, and a failed upload
            stays on B: for the next run. B&M collect from New Orders every 15
            minutes, so a file is gone from SFTP soon after it lands.
            Scheduled Mon + Thu: every 5 min 10:00-13:00, then every 30 min to 17:00.
            An empty folder does nothing and sends no email.

  rejected  SFTP "Outbound File/Rejected Orders"  ->  B:\\...\\Rejected Orders
            Files are LEFT on SFTP (business decision). A file is copied once:
            the ones already copied are remembered (name + size + time) in
            C:\\Homesavers\\state\\bm-rejected-copied.json, so deleting or
            moving the B: copy does not make it come back.
            Scheduled Mon-Fri 14:00 and 19:00.

Both email a confirmation (or the failure) to the buying team addresses below,
using the SMTP settings of aging-report.config.json. Nothing to do = no email.

Usage:
    "<python>" bm-orders.py send [--dry-run]
    "<python>" bm-orders.py rejected [--dry-run]
"""
from __future__ import annotations

import argparse
import datetime as dt
import importlib.util
import json
import os
import posixpath
import stat
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))

LOCAL_NEW_ORDER = r"B:\Buying Team\B&M SFTP FOLDER\New Order"
LOCAL_REJECTED  = r"B:\Buying Team\B&M SFTP FOLDER\Rejected Orders"
REMOTE_NEW      = "Outbound File/New Orders"
REMOTE_REJECTED = "Outbound File/Rejected Orders"

RECIPIENTS = ["shayas.philip@supplychain1.ie", "chamya.herath@supplychain1.ie"]
SMTP_CONFIG = os.path.join(HERE, "aging-report.config.json")

STATE_FILE = r"C:\Homesavers\state\bm-rejected-copied.json"
LOG_FILE   = r"C:\Homesavers\logs\bm-orders.log"

SETTLE_SECS = 60            # a file changed this recently may still be being saved
SKIP_NAMES  = {"thumbs.db", "desktop.ini"}


def log(msg, level="INFO"):
    line = f"{dt.datetime.now():%Y-%m-%d %H:%M:%S} [{level}] {msg}"
    print(line, flush=True)
    try:
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass


def skip(name):
    n = name.lower()
    return n in SKIP_NAMES or n.startswith("~$") or n.startswith(".")


def sftp_connect():
    """The pinned-host-key login sync-bm-daily.py already uses."""
    spec = importlib.util.spec_from_file_location("bm_daily", os.path.join(HERE, "sync-bm-daily.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.log = log
    return mod.sftp_connect()


# -- email ----------------------------------------------------------------------

def send_mail(subject, lines):
    spec = importlib.util.spec_from_file_location("aging", os.path.join(HERE, "aging-report.py"))
    aging = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(aging)
    with open(SMTP_CONFIG, encoding="utf-8") as f:
        smtp = json.load(f)["smtp"]

    import smtplib
    from email.message import EmailMessage
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = smtp["from"]
    msg["To"] = ", ".join(RECIPIENTS)
    msg.set_content("Hi,\n\n" + "\n".join(lines) + "\n\nRegards,\nHomesavers Scanner\n")
    env_from = smtp.get("username") or smtp["from"]
    host, port = smtp["host"], int(smtp.get("port", 587))
    security = (smtp.get("security") or "starttls").lower()
    if security == "ssl":
        with smtplib.SMTP_SSL(host, port, timeout=60) as s:
            aging.smtp_login(s, smtp)
            s.send_message(msg, from_addr=env_from, to_addrs=RECIPIENTS)
    else:
        with smtplib.SMTP(host, port, timeout=60) as s:
            if security == "starttls":
                s.starttls()
            aging.smtp_login(s, smtp)
            s.send_message(msg, from_addr=env_from, to_addrs=RECIPIENTS)
    log(f"Email sent: {subject}")


def mail_safely(subject, lines):
    try:
        send_mail(subject, lines)
    except Exception as e:
        log(f"Email failed: {e}", "ERROR")


# -- send: B: -> SFTP -------------------------------------------------------------

def run_send(dry):
    if not os.path.isdir(LOCAL_NEW_ORDER):
        log(f"Folder not reachable: {LOCAL_NEW_ORDER} (is B: mapped?)", "ERROR")
        mail_safely("B&M orders NOT sent - B: folder not reachable",
                    [f"The order folder could not be opened:", LOCAL_NEW_ORDER,
                     "", "Check the B: drive is connected on the scanner PC."])
        return 1

    now = time.time()
    files = []
    for name in sorted(os.listdir(LOCAL_NEW_ORDER)):
        p = os.path.join(LOCAL_NEW_ORDER, name)
        if not os.path.isfile(p) or skip(name):
            continue
        if now - os.path.getmtime(p) < SETTLE_SECS:
            log(f"{name}: changed under {SETTLE_SECS}s ago - leaving it for the next run")
            continue
        files.append((name, p, os.path.getsize(p)))

    if not files:
        log("send: no order files on B:.")
        return 0
    log(f"send: {len(files)} file(s) to upload: {', '.join(f[0] for f in files)}")
    if dry:
        log("DRY RUN - nothing uploaded or deleted.")
        return 0

    sent, failed = [], []
    try:
        client, sftp = sftp_connect()
    except Exception as e:
        log(f"SFTP connect failed: {e}", "ERROR")
        mail_safely("B&M orders NOT sent - SFTP connection failed",
                    [f"Could not connect to the B&M SFTP: {e}", "",
                     "These files are still on B: and will be tried again at the next run:"]
                    + [f"  - {n}" for n, _, _ in files])
        return 1
    try:
        for name, p, size in files:
            remote = posixpath.join(REMOTE_NEW, name)
            try:
                try:
                    sftp.stat(remote)
                    raise RuntimeError("a file with this name is already waiting on SFTP")
                except FileNotFoundError:
                    pass
                sftp.put(p, remote, confirm=True)          # confirm = size checked on the server
                if sftp.stat(remote).st_size != size:
                    raise RuntimeError("size on SFTP does not match")
                os.remove(p)
                sent.append((name, size))
                log(f"sent {name} ({size:,} bytes) and removed it from B:")
            except Exception as e:
                failed.append((name, str(e)))
                log(f"FAILED {name}: {e}", "ERROR")
    finally:
        client.close()

    stamp = f"{dt.datetime.now():%d/%m/%Y %H:%M}"
    lines = []
    if sent:
        lines += [f"These order files were sent to B&M's SFTP (Outbound File/New Orders) at {stamp}"
                  " and removed from the B: New Order folder:", ""]
        lines += [f"  {i}. {n} ({s:,} bytes)" for i, (n, s) in enumerate(sent, 1)]
        lines += ["", "B&M collect from that folder every 15 minutes."]
    if failed:
        lines += ["", "NOT sent - still on B:, will be tried again at the next run:", ""]
        lines += [f"  {i}. {n}: {why}" for i, (n, why) in enumerate(failed, 1)]
    subject = (f"B&M orders sent - {len(sent)} file(s)" if not failed
               else f"B&M orders - {len(sent)} sent, {len(failed)} FAILED")
    mail_safely(subject, lines)
    return 1 if failed else 0


# -- rejected: SFTP -> B: ---------------------------------------------------------

def load_state():
    try:
        with open(STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def save_state(state):
    os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=1)
    os.replace(tmp, STATE_FILE)


def run_rejected(dry):
    if not os.path.isdir(LOCAL_REJECTED):
        log(f"Folder not reachable: {LOCAL_REJECTED} (is B: mapped?)", "ERROR")
        return 1
    state = load_state()
    try:
        client, sftp = sftp_connect()
    except Exception as e:
        log(f"SFTP connect failed: {e}", "ERROR")
        return 1

    copied, failed = [], []
    try:
        now = time.time()
        todo = []
        for a in sftp.listdir_attr(REMOTE_REJECTED):
            if stat.S_ISDIR(a.st_mode) or skip(a.filename):
                continue
            key = f"{a.filename}|{a.st_size}|{int(a.st_mtime)}"
            if key in state:
                continue
            if now - a.st_mtime < SETTLE_SECS:
                log(f"{a.filename}: changed under {SETTLE_SECS}s ago - next run")
                continue
            todo.append((a, key))

        if not todo:
            log("rejected: nothing new on SFTP.")
            return 0
        log(f"rejected: {len(todo)} new file(s): {', '.join(a.filename for a, _ in todo)}")
        if dry:
            log("DRY RUN - nothing copied.")
            return 0

        for a, key in todo:
            dest = os.path.join(LOCAL_REJECTED, a.filename)
            if os.path.exists(dest):
                base, ext = os.path.splitext(a.filename)
                dest = os.path.join(LOCAL_REJECTED, f"{base} ({dt.datetime.fromtimestamp(a.st_mtime):%Y%m%d-%H%M}){ext}")
            tmp = dest + ".part"
            try:
                sftp.get(posixpath.join(REMOTE_REJECTED, a.filename), tmp)
                if os.path.getsize(tmp) != a.st_size:
                    raise RuntimeError("downloaded size does not match")
                os.replace(tmp, dest)
                state[key] = f"{dt.datetime.now():%Y-%m-%d %H:%M}"
                save_state(state)
                copied.append((os.path.basename(dest), a.st_size))
                log(f"copied {a.filename} -> {dest}")
            except Exception as e:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                failed.append((a.filename, str(e)))
                log(f"FAILED {a.filename}: {e}", "ERROR")
    finally:
        client.close()

    lines = []
    if copied:
        lines += ["B&M have put rejected order file(s) on the SFTP (Outbound File/Rejected Orders).",
                  "Copied to B:\\Buying Team\\B&M SFTP FOLDER\\Rejected Orders:", ""]
        lines += [f"  {i}. {n} ({s:,} bytes)" for i, (n, s) in enumerate(copied, 1)]
    if failed:
        lines += ["", "Could NOT be copied (will be tried again at the next run):", ""]
        lines += [f"  {i}. {n}: {why}" for i, (n, why) in enumerate(failed, 1)]
    mail_safely(f"B&M REJECTED orders - {len(copied)} file(s)"
                + (f", {len(failed)} failed" if failed else ""), lines)
    return 1 if failed else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("job", choices=["send", "rejected"])
    ap.add_argument("--dry-run", action="store_true", help="List what would happen; change nothing.")
    args = ap.parse_args()
    sys.exit(run_send(args.dry_run) if args.job == "send" else run_rejected(args.dry_run))


if __name__ == "__main__":
    main()
