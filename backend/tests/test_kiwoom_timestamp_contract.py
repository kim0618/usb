import json
from datetime import datetime, timezone
from pathlib import Path

import pytest

from app.core.exceptions import MarketDataError
from app.integrations.kiwoom.timestamps import minute_timestamp
from app.market.kiwoom import KiwoomMarketDataProvider  # noqa: F401 - initialize adapter package
from app.integrations.kiwoom.mapping import map_minute_bar


FIXTURE = json.loads((Path(__file__).parent / "fixtures" /
                      "kiwoom_us_minute_timestamps.json").read_text())
RECEIVED = datetime(2026, 9, 12, tzinfo=timezone.utc)


@pytest.mark.parametrize("row", FIXTURE)
def test_production_shaped_timestamp_normalization(row) -> None:
    assert minute_timestamp(row).isoformat() == row["expected"]


@pytest.mark.parametrize("row", FIXTURE)
def test_explicit_supported_session_boundaries(row) -> None:
    if row["session"] is None:
        with pytest.raises(MarketDataError, match="outside supported") as error:
            map_minute_bar("AAPL", row, RECEIVED)
        assert error.value.code == "OUTSIDE_SESSION"
    else:
        assert map_minute_bar("AAPL", row, RECEIVED).session.value == row["session"]


@pytest.mark.parametrize(("row", "expected"), [
    ({"bus_dt": "20260115", "cntr_tm": "20260115040000"},
     "2026-01-15T04:00:00-05:00"),
    ({"bus_dt": "20260308", "cntr_tm": "20260308240000"},
     "2026-03-09T00:00:00-04:00"),
    ({"bus_dt": "20261031", "cntr_tm": "20261031260000"},
     "2026-11-01T02:00:00-05:00"),
])
def test_est_and_dst_rollover(row, expected) -> None:
    assert minute_timestamp(row).isoformat() == expected


@pytest.mark.parametrize("cntr_tm", ["20269", "202609111200000", "20260911246000"])
def test_invalid_timestamp_shapes_are_rejected(cntr_tm) -> None:
    with pytest.raises(ValueError):
        minute_timestamp({"bus_dt": "20260911", "cntr_tm": cntr_tm})


def test_xnys_early_close_starts_postmarket_at_official_close() -> None:
    row = {"bus_dt": "20261127", "cntr_tm": "20261127130000", "open_pric": "100",
           "high_pric": "101", "low_pric": "99", "cur_prc": "100", "trde_qty": "10"}
    assert map_minute_bar("AAPL", row, datetime(2026, 11, 28, tzinfo=timezone.utc)).session.value == "POSTMARKET"


@pytest.mark.parametrize(("clock", "expected"), [
    ("235900", "2026-09-10T23:59:00-04:00"),
    ("240000", "2026-09-11T00:00:00-04:00"),
    ("275900", "2026-09-11T03:59:00-04:00"),
])
def test_business_relative_hours_up_to_27_are_valid(clock, expected) -> None:
    assert minute_timestamp({"bus_dt": "20260910", "cntr_tm": f"20260910{clock}"}).isoformat() == expected


@pytest.mark.parametrize("clock", ["280000", "283000", "470000"])
def test_hours_from_28_are_rejected_not_wrapped(clock) -> None:
    with pytest.raises(ValueError, match="out of range"):
        minute_timestamp({"bus_dt": "20260910", "cntr_tm": f"20260910{clock}"})


# 2026-12-07 onward: overnight rows (20:00 ET on) carry the NEXT business date in bus_dt while
# cntr_tm keeps the real ET calendar date.  Rows captured live on 2026-12-10 (AA, usa06011/06010).
@pytest.mark.parametrize(("row", "expected"), [
    ({"bus_dt": "20261210", "cntr_tm": "20261209205100"}, "2026-12-09T20:51:00-05:00"),
    ({"bus_dt": "20261210", "cntr_tm": "20261209200000"}, "2026-12-09T20:00:00-05:00"),
    ({"bus_dt": "20261210", "cntr_tm": "20261209235900"}, "2026-12-09T23:59:00-05:00"),
    # Sunday-evening overnight for Monday, and a Friday evening ahead of a Monday holiday
    ({"bus_dt": "20261207", "cntr_tm": "20261206203000"}, "2026-12-06T20:30:00-05:00"),
    ({"bus_dt": "20270119", "cntr_tm": "20270115210000"}, "2027-01-15T21:00:00-05:00"),
])
def test_next_business_date_overnight_rows_use_real_cntr_tm(row, expected) -> None:
    assert minute_timestamp(row).isoformat() == expected


def test_same_page_mixes_both_labels_without_error() -> None:
    rows = [{"bus_dt": "20261210", "cntr_tm": "20261209205100"},
            {"bus_dt": "20261209", "cntr_tm": "20261209195900"},
            {"bus_dt": "20261209", "cntr_tm": "20261209151900"}]
    stamps = [minute_timestamp(r) for r in rows]
    assert stamps == sorted(stamps, reverse=True)


@pytest.mark.parametrize("row", [
    {"bus_dt": "20261210", "cntr_tm": "20261209195900"},   # before the overnight open
    {"bus_dt": "20261210", "cntr_tm": "20261211010000"},   # cntr_tm after bus_dt
    {"bus_dt": "20261220", "cntr_tm": "20261209210000"},   # too far ahead
    {"bus_dt": "20261210", "cntr_tm": "20261209246000"},   # not a wall-clock time
])
def test_other_date_mismatches_stay_rejected(row) -> None:
    with pytest.raises(ValueError):
        minute_timestamp(row)


def test_e_finalizer_tick_page_with_overnight_rows_keeps_only_session_minutes() -> None:
    from datetime import date
    from app.strategy_e_max_rt import finalizer as FZ

    def tick(bus, tm, px, qty):
        return {"bus_dt": bus, "cntr_tm": tm, "cur_prc": px, "open_pric": px, "high_pric": px,
                "low_pric": px, "trde_qty": qty}
    newest_first = [tick("20261210", "20261210092410", "36.50", "7"),
                    tick("20261210", "20261210092405", "36.40", "3"),
                    tick("20261210", "20261209205100", "36.41", "16")]
    cache = FZ.SymbolCache("AA", "NY", "AA")
    cache.merge_ticks(newest_first, from_minute=9 * 60 + 24, session=date(2026, 12, 10), cutoff=9 * 60 + 24)
    assert cache.bars == {9 * 60 + 24: [36.40, 36.50, 36.40, 36.50, 10.0]}
