"""The path through the RAN: trace-join's frame and window entries, projected
into chartable columns. Pure functions, no database."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from mec_cast_logging.sessions import build_path

START = datetime(2026, 12, 19, 12, 0, 0, tzinfo=UTC)
T0_NS = int(START.timestamp() * 1e9)


def norm(t_ns, **metrics):
    return [{"metric": m, "value": v, "unit": "ns", "t_ns": t_ns} for m, v in metrics.items()]


def frame(i, direction="uplink", **metrics):
    t_ns = T0_NS + i * 200_000_000
    return {
        "timestamp": START + timedelta(seconds=4 + i),
        "kind": "frame",
        "dir": direction,
        "frame": f"rtps:ab:{i}",
        "window_start_ns": None,
        "norm": norm(t_ns, **metrics),
    }


def window(i, direction="uplink", **metrics):
    t_ns = T0_NS + i * 1_000_000_000
    return {
        "timestamp": START + timedelta(seconds=4 + i),
        "kind": "window",
        "dir": direction,
        "frame": None,
        "window_start_ns": str(t_ns),
        "norm": norm(t_ns, **metrics),
    }


def test_no_trace_entries_is_an_empty_answer():
    assert build_path("run-1", []).directions == []


def test_frames_become_columns_in_path_order():
    rows = [
        frame(1, **{"frame.cu_rx-n6_ns": 3e5, "frame.ue-du_first_ns": 2e8, "frame.tbs": 40}),
        # trace-join posts frames as they settle, not in time order.
        frame(
            0,
            **{
                "frame.ue-du_first_ns": 1e8,
                "frame.du_first-cu_rx_ns": 4e6,
                "frame.network_ns": 1.1e8,
            },
        ),
    ]
    path = build_path("run-1", rows)
    (up,) = path.directions
    assert up.dir == "uplink"
    assert up.frames.t == [T0_NS / 1e9, T0_NS / 1e9 + 0.2]
    assert up.frames.frame == ["rtps:ab:0", "rtps:ab:1"]
    assert [s.name for s in up.frames.segments] == ["ue-du_first", "du_first-cu_rx", "cu_rx-n6"]
    by = {s.name: s.values for s in up.frames.segments}
    assert by["ue-du_first"] == [1e8, 2e8]
    assert by["du_first-cu_rx"] == [4e6, None]
    assert up.frames.network_ns == [1.1e8, None]
    assert up.frames.tbs == [None, 40]


def test_windows_take_both_percentiles_and_the_directions_stay_apart():
    rows = [
        window(
            0,
            **{
                "path.ue-du_first.p50_ns": 5e6,
                "path.ue-du_first.p95_ns": 9e6,
                "path.ue-du_first.packets": 30,
            },
        ),
        window(0, "downlink", **{"path.n6-n3.p50_ns": 4e4, "path.du_first-ue.p50_ns": 8e6}),
    ]
    path = build_path("run-1", rows)
    assert [d.dir for d in path.directions] == ["uplink", "downlink"]
    up, down = path.directions
    assert up.windows.t == [T0_NS / 1e9]
    assert [(s.name, s.values) for s in up.windows.p50] == [("ue-du_first", [5e6])]
    assert [(s.name, s.values) for s in up.windows.p95] == [("ue-du_first", [9e6])]
    assert [s.name for s in down.windows.p50] == ["n6-n3", "du_first-ue"]
    assert down.frames.t == []
