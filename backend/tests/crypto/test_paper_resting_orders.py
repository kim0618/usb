"""Paper resting orders: split limit entries, a whole-position take profit / stop loss on the
mark price, cancellation, and that a replay and a restart rebuild exactly the same book."""
from __future__ import annotations

from decimal import Decimal

import pytest

from app.crypto.paper.engine import OrderRejected, apply_tape_record
from app.crypto.paper.ledger import InputKind
from app.crypto.paper.engine import quote_to_payload
from app.crypto.terminal.session import PaperSession
from tests.crypto.conftest import make_config, quote, started_engine

D = Decimal


def kinds(engine, since: int = 0) -> list[str]:
    return [event["event_type"] for event in engine.ledger.events[since:]]


def test_two_short_limits_rest_then_fill_one_by_one_at_their_own_price_as_maker(config, tiers) -> None:
    engine = started_engine(config, tiers, first_quote=quote(1_000, bid="64000.0", ask="64000.1"))
    engine.place_limit(ts_ms=1_000, order_id="a", side="SHORT", price=D("68000.0"), qty=D("0.002"))
    engine.place_limit(ts_ms=1_000, order_id="b", side="SHORT", price=D("72000.0"), qty=D("0.002"))
    assert [row["order_id"] for row in engine.snapshot()["resting_orders"]] == ["a", "b"]

    engine.apply_market(quote(2_000, bid="67990.0", ask="67990.1"))   # not reached yet
    assert engine.account.position.is_flat

    engine.apply_market(quote(3_000, bid="68000.5", ask="68000.6"))   # the bid reaches 68K
    position = engine.account.position
    assert position.side == "SHORT" and position.abs_qty == D("0.002")
    assert position.avg_entry == D("68000.0")
    fee = next(e for e in engine.ledger.events if e["event_type"] == "FEE")
    assert fee["liquidity"] == "MAKER" and D(fee["amount"]) == D("68000.0") * D("0.002") * D("0.0002")

    engine.apply_market(quote(4_000, bid="72000.0", ask="72000.1"))
    assert engine.account.position.abs_qty == D("0.004")
    assert engine.account.position.avg_entry == D("70000.0")
    assert engine.snapshot()["resting_orders"] == []


@pytest.mark.parametrize("side,price", [("LONG", "100000.1"), ("LONG", "100500.0"),
                                         ("SHORT", "100000.0"), ("SHORT", "99000.0")])
def test_a_limit_that_would_fill_now_is_refused_like_a_post_only_order(engine, side, price) -> None:
    with pytest.raises(OrderRejected) as caught:
        engine.place_limit(ts_ms=1_000, order_id="x", side=side, price=D(price), qty=D("0.001"))
    assert caught.value.code == "WOULD_FILL_NOW"
    assert engine.ledger.events[-1]["event_type"] == "ORDER_REJECTED"
    assert engine.snapshot()["resting_orders"] == []


def test_a_limit_against_the_held_side_or_off_the_tick_is_refused(engine) -> None:
    engine.submit_order(ts_ms=1_000, side="LONG", qty=D("0.001"), intent="OPEN", request_id="o")
    with pytest.raises(OrderRejected) as caught:
        engine.place_limit(ts_ms=1_000, order_id="x", side="SHORT", price=D("110000.0"), qty=D("0.001"))
    assert caught.value.code == "REVERSE_NOT_ALLOWED"
    with pytest.raises(OrderRejected) as caught:
        engine.place_limit(ts_ms=1_000, order_id="y", side="LONG", price=D("99000.05"), qty=D("0.001"))
    assert caught.value.code == "PRICE_OFF_GRID"


def test_stop_loss_closes_the_whole_position_on_the_mark_including_a_later_fill(config, tiers) -> None:
    engine = started_engine(config, tiers, first_quote=quote(1_000, bid="64000.0", ask="64000.1"))
    engine.place_limit(ts_ms=1_000, order_id="a", side="SHORT", price=D("68000.0"), qty=D("0.002"))
    engine.place_limit(ts_ms=1_000, order_id="b", side="SHORT", price=D("72000.0"), qty=D("0.002"))
    engine.place_protection(ts_ms=1_000, order_id="sl", kind="STOP_LOSS", side="SHORT",
                            trigger_price=D("75000.0"))
    engine.place_protection(ts_ms=1_000, order_id="tp", kind="TAKE_PROFIT", side="SHORT",
                            trigger_price=D("60000.0"))
    engine.apply_market(quote(2_000, bid="68000.0", ask="68000.1"))
    engine.apply_market(quote(3_000, bid="72000.0", ask="72000.1"))
    assert engine.account.position.abs_qty == D("0.004")

    # The book is still below the trigger; the mark is what decides.
    engine.apply_market(quote(4_000, bid="74990.0", ask="74990.1", mark="75000.0"))
    assert engine.account.position.is_flat
    close = next(e for e in engine.ledger.events if e["event_type"] == "POSITION_CLOSE")
    assert close["reason"] == "STOP_LOSS" and D(close["closed_qty"]) == D("0.004")
    cancelled = [e for e in engine.ledger.events if e["event_type"] == "RESTING_CANCELED"]
    assert [(e["order_id"], e["reason"]) for e in cancelled] == [("tp", "POSITION_CLOSED")]
    assert engine.snapshot()["resting_orders"] == []


def test_take_profit_on_a_long_and_the_leftover_entry_is_cancelled_with_it(engine) -> None:
    engine.submit_order(ts_ms=1_000, side="LONG", qty=D("0.001"), intent="OPEN", request_id="o")
    engine.place_limit(ts_ms=1_000, order_id="add", side="LONG", price=D("95000.0"), qty=D("0.001"))
    engine.place_protection(ts_ms=1_000, order_id="tp", kind="TAKE_PROFIT", side="LONG",
                            trigger_price=D("101000.0"))
    engine.apply_market(quote(2_000, bid="101000.0", ask="101000.1"))
    assert engine.account.position.is_flat
    assert engine.snapshot()["resting_orders"] == []
    reasons = {e["order_id"]: e["reason"] for e in engine.ledger.events
               if e["event_type"] == "RESTING_CANCELED"}
    assert reasons == {"add": "POSITION_CLOSED"}


def test_a_trigger_already_reached_or_with_nothing_to_protect_is_refused(engine) -> None:
    with pytest.raises(OrderRejected) as caught:
        engine.place_protection(ts_ms=1_000, order_id="sl", kind="STOP_LOSS", side="LONG",
                                trigger_price=D("90000.0"))
    assert caught.value.code == "NOTHING_TO_PROTECT"
    engine.submit_order(ts_ms=1_000, side="LONG", qty=D("0.001"), intent="OPEN", request_id="o")
    with pytest.raises(OrderRejected) as caught:
        engine.place_protection(ts_ms=1_000, order_id="sl", kind="STOP_LOSS", side="LONG",
                                trigger_price=D("100500.0"))
    assert caught.value.code == "WOULD_TRIGGER_NOW"


def test_a_second_stop_replaces_the_first_and_cancel_removes_an_order(engine) -> None:
    engine.submit_order(ts_ms=1_000, side="LONG", qty=D("0.001"), intent="OPEN", request_id="o")
    engine.place_protection(ts_ms=1_000, order_id="sl1", kind="STOP_LOSS", side="LONG",
                            trigger_price=D("90000.0"))
    engine.place_protection(ts_ms=1_000, order_id="sl2", kind="STOP_LOSS", side="LONG",
                            trigger_price=D("95000.0"))
    assert [(r["order_id"], r["price"]) for r in engine.snapshot()["resting_orders"]] == [("sl2", D("95000.0"))]
    engine.cancel_resting(ts_ms=1_000, order_id="sl2")
    assert engine.snapshot()["resting_orders"] == []
    with pytest.raises(OrderRejected) as caught:
        engine.cancel_resting(ts_ms=1_000, order_id="sl2")
    assert caught.value.code == "UNKNOWN_ORDER"


def test_a_limit_the_account_can_no_longer_margin_is_cancelled_at_the_fill(engine) -> None:
    engine.place_limit(ts_ms=1_000, order_id="a", side="LONG", price=D("99000.0"), qty=D("0.05"))
    engine.submit_order(ts_ms=1_000, side="LONG", qty=D("0.09"), intent="OPEN", request_id="o")
    engine.apply_market(quote(2_000, bid="98999.0", ask="99000.0"))
    assert engine.account.position.abs_qty == D("0.09")
    assert engine.snapshot()["resting_orders"] == []
    assert engine.ledger.events[-1]["event_type"] == "RESTING_CANCELED"
    assert engine.ledger.events[-1]["reason"] == "INSUFFICIENT_MARGIN"


def _market(ts: int, **kwargs) -> dict:
    return {"kind": InputKind.MARKET, "payload": quote_to_payload(quote(ts, **kwargs))}


def test_replay_and_restart_rebuild_the_resting_book_and_its_fills(tmp_path, tiers) -> None:
    session = PaperSession(config=make_config(), tiers=tiers, root=tmp_path)  # type: ignore[arg-type]
    session.start(1_000)
    session.observe(quote(1_000, bid="64000.0", ask="64000.1"), force=True)
    session.command({"command": "PLACE_LIMIT", "ts_ms": 1_000, "order_id": "a", "side": "SHORT",
                     "price": "68000.0", "qty": "0.002"})
    session.command({"command": "PLACE_LIMIT", "ts_ms": 1_000, "order_id": "b", "side": "SHORT",
                     "price": "72000.0", "qty": "0.002"})
    session.command({"command": "PLACE_PROTECTION", "ts_ms": 1_000, "order_id": "sl",
                     "kind": "STOP_LOSS", "side": "SHORT", "trigger_price": "75000.0"})
    session.observe(quote(3_000, bid="68000.0", ask="68000.1"))
    before = session.engine.ledger.bytes()
    book = session.engine.snapshot()["resting_orders"]

    reopened = PaperSession(config=make_config(), tiers=tiers, root=tmp_path)  # type: ignore[arg-type]
    assert reopened.engine.ledger.bytes() == before
    assert reopened.engine.snapshot()["resting_orders"] == book
    assert [row["order_id"] for row in book] == ["b", "sl"]
    reopened.observe(quote(5_000, bid="72000.0", ask="72000.1"))
    assert reopened.engine.account.position.abs_qty == D("0.004")


def test_a_checkpoint_carries_the_resting_book(tmp_path, tiers) -> None:
    from app.crypto.paper import segments

    engine = started_engine(make_config(), tiers, first_quote=quote(1_000, bid="64000.0", ask="64000.1"))
    engine.place_limit(ts_ms=1_000, order_id="a", side="SHORT", price=D("68000.0"), qty=D("0.002"))
    ledger = tmp_path / "ledger.jsonl"
    ledger.write_bytes(engine.ledger.bytes())
    payload = segments.capture(engine, segment_index=1, tape_records=3, ledger_path=ledger)
    restored = segments.restore(payload, make_config(), tiers, ledger_path=ledger)
    assert restored.snapshot()["resting_orders"] == engine.snapshot()["resting_orders"]
    # A checkpoint from before resting orders existed has none.
    del payload["engine"]["resting_orders"]
    assert segments.restore(payload, make_config(), tiers, ledger_path=ledger).resting.orders == {}


def test_emergency_while_flat_cancels_resting_entries(engine) -> None:
    engine.place_limit(ts_ms=1_000, order_id="a", side="LONG", price=D("95000.0"), qty=D("0.001"))
    engine.emergency_close(ts_ms=1_000)
    assert engine.snapshot()["resting_orders"] == []
