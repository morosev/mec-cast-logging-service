# mec-cast-logging-service

A logging service for collecting, storing, and querying logs from mec-cast applications.

Logs arrive over HTTP as JSON, land in PostgreSQL, and come back out through a filtered
query API with full-text search over messages and containment search over structured context.

## Requirements

- Python 3.11+
- PostgreSQL 12+ (an empty database the service can create tables in)

## Setup

```bash
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"
```

Copy the sample configuration and point it at your database:

```bash
cp .env.example .env
```

Every setting is an environment variable prefixed with `MECLOG_` — see [.env.example](.env.example).
The only one you must set is `MECLOG_DATABASE_URL`.

Create the schema:

```bash
mec-cast-logs migrate
```

Migrations also run automatically at startup unless you set `MECLOG_AUTO_MIGRATE=false`.

## Running

```bash
mec-cast-logs serve --port 8000
```

Interactive API docs are at `http://localhost:8000/docs`.

For development with reload:

```bash
mec-cast-logs serve --reload
```

Or drive uvicorn directly (for example, behind a process manager):

```bash
uvicorn mec_cast_logging.app:app --host 0.0.0.0 --port 8000 --workers 4
```

## API

Base path is `/api/v1`. Health endpoints sit at the root.

| Method | Path                                       | Purpose                                    |
| ------ | ------------------------------------------ | ------------------------------------------ |
| POST   | `/api/v1/logs`                             | Ingest one entry or a batch                |
| GET    | `/api/v1/logs`                             | Query entries, newest first                |
| GET    | `/api/v1/logs/{id}`                        | Fetch a single entry                       |
| GET    | `/api/v1/stats`                            | Counts by level and service over a window  |
| GET    | `/api/v1/sessions`                         | Measurement sessions in a time window      |
| GET    | `/api/v1/sessions/{trace_id}`              | Aggregate statistics for one session       |
| GET    | `/api/v1/sessions/{trace_id}/timeseries`   | Per-window columns for the charts          |
| GET    | `/api/v1/sessions/{trace_id}/ran`          | The DU's and CU's radio metrics, per source |
| GET    | `/api/v1/sessions/{trace_id}/path`         | Each frame's path delay through the RAN    |
| GET    | `/dashboard`                               | The web dashboard (see below)              |
| GET    | `/`                                        | Redirects to `/dashboard`                  |
| GET    | `/health`                                  | Liveness — does not touch the database     |
| GET    | `/health/ready`                            | Readiness — 503 when the database is down  |

A **session** is one `trace_id` carrying telemetry snapshots — that is, one
measurement run. Ordinary log lines are ignored: what separates the two is
`context ? 'metrics'`, which the GIN index on `context` already covers.

### Ingesting

A single entry:

```bash
curl -X POST http://localhost:8000/api/v1/logs \
  -H 'Content-Type: application/json' \
  -d '{
        "level": "ERROR",
        "service": "mec-cast-encoder",
        "message": "stream dropped mid-broadcast",
        "host": "encoder-03",
        "logger": "encoder.pipeline",
        "trace_id": "b7f1c2",
        "context": {"stream_id": 1204, "retries": 3}
      }'
```

Post a JSON array for a batch — it is written in one round trip. The response gives the
generated ids in submission order:

```json
{ "accepted": 2, "ids": [1041, 1042] }
```

Fields:

| Field       | Required | Notes                                                              |
| ----------- | -------- | ------------------------------------------------------------------ |
| `level`     | yes      | `DEBUG`, `INFO`, `WARNING`, `ERROR`, or `CRITICAL`                 |
| `service`   | yes      | Which mec-cast app emitted it                                      |
| `message`   | yes      | Free text; indexed for full-text search                            |
| `timestamp` | no       | ISO 8601. Defaults to ingestion time; naive values are read as UTC |
| `host`      | no       | Emitting machine                                                   |
| `logger`    | no       | Logger name within the app                                         |
| `trace_id`  | no       | Correlates entries across services                                 |
| `context`   | no       | Arbitrary JSON object; stored as JSONB and queryable               |

Unknown top-level fields are rejected rather than silently dropped — put extras in `context`.

### Querying

```bash
# Errors and worse from the encoder in the last hour
curl -G http://localhost:8000/api/v1/logs \
  --data-urlencode 'service=mec-cast-encoder' \
  --data-urlencode 'min_level=ERROR' \
  --data-urlencode "start=$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)"

# Full-text search over the message
curl -G http://localhost:8000/api/v1/logs --data-urlencode 'q=stream dropped'

# Entries whose context contains a given key/value pair
curl -G http://localhost:8000/api/v1/logs --data-urlencode 'contains={"stream_id": 1204}'

# Everything belonging to one trace
curl -G http://localhost:8000/api/v1/logs --data-urlencode 'trace_id=b7f1c2'
```

Parameters: `service` and `level` are repeatable and match any of the given values;
`min_level` filters by severity floor; `start` / `end` bound the timestamp; `q` runs a
websearch-style full-text query; `contains` takes a JSON object matched against `context`;
`host` and `trace_id` are exact matches; `limit` sets the page size.

Results are newest first. When more rows remain, the response carries a `next_cursor` —
pass it back as `cursor` for the following page:

```json
{ "items": [ ... ], "count": 100, "next_cursor": "MjAyNi0wMy0wMVQxMjowMDowMCswMDowMHwxMDQx" }
```

Paging is keyset-based on `(timestamp, id)`, so rows arriving mid-walk never cause skips or
duplicates the way an `OFFSET` would.

## Dashboard

`/dashboard` is a plain-file page — no build step, no framework, a vendored
chart library — served only when the static assets are present. It reads the
four `/sessions` endpoints and nothing else.

**Period** selects the window, defaulting to the last 30 days: 24 hours,
7 days, 30, 90, **All time**, or a custom range. All time is bounded only by
what retention has kept, so it is the one to reach for when a run is missing
from the list. The picker holds the newest 500 sessions and says so when the
window contains more.

A session can be opened directly:

```
/dashboard?run=<trace_id>
```

The run id *is* the `trace_id`, so one query covers every component that
reported under it — client, edge, renderer and RAN. The admin service links
here per run. A requested session outside the selected period is still loaded
and marked in the picker, rather than silently showing a different one.

A run absent from *every* period was never recorded rather than aged out:
components post only when their `LOGGING_URL` is set.

### Codec times

Under the four delays, the metrics table has an **Encode** and a **Decode**
row for each service that reported them (`metrics.encode`, `metrics.decode`;
`by_service[].codec` in `/sessions/{trace_id}`): in mec-cast, G-PCC coding at
the lidar client, the edge and the renderer. They are parts of the sender or
processing time, not additions to it, except the edge's encode: that codes
the result it sends back, after its processing ends.

"Where the time goes" and "Latency budget split" show both as slices of their
own, taken out of sender and processing (`budget.encode_ns`, `.decode_ns`;
`encode_mean_ns`, `decode_mean_ns` in the timeseries). The encode there is the
sending side's; the edge's result encode is not part of that leg. Without a
codec they show the three stages alone.

### Path through the RAN

Below glass-to-glass, on the same time axis, each frame's path through the
RAN, read from `/sessions/{trace_id}/path`. It comes from mec-cast's
trace-join (`ran/trace-join`), which posts as `mec-cast-ran-trace` when the
run traces packets. A direction picker chooses uplink or downlink.

| Panel | What it shows |
|---|---|
| Per frame, by segment | Stacked: from each stage's last packet to the next stage's (UE, DU, F1-U, CU-UP, N3, N6); dashed, the frame's whole time in the network |
| p95 per second, by segment | Each segment's p95 over that second's packets |
| TBs and PRBs per frame | The transport blocks and PRBs that carried the frame's packets |
| Retransmissions per frame | HARQ and RLC retransmissions among them |

The endpoint reads `context.kind` (`frame` or `window`), `context.dir`,
`context.frame`, `context.window_start_ns` and the normalised rows in
`context.norm` (`frame.<from>-<to>_ns`, `frame.network_ns`, `frame.tbs`...;
`path.<segment>.p50_ns`, `.p95_ns`). Segments that skip a stage, from frames
a stage did not see, are added up as one band when few frames have them. A
segment can be negative when a stage's last packet is not the next stage's
last; it is stacked as zero, with its value in the legend. The panel is
hidden for a session with no trace-join entries.

### Radio (DU/CU)

Below the path, on the same time axis, the DU's and CU's view of the session,
read from `/sessions/{trace_id}/ran`. It comes from mec-cast's two RAN sources,
each optional and each switched separately on the mec-cast side:

| Source | Service | What it charts |
|---|---|---|
| Metrics tap (`ran/collector`, `RAN_LOGGING`) | `mec-cast-ran` | Per report: throughput, MCS and CQI, uplink buffer, HARQ failures, SNR, cell PRBs |
| KPM (`ran/xapp`, `KPM_LOGGING`) | `mec-cast-ran-kpm` | E2SM-KPM at 1 s: throughput; plus the xApp's PRB-quota controls |

Both post their normalised rows as `context.norm` (`ue`, `metric`, `value`,
`unit`, mec-cast's `ran/schema/metrics.md`) and their arrival time as
`context.recv_ns`, on the telemetry clock, which is what lines the radio up
with the application. The endpoint reads only those two fields and
`context.control`, never the raw report. A source picker and a UE picker
choose what is shown; panels a source cannot fill are listed, not drawn empty.
Control actions the DU answered are dashed markers, refused ones red. The
panel is hidden for a session with no RAN entries.

## Retention

Nothing is deleted automatically. Trim old entries with:

```bash
mec-cast-logs purge --days 30 --dry-run
```

Drop `--dry-run` to delete. Without `--days` it uses `MECLOG_RETENTION_DAYS`. Run it from
cron or a systemd timer at whatever cadence suits your volume.

## Data model

One table, `log_entries`, with indexes covering the query paths above:

- `(timestamp DESC, id DESC)` — the default newest-first scan and keyset paging
- `(service, timestamp DESC, id DESC)` and `(severity, timestamp DESC, id DESC)` — filtered scans
- partial index on `trace_id` — trace lookups
- GIN on `context` (`jsonb_path_ops`) — containment queries
- GIN on a generated `search_vector` — full-text search

`severity` is a numeric mirror of `level` (10–50, matching stdlib `logging`) so `min_level`
compares by rank rather than alphabetically.

## Testing

```bash
pytest tests/test_schemas.py
```

Those run anywhere — validation and cursor logic, no database.

The end-to-end tests in `tests/test_api.py` need a real PostgreSQL. Point them at a
throwaway database; each test truncates the table afterwards, so do not aim it at anything
you care about:

```bash
MECLOG_TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/mec_cast_logs_test pytest
```

Without that variable the database-backed tests skip rather than fail.

Lint and format:

```bash
ruff check . && ruff format --check .
```

## Layout

```
src/mec_cast_logging/
  app.py           FastAPI app factory, lifespan, error handling
  api.py           HTTP routes
  schemas.py       Request/response models, cursor encoding
  repository.py    All SQL
  db.py            Connection pool and migration runner
  sessions.py      Session aggregation and window statistics
  config.py        Settings
  dependencies.py  Shared FastAPI dependencies
  cli.py           serve / migrate / purge
  migrations/      Ordered .sql files, applied once and recorded
  static/          The dashboard: html, css, js, and a vendored chart library
tests/
```

## Not included yet

Deliberately out of scope: authentication, rate limiting, and non-HTTP ingestion
(syslog, message queues). Add them when a caller needs them.

A read-only web UI *is* included now — see [Dashboard](#dashboard) — and it inherits the
service's posture rather than changing it: no login, no rate limit. Anyone who can reach
the port can read every session through it, so bind the service to a management network
only. Ingestion and querying were already unauthenticated; the dashboard makes that
reachable from a browser, which is the practical difference.
