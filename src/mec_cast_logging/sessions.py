"""Turning telemetry snapshots into session summaries.

The recorder posts a snapshot every ``interval_s`` holding *aggregates* over
that window, never individual frames. Two consequences shape everything here:

* Extremes and counts compose across windows, so session min, max, totals and
  the count-weighted mean are exact.
* Percentiles do not. The median of window p50s is not the session p50, so it
  is reported as "typical" and the worst window is reported beside it. Nothing
  in this module invents a session-wide percentile.

Cumulative fields (``rows_written``, ``drops.samples_total``, ``seq.*``) run
for the life of the recorder, so the session total is the last value, not a
sum. Only ``drops.samples_delta`` is per-window.
"""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Sequence
from datetime import datetime
from typing import Any

from .schemas import (
    CODEC_METRIC_NAMES,
    METRIC_NAMES,
    BudgetSplit,
    MetricSummary,
    PathDirection,
    PathFrames,
    PathSegment,
    PathWindows,
    PtpSummary,
    RanControl,
    RanSeries,
    RanSource,
    ServiceStats,
    SessionDetail,
    SessionPath,
    SessionRan,
    SessionTimeseries,
)

DEFAULT_SLO_NS = 100_000_000
"""100 ms. A common glass-to-glass budget for remote operation; override per request."""


def _metric(context: dict[str, Any], name: str) -> dict[str, Any] | None:
    """The metric block for ``name``, or None when that window had no samples."""
    block = (context.get("metrics") or {}).get(name)
    return block if isinstance(block, dict) else None


def _number(value: Any) -> float | None:
    """Coerce JSON numbers, tolerating strings and rejecting bools."""
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _int(value: Any, default: int = 0) -> int:
    number = _number(value)
    return default if number is None else int(number)


def _median(values: Sequence[float]) -> float:
    """Lower median: an observed window value, never an interpolated one."""
    ordered = sorted(values)
    return ordered[(len(ordered) - 1) // 2]


def _cumulative_total(values: Sequence[int]) -> int:
    """Total of a counter that restarts at zero when its recorder does.

    ``rows_written`` and the drop counters climb for the life of one recorder
    instance. Restarting a component mid-run — which the recorder now supports,
    since it appends to ``samples.csv`` rather than truncating — starts a second
    instance whose counters begin again at zero. A value below the running peak
    marks that boundary, so the finished segment is banked and counting
    resumes. Taking the maximum instead would keep only the largest segment and
    silently discard the rest.

    Sessions without a restart are strictly ascending, where this returns the
    final value, exactly as the maximum did.
    """
    total = 0
    peak = 0
    for value in values:
        if value < peak:  # counter went backwards: a new instance began
            total += peak
        peak = value
    return total + peak


def _sequence_spans(seq_blocks: Sequence[dict[str, Any]]) -> list[tuple[int, int]]:
    """Contiguous ``seq`` ranges, one per recorder instance, in order.

    Sequence numbers come from the producer, so they normally climb across the
    whole session even when a consumer restarts. When the *producer* restarts
    they return to zero, and treating the run as one range would measure from
    the wrong origin. Splitting on that reset keeps each instance's span
    separate so the expected frame count is their sum.
    """
    spans: list[tuple[int, int]] = []
    start: int | None = None
    end: int | None = None

    for block in seq_blocks:
        first = _number(block.get("first"))
        last = _number(block.get("last"))
        if first is None or last is None:
            continue
        first, last = int(first), int(last)
        if start is None:
            start, end = first, last
            continue
        if last < end or first < start:  # producer restarted
            spans.append((start, end))
            start, end = first, last
        else:
            end = max(end, last)

    if start is not None and end is not None:
        spans.append((start, end))
    return spans


def summarise_metric(blocks: Sequence[dict[str, Any]]) -> MetricSummary | None:
    """Fold per-window metric blocks into one session summary."""
    usable = [
        (block, count)
        for block in blocks
        if (count := _int(block.get("count"))) > 0 and _number(block.get("mean_ns")) is not None
    ]
    if not usable:
        return None

    total = sum(count for _, count in usable)
    weighted_mean = sum(_number(b.get("mean_ns")) * n for b, n in usable) / total

    # Pooled variance: within-window spread plus the spread between window
    # means. Windows of one sample carry no internal variance but still move
    # the mean, so they contribute only the second term.
    within = sum((n - 1) * (_number(b.get("stddev_ns")) or 0.0) ** 2 for b, n in usable)
    between = sum(n * (_number(b.get("mean_ns")) - weighted_mean) ** 2 for b, n in usable)
    stddev = ((within + between) / (total - 1)) ** 0.5 if total > 1 else 0.0

    def percentiles(key: str) -> list[float]:
        return [value for b, _ in usable if (value := _number(b.get(key))) is not None]

    p50s, p90s, p99s = percentiles("p50_ns"), percentiles("p90_ns"), percentiles("p99_ns")
    mins = [value for b, _ in usable if (value := _number(b.get("min_ns"))) is not None]
    maxes = [value for b, _ in usable if (value := _number(b.get("max_ns"))) is not None]

    return MetricSummary(
        windows=len(usable),
        samples=total,
        min_ns=int(min(mins)) if mins else 0,
        max_ns=int(max(maxes)) if maxes else 0,
        mean_ns=weighted_mean,
        stddev_ns=stddev,
        p50_typical_ns=int(_median(p50s)) if p50s else 0,
        p90_typical_ns=int(_median(p90s)) if p90s else 0,
        p99_typical_ns=int(_median(p99s)) if p99s else 0,
        p99_worst_ns=int(max(p99s)) if p99s else 0,
    )


def _slope_per_minute(elapsed_s: Sequence[float], values: Sequence[float]) -> float | None:
    """Least-squares slope in units per minute, or None when it is meaningless."""
    if len(values) < 3:
        return None
    n = len(values)
    mean_x = sum(elapsed_s) / n
    mean_y = sum(values) / n
    denominator = sum((x - mean_x) ** 2 for x in elapsed_s)
    if denominator == 0:
        return None
    numerator = sum((x - mean_x) * (y - mean_y) for x, y in zip(elapsed_s, values, strict=True))
    return (numerator / denominator) * 60.0


def _codec(contexts: Sequence[dict[str, Any]]) -> dict[str, MetricSummary]:
    """One service's encode and decode times, for those it reported."""
    found: dict[str, MetricSummary] = {}
    for name in CODEC_METRIC_NAMES:
        blocks = [block for context in contexts if (block := _metric(context, name)) is not None]
        if (summary := summarise_metric(blocks)) is not None:
            found[name] = summary
    return found


def _codec_mean(contexts: Sequence[dict[str, Any]], name: str) -> float:
    """Count-weighted mean of one codec metric over windows; 0 when absent."""
    summary = _codec(contexts).get(name)
    return summary.mean_ns if summary else 0.0


def _budget(
    metrics: dict[str, MetricSummary], encode_ns: float = 0.0, decode_ns: float = 0.0
) -> BudgetSplit | None:
    """Split the e2e mean into its three stages, with the residual made explicit.

    The codec times are parts of the sender and processing stages. They come
    from other windows than those stages, so each is capped at its stage.
    """
    e2e = metrics.get("e2e")
    if e2e is None:
        return None
    sender = metrics["sender"].mean_ns if "sender" in metrics else 0.0
    network = metrics["network"].mean_ns if "network" in metrics else 0.0
    processing = metrics["processing"].mean_ns if "processing" in metrics else 0.0
    return BudgetSplit(
        sender_ns=sender,
        network_ns=network,
        processing_ns=processing,
        unaccounted_ns=e2e.mean_ns - (sender + network + processing),
        total_ns=e2e.mean_ns,
        encode_ns=min(encode_ns, sender),
        decode_ns=min(decode_ns, processing),
    )


#: `e2e` is derived identically wherever it is recorded -- capture_ns to
#: process_done_ns -- so it measures whatever leg the recording node closes.
#: The edge closes the sending leg, lidar to edge, which is the platform's
#: headline figure. The renderer closes the round trip, a different and much
#: larger number. The publisher closes nothing and reports no e2e at all.
#: Every component posts under one trace_id, so folding their windows together
#: produced a figure that was neither leg.
UPLINK_SERVICE = "mec-cast-edge"
RETURN_SERVICE = "mec-cast-render"

LEG_UPLINK = "uplink"
LEG_RETURN = "return"
LEG_SOURCE = "source"


def leg_of(service: str) -> str:
    """Which measurement leg a service's windows describe.

    Node identities are ``<SERVICE>-<instance>`` and built in one place
    (MecCastNode), so stripping a trailing instance number is enough.
    """
    base = service.rsplit("-", 1)[0] if service.rsplit("-", 1)[-1].isdigit() else service
    if base == UPLINK_SERVICE:
        return LEG_UPLINK
    if base == RETURN_SERVICE:
        return LEG_RETURN
    return LEG_SOURCE


def build_session_detail(
    trace_id: str,
    rows: Sequence[Any],
    slo_threshold_ns: int = DEFAULT_SLO_NS,
) -> SessionDetail:
    """Aggregate one session's snapshot rows. ``rows`` must be time-ordered."""
    contexts = [row["context"] or {} for row in rows]
    timestamps: list[datetime] = [row["timestamp"] for row in rows]

    started_at, ended_at = timestamps[0], timestamps[-1]
    duration_s = (ended_at - started_at).total_seconds()

    # The headline describes ONE leg. Prefer the sending leg -- that is the
    # measurement -- and fall back to everything only when no edge reported,
    # so a session from a partial topology still shows what it has rather
    # than nothing.
    legs = [leg_of(row["service"]) for row in rows]
    uplink_contexts = [c for c, leg in zip(contexts, legs, strict=True) if leg == LEG_UPLINK]
    primary_leg = LEG_UPLINK if uplink_contexts else None
    headline = uplink_contexts or contexts
    source_contexts = [c for c, leg in zip(contexts, legs, strict=True) if leg == LEG_SOURCE]

    metrics: dict[str, MetricSummary] = {}
    for name in METRIC_NAMES:
        blocks = [block for context in headline if (block := _metric(context, name)) is not None]
        if (summary := summarise_metric(blocks)) is not None:
            metrics[name] = summary

    # Cumulative counters are per recorder, and each service runs its own, so
    # they are folded per service rather than across the session.
    per_service: dict[tuple[str, str | None], list[dict[str, Any]]] = {}
    for row, context in zip(rows, contexts, strict=True):
        per_service.setdefault((row["service"], row["host"]), []).append(context)

    by_service: list[ServiceStats] = []
    for (service, host), service_contexts in sorted(per_service.items()):

        def drops(key: str, windows: list[dict[str, Any]] = service_contexts) -> int:
            return _cumulative_total(
                [_int((context.get("drops") or {}).get(key)) for context in windows]
            )

        rows_written = _cumulative_total(
            [_int(context.get("rows_written")) for context in service_contexts]
        )

        seq_blocks = [context.get("seq") or {} for context in service_contexts]
        spans = _sequence_spans(seq_blocks)
        seq_first = spans[0][0] if spans else None
        seq_last = spans[-1][1] if spans else None
        expected = sum(last - first + 1 for first, last in spans) if spans else None
        # More rows than the sequence span can account for means this service's
        # seq space has SEVERAL CONCURRENT ORIGINS -- two lidar instances both
        # numbering from zero into one edge, say. `_sequence_spans` splits a
        # producer that restarts, because that is sequential; interleaved
        # producers do not look like a reset and cannot be separated here.
        #
        # The old expression clamped to zero, so a merged service reported
        # "no frames missing" with total confidence, which is worse than
        # reporting nothing: it is the same answer a healthy service gives.
        # None renders as an em dash, which the dashboard already handles.
        if expected is None or rows_written > expected:
            expected, missing = None, None
        else:
            missing = expected - rows_written

        by_service.append(
            ServiceStats(
                service=service,
                host=host,
                windows=len(service_contexts),
                rows_written=rows_written,
                samples_dropped=drops("samples_total"),
                snapshots_dropped=drops("snapshots"),
                seq_first=seq_first,
                seq_last=seq_last,
                frames_expected=expected,
                frames_missing=missing,
                codec=_codec(service_contexts),
            )
        )

    ptp_blocks = [context.get("ptp") or {} for context in contexts]
    reliable = sum(1 for block in ptp_blocks if block.get("reliable") is True)
    offsets = [
        abs(value) for block in ptp_blocks if (value := _number(block.get("offset_ns"))) is not None
    ]
    ptp = PtpSummary(
        windows=len(ptp_blocks),
        reliable_windows=reliable,
        reliable_pct=100.0 * reliable / len(ptp_blocks) if ptp_blocks else 0.0,
        max_abs_offset_ns=int(max(offsets)) if offsets else None,
        trustworthy=bool(ptp_blocks) and reliable == len(ptp_blocks),
    )

    elapsed = [(stamp - started_at).total_seconds() for stamp in timestamps]
    p99_pairs = [
        (seconds, value)
        for seconds, context, leg in zip(elapsed, contexts, legs, strict=True)
        if (primary_leg is None or leg == primary_leg)
        and (block := _metric(context, "e2e")) is not None
        and (value := _number(block.get("p99_ns"))) is not None
    ]
    drift = (
        _slope_per_minute([s for s, _ in p99_pairs], [v for _, v in p99_pairs])
        if p99_pairs
        else None
    )
    compliance = (
        100.0 * sum(1 for _, value in p99_pairs if value <= slo_threshold_ns) / len(p99_pairs)
        if p99_pairs
        else None
    )

    total_rows = sum(stats.rows_written for stats in by_service)
    intervals = [value for context in contexts if (value := _number(context.get("interval_s")))]

    return SessionDetail(
        trace_id=trace_id,
        started_at=started_at,
        ended_at=ended_at,
        duration_s=duration_s,
        windows=len(rows),
        services=sorted({row["service"] for row in rows}),
        hosts=sorted({row["host"] for row in rows if row["host"]}),
        interval_s=intervals[0] if intervals else None,
        metrics=metrics,
        primary_leg=primary_leg,
        by_service=by_service,
        ptp=ptp,
        # The sending side's encode, never the edge's: that one codes the result
        # it returns, which is no part of the sending leg.
        budget=_budget(
            metrics,
            encode_ns=_codec_mean(source_contexts, "encode"),
            decode_ns=_codec_mean(headline, "decode"),
        ),
        effective_rate_hz=(total_rows / duration_s) if duration_s > 0 else None,
        slo_threshold_ns=slo_threshold_ns,
        slo_compliance_pct=compliance,
        p99_drift_ns_per_min=drift,
    )


#: How far apart two services' windows may be and still describe one moment.
#: Recorders post every 2 s, each on its own phase.
ENCODE_NEAR_S = 5.0


def build_timeseries(trace_id: str, rows: Sequence[Any]) -> SessionTimeseries:
    """Project snapshot rows into parallel columns for charting."""
    contexts = [row["context"] or {} for row in rows]
    timestamps: list[datetime] = [row["timestamp"] for row in rows]
    started_at = timestamps[0]

    def metric_column(name: str, key: str) -> list[float | None]:
        return [
            _number(block.get(key)) if (block := _metric(context, name)) is not None else None
            for context in contexts
        ]

    # The sending side reports its encode time in windows of its own, so each
    # row takes the nearest in time, if near enough to be the same moment.
    encodes = [
        (stamp.timestamp(), mean)
        for row, stamp, context in zip(rows, timestamps, contexts, strict=True)
        if leg_of(row["service"]) == LEG_SOURCE
        and (block := _metric(context, "encode")) is not None
        and (mean := _number(block.get("mean_ns"))) is not None
    ]
    encode_at = [stamp for stamp, _ in encodes]

    def nearest_encode(at: float) -> float | None:
        i = bisect_left(encode_at, at)
        near = min(encodes[max(i - 1, 0) : i + 1], key=lambda e: abs(e[0] - at), default=None)
        return near[1] if near and abs(near[0] - at) <= ENCODE_NEAR_S else None

    return SessionTimeseries(
        trace_id=trace_id,
        t=[stamp.timestamp() for stamp in timestamps],
        elapsed_s=[(stamp - started_at).total_seconds() for stamp in timestamps],
        service=[row["service"] for row in rows],
        e2e_p50_ns=metric_column("e2e", "p50_ns"),
        e2e_p90_ns=metric_column("e2e", "p90_ns"),
        e2e_p99_ns=metric_column("e2e", "p99_ns"),
        e2e_mean_ns=metric_column("e2e", "mean_ns"),
        e2e_min_ns=metric_column("e2e", "min_ns"),
        e2e_max_ns=metric_column("e2e", "max_ns"),
        sender_mean_ns=metric_column("sender", "mean_ns"),
        network_mean_ns=metric_column("network", "mean_ns"),
        processing_mean_ns=metric_column("processing", "mean_ns"),
        encode_mean_ns=[nearest_encode(stamp.timestamp()) for stamp in timestamps],
        decode_mean_ns=metric_column("decode", "mean_ns"),
        ptp_offset_ns=[
            _number((context.get("ptp") or {}).get("offset_ns")) for context in contexts
        ],
        ptp_reliable=[(context.get("ptp") or {}).get("reliable") is True for context in contexts],
        samples_delta=[
            _int((context.get("drops") or {}).get("samples_delta")) for context in contexts
        ],
        rows_written=[_int(context.get("rows_written")) for context in contexts],
    )


#: The two RAN sources (ADR-0010 of mec-cast), by the service they post as.
RAN_SERVICES = {"mec-cast-ran": "json", "mec-cast-ran-kpm": "kpm"}


def _opt_int(value: Any) -> int | None:
    number = _number(value)
    return None if number is None else int(number)


def _seconds(ns: Any, fallback: datetime) -> float:
    value = _number(ns)
    return value / 1e9 if value else fallback.timestamp()


def build_ran(trace_id: str, rows: Sequence[Any]) -> SessionRan:
    """Project RAN entries into per-source columns.

    Each entry is one gNB report (JSON tap) or one KPM indication, carrying
    its normalised rows in ``context.norm``. Time is the entry's ``recv_ns``,
    taken on the same clock as the telemetry snapshots, so the radio and the
    application line up on one axis; the database timestamp is the fallback.
    A metric absent from a report is null there, never zero.
    """
    per_source: dict[str, dict[str, Any]] = {}
    controls: list[RanControl] = []
    for row in rows:
        service = row["service"]
        source = RAN_SERVICES.get(service)
        if source is None:
            continue
        control = row["control"]
        if isinstance(control, dict):
            controls.append(
                RanControl(
                    t=_seconds(control.get("ts_ns"), row["timestamp"]),
                    action=str(control.get("action") or ""),
                    outcome=str(control.get("outcome") or ""),
                    ue_id=_opt_int(control.get("ue_id")),
                    min_prb_ratio=_opt_int(control.get("min_prb_ratio")),
                    max_prb_ratio=_opt_int(control.get("max_prb_ratio")),
                    detail=str(control.get("detail") or ""),
                )
            )
        norm = row["norm"]
        if not isinstance(norm, list) or not norm:
            continue
        bucket = per_source.setdefault(
            source, {"service": service, "t": [], "series": {}, "units": {}}
        )
        index = len(bucket["t"])
        bucket["t"].append(_seconds(row["recv_ns"], row["timestamp"]))
        for item in norm:
            if not isinstance(item, dict):
                continue
            value = _number(item.get("value"))
            if value is None:
                continue
            key = (str(item.get("ue") or ""), str(item.get("metric") or ""))
            bucket["series"].setdefault(key, {})[index] = value
            bucket["units"][key] = str(item.get("unit") or "")

    sources = []
    for source in ("json", "kpm"):
        bucket = per_source.get(source)
        if bucket is None:
            continue
        length = len(bucket["t"])
        series = [
            RanSeries(
                ue=ue,
                metric=metric,
                unit=bucket["units"][(ue, metric)],
                values=[points.get(i) for i in range(length)],
            )
            for (ue, metric), points in sorted(bucket["series"].items())
        ]
        sources.append(
            RanSource(
                source=source,
                service=bucket["service"],
                t=bucket["t"],
                ues=sorted({s.ue for s in series if s.ue}),
                series=series,
            )
        )
    controls.sort(key=lambda c: c.t)
    return SessionRan(trace_id=trace_id, sources=sources, controls=controls)


#: trace-join's stages in path order (mec-cast's ran/trace-join), per direction.
PATH_STAGES = {
    "uplink": ("app", "ue", "du_first", "du_done", "f1u", "cu_rx", "cu_out", "n3", "n6"),
    "downlink": ("app", "n6", "n3", "cu_rx", "cu_out", "f1u", "du_first", "ue"),
}
FRAME_COUNTS = ("packets", "tbs", "prbs", "harq_retx", "rlc_retx")


def _segment_order(direction: str, name: str) -> tuple[int, int]:
    stages = PATH_STAGES.get(direction, ())
    a, _, b = name.partition("-")
    rank = lambda s: stages.index(s) if s in stages else len(stages)  # noqa: E731
    return rank(a), rank(b)


def _norm_values(norm: Any) -> dict[str, float]:
    values: dict[str, float] = {}
    if isinstance(norm, list):
        for item in norm:
            if isinstance(item, dict):
                value = _number(item.get("value"))
                if value is not None:
                    values[str(item.get("metric") or "")] = value
    return values


def _norm_t(norm: Any) -> float | None:
    if isinstance(norm, list):
        for item in norm:
            if isinstance(item, dict) and _number(item.get("t_ns")):
                return _number(item.get("t_ns")) / 1e9
    return None


def _columns(
    direction: str, points: list[dict[str, float]], prefix: str, suffix: str
) -> list[PathSegment]:
    names = {
        m[len(prefix) : -len(suffix)]
        for p in points
        for m in p
        if m.startswith(prefix) and m.endswith(suffix) and "-" in m
    }
    return [
        PathSegment(name=n, values=[p.get(f"{prefix}{n}{suffix}") for p in points])
        for n in sorted(names, key=lambda n: _segment_order(direction, n))
    ]


def build_path(trace_id: str, rows: Sequence[Any]) -> SessionPath:
    """Project trace-join's entries into per-direction columns.

    A frame entry's norm rows are ``frame.<from>-<to>_ns`` between
    consecutive stages, ``frame.network_ns`` and the frame's counts; a
    window entry's are ``path.<segment>.p50_ns`` and ``.p95_ns``. Time is
    the frame's first sighting, or the window's start, on the hosts' clock.
    """
    frames: dict[str, list[tuple[float, str, dict[str, float]]]] = {}
    windows: dict[str, dict[float, dict[str, float]]] = {}
    for row in rows:
        direction = str(row["dir"] or "")
        values = _norm_values(row["norm"])
        if row["kind"] == "frame":
            t = _norm_t(row["norm"])
            frames.setdefault(direction, []).append(
                (
                    t if t is not None else row["timestamp"].timestamp(),
                    str(row["frame"] or ""),
                    values,
                )
            )
        elif row["kind"] == "window":
            start = _number(row["window_start_ns"])
            t = start / 1e9 if start else row["timestamp"].timestamp()
            windows.setdefault(direction, {}).setdefault(t, {}).update(values)

    directions = []
    for direction in ("uplink", "downlink"):
        fs = sorted(frames.get(direction, []), key=lambda f: f[0])
        ws = sorted(windows.get(direction, {}).items())
        if not fs and not ws:
            continue
        points = [f[2] for f in fs]
        wpoints = [w[1] for w in ws]
        directions.append(
            PathDirection(
                dir=direction,
                frames=PathFrames(
                    t=[f[0] for f in fs],
                    frame=[f[1] for f in fs],
                    segments=_columns(direction, points, "frame.", "_ns"),
                    network_ns=[p.get("frame.network_ns") for p in points],
                    **{k: [p.get(f"frame.{k}") for p in points] for k in FRAME_COUNTS},
                ),
                windows=PathWindows(
                    t=[w[0] for w in ws],
                    p50=_columns(direction, wpoints, "path.", ".p50_ns"),
                    p95=_columns(direction, wpoints, "path.", ".p95_ns"),
                ),
            )
        )
    return SessionPath(trace_id=trace_id, directions=directions)
