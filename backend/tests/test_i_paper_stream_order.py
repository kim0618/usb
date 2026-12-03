"""Pending month-end signal must not reorder the stored prefix (2026-12-02 INTEGRITY incident)."""

from app.strategies.i_paper.engine import stream_key


def _nav(s, v):
    return {"type": "NAV", "session": s, "nav": v}


def _sig(s, ex):
    return {"type": "SIGNAL", "session": s, "k": 1, "signal": s, "exec": ex}


def _trade(s, seq):
    return {"type": "TRADE", "session": s, "k": 1, "seq": seq}


def _stream(events):
    events = sorted(events, key=stream_key)
    return [e for e in events if not (e["type"] == "SIGNAL" and e["exec"] is None)]


def test_signal_day_nav_stays_a_prefix_once_the_execution_arrives():
    day_of_signal = _stream([_nav("2026-11-27", 1.0), _sig("2026-11-30", None), _nav("2026-11-30", 2.0)])
    next_day = _stream([_nav("2026-11-27", 1.0), _sig("2026-11-30", "2026-12-01"), _nav("2026-11-30", 2.0),
                        _trade("2026-12-01", 0), _nav("2026-12-01", 3.0)])
    assert next_day[:len(day_of_signal)] == day_of_signal
    assert [(e["type"], e["session"]) for e in next_day] == [("NAV", "2026-11-27"), ("NAV", "2026-11-30"), ("SIGNAL", "2026-11-30"),
                                                    ("TRADE", "2026-12-01"), ("NAV", "2026-12-01")]


def test_launch_signal_order_is_unchanged():
    # launch signal 2026-10-30 has no NAV that day: the row stays first, before the first execution's trades
    s = _stream([_trade("2026-11-02", 0), _sig("2026-10-30", "2026-11-02"), _nav("2026-11-02", 1.0)])
    assert [e["type"] for e in s] == ["SIGNAL", "TRADE", "NAV"]
