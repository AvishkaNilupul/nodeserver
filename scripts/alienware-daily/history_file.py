"""Keep history.jsonl small enough to travel to the other device.

Every visit of the recent days stays. Older days keep one row, their last good
visit, so balances can still be followed back to the first day.
Only the worker calls this, while it holds worker.lock.
"""
from datetime import datetime, timedelta, timezone
import json
import os

# Per account. The guard refuses a copy above 40 MB for all accounts together.
LIMIT = 8 * 1024 * 1024
TARGET = 5 * 1024 * 1024
RECENT_DAYS = (14, 7, 3)


def thin(lines, first_full_day):
    """`lines` are raw rows, oldest first; a damaged row counts for the day before it."""
    rows, day = [], ''
    for line in lines:
        try:
            row = json.loads(line)
            day, good = str(row['checkedAt'])[:10], row.get('status') != 'failed'
        except (ValueError, KeyError, TypeError):
            good = False
        rows.append((day, good, line))
    keep = {}
    for index, (day, good, _line) in enumerate(rows):
        if day < first_full_day and (good or day not in keep or not rows[keep[day]][1]):
            keep[day] = index
    chosen = set(keep.values())
    return [line for index, (day, _good, line) in enumerate(rows) if day >= first_full_day or index in chosen]


def trim(path, *, now=None, limit=LIMIT, target=TARGET):
    """Return True when the file was made smaller. The old file stays until the new one is complete."""
    if path.stat().st_size <= limit:
        return False
    today = (now or datetime.now(timezone.utc)).date()
    lines = [line for line in path.read_bytes().splitlines() if line.strip()]
    for days in RECENT_DAYS:
        kept = thin(lines, (today-timedelta(days=days-1)).isoformat())
        if sum(len(line)+1 for line in kept) <= target:
            break
    if not kept or kept[-1] != lines[-1] or len(kept) >= len(lines):
        return False
    temporary = path.with_name('history.trimmed')
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'wb') as out:
        out.write(b'\n'.join(kept)+b'\n')
        out.flush()
        os.fsync(out.fileno())
    temporary.replace(path)
    return True
