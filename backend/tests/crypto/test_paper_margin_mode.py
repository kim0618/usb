"""PAPER cross margin, added 2026-12-09 so the paper screen offers the same 격리/교차 switch as
LIVE. Isolated stays the default and its arithmetic is unchanged; cross lends the free balance
to the position, so the liquidation price sits further away."""
from __future__ import annotations

from decimal import Decimal

import pytest

from app.crypto.paper import segments
from app.crypto.paper.engine import OrderRejected, PaperEngine, apply_tape_record
from tests.crypto.conftest import make_config, quote, started_engine

D = Decimal


def opened(tiers, mode: str) -> PaperEngine:
    # 1,000 USDT wallet; 0.05 BTC at 100k and 10x posts 500, leaving 500 free.
    engine = started_engine(make_config(leverage="10", taker="0"), tiers)
    engine.set_margin_mode(ts_ms=1_050, margin_mode=mode)
    engine.submit_order(ts_ms=1_100, side="LONG", qty=D("0.05"), intent="OPEN", request_id="o")
    return engine


def test_isolated_is_the_default_and_is_reported(engine) -> None:
    assert engine.account.margin_mode == "ISOLATED"
    assert engine.snapshot()["margin_type"] == "ISOLATED"
    assert engine.snapshot()["account"]["margin_type"] == "ISOLATED"


def test_cross_puts_the_liquidation_price_further_away(tiers) -> None:
    isolated = opened(tiers, "ISOLATED").account.liquidation_price(tiers, D("100000"))
    cross = opened(tiers, "CROSSED").account.liquidation_price(tiers, D("100000"))
    assert isolated is not None and cross is not None
    assert cross < isolated
    # The free 500 USDT moves a 0.05 BTC long's liquidation down by about 500 / 0.05 = 10,000.
    assert D("9000") < isolated - cross < D("11000")


def test_a_mark_between_the_two_prices_liquidates_isolated_only(tiers) -> None:
    iso = opened(tiers, "ISOLATED")
    cross = opened(tiers, "CROSSED")
    iso_price = iso.account.liquidation_price(tiers, D("100000"))
    cross_price = cross.account.liquidation_price(tiers, D("100000"))
    between = str(((iso_price + cross_price) / 2).quantize(D("0.1")))
    for engine in (iso, cross):
        engine.apply_market(quote(2_000, bid=between, ask=between, mark=between))
    assert iso.liquidation_count == 1 and iso.account.position.is_flat
    assert cross.liquidation_count == 0 and not cross.account.position.is_flat


def test_cross_liquidates_at_its_own_computed_price(tiers) -> None:
    engine = opened(tiers, "CROSSED")
    price = engine.account.liquidation_price(tiers, D("100000"))
    below = str((price - D("1")).quantize(D("0.1")))
    engine.apply_market(quote(2_000, bid=below, ask=below, mark=below))
    assert engine.liquidation_count == 1


def test_the_mode_cannot_change_while_a_position_is_open(tiers) -> None:
    engine = opened(tiers, "ISOLATED")
    with pytest.raises(OrderRejected) as caught:
        engine.set_margin_mode(ts_ms=1_200, margin_mode="CROSSED")
    assert caught.value.code == "MARGIN_TYPE_POSITION_OPEN"
    assert engine.account.margin_mode == "ISOLATED"


def test_the_mode_cannot_change_while_an_order_rests(engine) -> None:
    engine.place_limit(ts_ms=1_000, order_id="a", side="LONG", price=D("95000.0"), qty=D("0.001"))
    with pytest.raises(OrderRejected) as caught:
        engine.set_margin_mode(ts_ms=1_000, margin_mode="CROSSED")
    assert caught.value.code == "MARGIN_TYPE_ORDERS_OPEN"


def test_the_change_is_a_ledger_event_and_a_tape_replay_rebuilds_it(tiers, config) -> None:
    engine = started_engine(config, tiers)
    record = {"kind": "COMMAND", "payload": {"command": "SET_MARGIN_MODE", "ts_ms": 1_000,
                                             "margin_mode": "CROSSED"}}
    apply_tape_record(engine, record)
    assert engine.account.margin_mode == "CROSSED"
    assert engine.ledger.of_type("MARGIN_MODE_CHANGE")[-1]["margin_mode"] == "CROSSED"
    # Asking for the mode already set writes nothing.
    count = len(engine.ledger.events)
    engine.set_margin_mode(ts_ms=1_000, margin_mode="CROSSED")
    assert len(engine.ledger.events) == count


def test_a_checkpoint_carries_the_mode_and_an_old_one_reads_isolated(tmp_path, tiers, config) -> None:
    engine = started_engine(config, tiers)
    engine.set_margin_mode(ts_ms=1_000, margin_mode="CROSSED")
    ledger = tmp_path / "ledger.jsonl"
    ledger.write_bytes(engine.ledger.bytes())
    payload = segments.capture(engine, segment_index=1, tape_records=3, ledger_path=ledger)
    assert segments.restore(payload, config, tiers, ledger_path=ledger).account.margin_mode == "CROSSED"
    del payload["account"]["margin_mode"]
    assert segments.restore(payload, config, tiers, ledger_path=ledger).account.margin_mode == "ISOLATED"


# ------------------------------------------------------------------ route, across a restart

from tests.crypto.test_c1_operational_removal import booted, paper_env  # noqa: E402,F401


def test_the_route_switches_refuses_while_open_and_survives_a_restart(paper_env, monkeypatch) -> None:
    with booted(monkeypatch, 1_000) as client:
        bad = client.post("/api/crypto/margin-type", json={"margin_type": "x"})
        assert bad.status_code == 400
        changed = client.post("/api/crypto/margin-type", json={"margin_type": "CROSSED"})
        assert changed.status_code == 200, changed.text
        assert changed.json()["margin_type"] == "CROSSED"
        assert client.get("/api/crypto/state").json()["margin_type"] == "CROSSED"
        assert client.post("/api/crypto/order", json={
            "side": "LONG", "intent": "OPEN", "qty": "0.010"}).status_code == 200
        locked = client.post("/api/crypto/margin-type", json={"margin_type": "ISOLATED"})
        assert locked.status_code == 409
        assert locked.json()["error"]["code"] == "MARGIN_TYPE_POSITION_OPEN"
        liq_before = client.get("/api/crypto/state").json()["account"]["liquidation_price"]
    with booted(monkeypatch, 2_000) as client:
        state = client.get("/api/crypto/state").json()
        assert state["margin_type"] == "CROSSED"
        assert state["account"]["liquidation_price"] == liq_before
