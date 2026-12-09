"""LIVE resting orders against a fake Binance: what goes on the wire for a post-only limit and a
close-all mark-price stop, what is refused before anything is sent, the replace order, the
flat-position cleanup, and the fill a resting order leaves for the chart."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from app.crypto.live.adapter import BinanceLiveAdapter
from app.crypto.live.mirror import LiveMirror
from app.crypto.live.orders import OrderRefused
from app.crypto.live.rest import TradingDisabled
from app.crypto.terminal.executions import live_executions_from_file
from tests.crypto.binance_fixtures import (POSITION_RISK_FLAT, POSITION_RISK_LONG, SYMBOL,
                                           FakeBinance, make_client, make_config)

LIMIT_NEW = {"orderId": 7001, "clientOrderId": "usbm-limit-1", "symbol": SYMBOL, "status": "NEW",
             "type": "LIMIT", "side": "BUY", "price": "80000.00", "origQty": "0.002",
             "executedQty": "0", "reduceOnly": False, "closePosition": False,
             "timeInForce": "GTX", "updateTime": 1_790_639_000_100}
ALGO_NEW = {"algoId": 9001, "clientAlgoId": "usbm-stoploss-1", "algoType": "CONDITIONAL",
            "orderType": "STOP_MARKET", "symbol": SYMBOL, "side": "SELL", "algoStatus": "NEW",
            "triggerPrice": "80000.00", "workingType": "MARK_PRICE", "closePosition": True,
            "createTime": 1_790_639_000_100}


class Book:
    """The open lists the fake serves, mutable so a test can move an order out of them."""

    def __init__(self) -> None:
        self.orders: list[dict[str, Any]] = []
        self.algos: list[dict[str, Any]] = []
        self.limit_answer: dict[str, Any] = dict(LIMIT_NEW)
        self.algo_answer: dict[str, Any] = dict(ALGO_NEW)
        self.queried: dict[str, Any] = {}

    def routes(self) -> dict[tuple[str, str], Any]:
        return {
            ("GET", "/fapi/v1/openOrders"): lambda: self.orders,
            ("GET", "/fapi/v1/openAlgoOrders"): lambda: self.algos,
            ("POST", "/fapi/v1/order"): lambda: self.limit_answer,
            ("DELETE", "/fapi/v1/order"): {"status": "CANCELED"},
            ("POST", "/fapi/v1/algoOrder"): lambda: self.algo_answer,
            ("DELETE", "/fapi/v1/algoOrder"): {"code": "200", "msg": "success"},
            ("GET", "/fapi/v1/algoOrder"): lambda: self.queried.get("algo", {}),
            ("GET", "/fapi/v1/order"): lambda: self.queried.get("order", {}),
        }


def build(tmp_path: Path, *, flat: bool = True, armed: bool = True, flag: bool = True,
          book: Book | None = None) -> tuple[BinanceLiveAdapter, FakeBinance, Book]:
    book = book or Book()
    fake = FakeBinance(position_rows=POSITION_RISK_FLAT if flat else POSITION_RISK_LONG,
                       routes=book.routes())
    client, fake = make_client(fake, trading_enabled=armed)
    config = make_config(trading_enabled=flag, client_armed=armed)
    mirror = LiveMirror(path=tmp_path / "live" / "events.jsonl")
    return BinanceLiveAdapter(config=config, client=client, mirror=mirror), fake, book


def sent(fake: FakeBinance, method: str, path: str) -> list[dict[str, str]]:
    return [params for m, p, params in fake.calls if m == method and p == path]


def test_a_limit_entry_is_a_post_only_limit_with_this_terminals_id(tmp_path) -> None:
    live, fake, _ = build(tmp_path)
    live.resting.place_limit(side="LONG", price="80000.00", qty="0.002")
    (params,) = sent(fake, "POST", "/fapi/v1/order")
    assert (params["type"], params["timeInForce"], params["side"]) == ("LIMIT", "GTX", "BUY")
    assert (params["price"], params["quantity"]) == ("80000.00", "0.002")
    assert params["newClientOrderId"].startswith("usbm-limit-")
    assert "reduceOnly" not in params


@pytest.mark.parametrize("side,price,code", [
    ("LONG", "83500.10", "WOULD_FILL_NOW"),       # at the ask: would take
    ("SHORT", "83499.90", "WOULD_FILL_NOW"),      # at the bid
    ("LONG", "80000.05", "PRICE_OFF_GRID"),
])
def test_a_limit_that_would_take_or_is_off_the_tick_is_refused_before_sending(tmp_path, side, price, code) -> None:
    live, fake, _ = build(tmp_path)
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_limit(side=side, price=price, qty="0.002")
    assert caught.value.code == code
    assert sent(fake, "POST", "/fapi/v1/order") == []


def test_a_post_only_that_binance_expires_is_reported_as_would_fill(tmp_path) -> None:
    book = Book()
    book.limit_answer = {**LIMIT_NEW, "status": "EXPIRED"}
    live, _, _ = build(tmp_path, book=book)
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_limit(side="LONG", price="80000.00", qty="0.002")
    assert caught.value.code == "WOULD_FILL_NOW"
    assert live.resting.tracked == {}


def test_an_entry_against_the_held_side_and_an_unarmed_entry_are_refused(tmp_path) -> None:
    live, fake, _ = build(tmp_path, flat=False)
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_limit(side="SHORT", price="90000.00", qty="0.002")
    assert caught.value.code == "REVERSE_NOT_ALLOWED"
    unarmed, unarmed_fake, _ = build(tmp_path, armed=False)
    with pytest.raises(OrderRefused) as caught:
        unarmed.resting.place_limit(side="LONG", price="80000.00", qty="0.002")
    assert caught.value.code == "LIVE_TRADING_DISABLED"
    assert sent(unarmed_fake, "POST", "/fapi/v1/order") == []


def test_a_stop_is_a_close_all_mark_price_algo_order(tmp_path) -> None:
    live, fake, _ = build(tmp_path, flat=False)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="80000.00")
    assert sent(fake, "POST", "/fapi/v1/order") == []          # never the legacy path
    (params,) = sent(fake, "POST", "/fapi/v1/algoOrder")
    assert params["algoType"] == "CONDITIONAL" and params["type"] == "STOP_MARKET"
    assert params["side"] == "SELL" and params["workingType"] == "MARK_PRICE"
    assert params["closePosition"] == "true" and params["triggerPrice"] == "80000.00"
    assert "quantity" not in params and "reduceOnly" not in params
    assert params["clientAlgoId"].startswith("usbm-stoploss-")


def test_take_profit_on_a_long_sells_above_the_mark(tmp_path) -> None:
    live, fake, _ = build(tmp_path, flat=False)
    live.resting.place_protection(kind="TAKE_PROFIT", side="LONG", price="90000.00")
    (params,) = sent(fake, "POST", "/fapi/v1/algoOrder")
    assert (params["type"], params["side"]) == ("TAKE_PROFIT_MARKET", "SELL")


@pytest.mark.parametrize("kind,price", [("STOP_LOSS", "84000.00"), ("TAKE_PROFIT", "83000.00")])
def test_a_trigger_the_mark_already_reached_is_refused(tmp_path, kind, price) -> None:
    live, fake, _ = build(tmp_path, flat=False)
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_protection(kind=kind, side="LONG", price=price)
    assert caught.value.code == "WOULD_TRIGGER_NOW"
    assert sent(fake, "POST", "/fapi/v1/algoOrder") == []


def test_a_stop_with_no_position_and_no_entry_has_nothing_to_protect(tmp_path) -> None:
    live, _, _ = build(tmp_path)
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="80000.00")
    assert caught.value.code == "NOTHING_TO_PROTECT"


def test_a_flat_account_with_a_resting_entry_registers_its_stop_as_pending(tmp_path) -> None:
    """Binance refuses a close-all conditional with no position (-4509, live 2026-12-09), so
    nothing is sent: the stop waits for the fill."""
    book = Book()
    book.orders = [dict(LIMIT_NEW)]
    live, fake, _ = build(tmp_path, book=book)
    live.resting.attach_pending_store(tmp_path / "pending.json")
    result = live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    assert sent(fake, "POST", "/fapi/v1/algoOrder") == []
    assert result["pending"]["source"] == "PENDING" and str(result["pending"]["price"]) == "79000.00"
    view = live.resting.view()
    assert [(row["source"], row["kind"], row["status"]) for row in view["orders"]] == [
        ("ORDER", "LIMIT", "NEW"), ("PENDING", "STOP_LOSS", "PENDING")]
    assert '"79000.00"' in (tmp_path / "pending.json").read_text(encoding="utf-8")


def test_a_new_stop_is_placed_before_the_old_one_is_cancelled(tmp_path) -> None:
    book = Book()
    book.algos = [{**ALGO_NEW, "algoId": 8000, "clientAlgoId": "usbm-stoploss-0"}]
    live, fake, _ = build(tmp_path, flat=False, book=book)
    result = live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="81000.00")
    order = [(m, p) for m, p, _ in fake.calls if p == "/fapi/v1/algoOrder"]
    assert order == [("POST", "/fapi/v1/algoOrder"), ("DELETE", "/fapi/v1/algoOrder")]
    assert sent(fake, "DELETE", "/fapi/v1/algoOrder")[0]["algoId"] == "8000"
    assert result["replaced"] == ["usbm-stoploss-0"]


def test_only_this_terminals_orders_can_be_cancelled(tmp_path) -> None:
    book = Book()
    book.orders = [dict(LIMIT_NEW), {**LIMIT_NEW, "orderId": 7002, "clientOrderId": "web_abc"}]
    live, fake, _ = build(tmp_path, book=book)
    with pytest.raises(OrderRefused) as caught:
        live.resting.cancel(source="ORDER", order_id="7002")
    assert caught.value.code == "NOT_OURS"
    live.resting.cancel(source="ORDER", order_id="7001")
    assert sent(fake, "DELETE", "/fapi/v1/order")[0]["orderId"] == "7001"


def test_going_flat_cancels_what_the_plan_left_even_unarmed_and_only_ours(tmp_path) -> None:
    book = Book()
    book.orders = [dict(LIMIT_NEW), {**LIMIT_NEW, "orderId": 7002, "clientOrderId": "web_abc"}]
    book.algos = [dict(ALGO_NEW)]
    live, fake, _ = build(tmp_path, flat=False, armed=False, book=book)
    live.resting.reconcile()                       # open, tracking both of ours
    assert live.resting.was_open is True and set(live.resting.tracked) == {"usbm-limit-1", "usbm-stoploss-1"}

    fake.position_rows = POSITION_RISK_FLAT        # the take profit fired elsewhere
    rows = live.resting.reconcile()
    assert sent(fake, "DELETE", "/fapi/v1/order") == [
        {**sent(fake, "DELETE", "/fapi/v1/order")[0], "origClientOrderId": "usbm-limit-1"}]
    assert sent(fake, "DELETE", "/fapi/v1/algoOrder")[0]["clientAlgoId"] == "usbm-stoploss-1"
    assert [row["client_id"] for row in rows] == ["web_abc"]
    assert live.resting.last_cleanup["cancelled"] == ["usbm-limit-1", "usbm-stoploss-1"]


def test_cleanup_needs_the_deployment_flag(tmp_path) -> None:
    book = Book()
    book.orders = [dict(LIMIT_NEW)]
    live, fake, _ = build(tmp_path, flat=False, armed=False, flag=False, book=book)
    live.resting.reconcile()
    fake.position_rows = POSITION_RISK_FLAT
    live.resting.reconcile()
    assert sent(fake, "DELETE", "/fapi/v1/order") == []
    assert live.resting.last_cleanup["failed"][0]["client_id"] == "usbm-limit-1"


def test_the_cleanup_permission_cancels_only_by_this_terminals_client_id(tmp_path) -> None:
    live, _, _ = build(tmp_path, armed=False)
    with pytest.raises(TradingDisabled):
        live.client.call_cleanup("cancel_order", {"symbol": SYMBOL, "origClientOrderId": "web_abc"})
    with pytest.raises(TradingDisabled):
        live.client.call_cleanup("cancel_order", {"symbol": SYMBOL, "orderId": 7001,
                                                  "origClientOrderId": "usbm-limit-1"})
    with pytest.raises(TradingDisabled):
        live.client.call_cleanup("new_order", {"symbol": SYMBOL, "newClientOrderId": "usbm-x"})


def test_a_resting_fill_leaves_the_pair_the_chart_reads(tmp_path) -> None:
    book = Book()
    book.orders = [dict(LIMIT_NEW)]
    live, fake, _ = build(tmp_path, book=book)
    live.resting.reconcile()
    book.orders = []
    book.queried["order"] = {**LIMIT_NEW, "status": "FILLED", "executedQty": "0.002",
                             "avgPrice": "80000.00", "updateTime": 1_790_639_100_000}
    fake.position_rows = [{**POSITION_RISK_LONG[0], "positionAmt": "0.002"}]
    live.resting.reconcile()
    rows = live_executions_from_file(tmp_path / "live" / "events.jsonl", symbol=SYMBOL, account=None)
    assert [(row["event_type"], row["price"], row["qty"]) for row in rows] == [
        ("INITIAL_ENTRY", "80000.00", "0.002")]


def test_a_fired_stop_is_a_full_close_on_the_chart(tmp_path) -> None:
    book = Book()
    book.algos = [dict(ALGO_NEW)]
    live, fake, _ = build(tmp_path, flat=False, book=book)
    live.resting.reconcile()
    book.algos = []
    book.queried["algo"] = {**ALGO_NEW, "algoStatus": "FINISHED", "actualOrderId": "5555"}
    book.queried["order"] = {"orderId": 5555, "status": "FILLED", "executedQty": "0.015",
                             "avgPrice": "79990.00", "updateTime": 1_790_639_200_000}
    fake.position_rows = POSITION_RISK_FLAT
    live.resting.reconcile()
    rows = live_executions_from_file(tmp_path / "live" / "events.jsonl", symbol=SYMBOL, account=None)
    assert [(row["event_type"], row["side"], row["qty"]) for row in rows] == [("FULL_CLOSE", "LONG", "0.015")]


# ------------------------------------------------------------------ pending protection

def pending_setup(tmp_path, *, entries=("80000.00",)):
    book = Book()
    book.orders = [{**LIMIT_NEW, "orderId": 7001 + i, "clientOrderId": f"usbm-limit-{i}",
                    "price": price} for i, price in enumerate(entries)]
    live, fake, _ = build(tmp_path, book=book)
    live.resting.attach_pending_store(tmp_path / "pending.json")
    return live, fake, book


@pytest.mark.parametrize("kind,price", [("STOP_LOSS", "80000.00"), ("STOP_LOSS", "80500.00"),
                                        ("TAKE_PROFIT", "80000.00"), ("TAKE_PROFIT", "79000.00")])
def test_a_pending_trigger_on_the_wrong_side_of_an_entry_is_refused(tmp_path, kind, price) -> None:
    live, _, _ = pending_setup(tmp_path)
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_protection(kind=kind, side="LONG", price=price)
    assert caught.value.code == "PENDING_TRIGGER_CROSSES_ENTRY"
    assert live.resting.pending == {}


def test_a_pending_stop_must_clear_every_entry_and_a_take_profit_may_sit_below_the_mark(tmp_path) -> None:
    live, _, _ = pending_setup(tmp_path, entries=("80000.00", "79000.00"))
    with pytest.raises(OrderRefused):
        live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79500.00")
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="78500.00")
    # 81,000 is below the mark (83,500) but above both entries: valid for a position not open yet.
    live.resting.place_protection(kind="TAKE_PROFIT", side="LONG", price="81000.00")
    assert sorted(live.resting.pending) == ["STOP_LOSS", "TAKE_PROFIT"]


def test_registering_a_pending_stop_needs_the_arm(tmp_path) -> None:
    live, _, _ = pending_setup(tmp_path)
    live.client.trading_enabled = False
    with pytest.raises(OrderRefused) as caught:
        live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    assert caught.value.code == "LIVE_TRADING_DISABLED"
    assert live.resting.pending == {}


def test_the_fill_places_the_pending_stop_as_close_all_even_after_the_arm_expired(tmp_path) -> None:
    live, fake, book = pending_setup(tmp_path)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    live.resting.reconcile()
    live.client.trading_enabled = False              # the arm session ran out before the fill
    book.orders = []
    book.queried["order"] = {**LIMIT_NEW, "status": "FILLED", "executedQty": "0.015"}
    fake.position_rows = POSITION_RISK_LONG
    live.resting.reconcile()
    (params,) = sent(fake, "POST", "/fapi/v1/algoOrder")
    assert (params["type"], params["side"], params["closePosition"]) == ("STOP_MARKET", "SELL", "true")
    assert params["triggerPrice"] == "79000.00" and params["workingType"] == "MARK_PRICE"
    assert "quantity" not in params and "reduceOnly" not in params
    assert params["clientAlgoId"].startswith("usbm-stoploss-")
    assert live.resting.pending == {}
    assert '"pending": {}' in (tmp_path / "pending.json").read_text(encoding="utf-8")


def test_the_pending_stop_needs_the_deployment_flag_and_stays_pending_on_failure(tmp_path) -> None:
    live, fake, book = pending_setup(tmp_path)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    from dataclasses import replace
    live.router.config = replace(live.router.config, trading_enabled=False)
    book.orders = []
    fake.position_rows = POSITION_RISK_LONG
    live.resting.reconcile()
    assert sent(fake, "POST", "/fapi/v1/algoOrder") == []
    assert live.resting.pending["STOP_LOSS"]["last_error"]


def test_an_exchange_refusal_keeps_it_pending_and_the_next_pass_retries(tmp_path) -> None:
    live, fake, book = pending_setup(tmp_path)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    book.orders = []
    fake.position_rows = POSITION_RISK_LONG
    fake.fail_once("POST", "/fapi/v1/algoOrder", 400, -1001, "Internal error")
    live.resting.reconcile()
    assert "STOP_LOSS" in live.resting.pending and live.resting.pending["STOP_LOSS"]["last_error"]
    assert len(sent(fake, "POST", "/fapi/v1/algoOrder")) == 1
    live.resting.reconcile()                          # the next watch pass
    assert len(sent(fake, "POST", "/fapi/v1/algoOrder")) == 2
    assert live.resting.pending == {}


def test_a_mark_already_through_the_stop_at_the_fill_closes_at_market(tmp_path) -> None:
    live, fake, book = pending_setup(tmp_path)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    book.orders = []
    fake.position_rows = [{**POSITION_RISK_LONG[0], "markPrice": "78500.00"}]
    live.resting.reconcile()
    assert sent(fake, "POST", "/fapi/v1/algoOrder") == []
    (close,) = sent(fake, "POST", "/fapi/v1/order")
    assert (close["type"], close["side"], close["reduceOnly"]) == ("MARKET", "SELL", "true")
    assert live.resting.pending == {}


def test_entries_gone_while_flat_drop_the_pending_stop(tmp_path) -> None:
    live, fake, book = pending_setup(tmp_path)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    book.orders = []                                  # cancelled in the app, never filled
    live.resting.reconcile()
    assert live.resting.pending == {}
    assert sent(fake, "POST", "/fapi/v1/algoOrder") == []


def test_a_pending_stop_can_be_cancelled_and_survives_a_restart(tmp_path) -> None:
    live, _, book = pending_setup(tmp_path)
    live.resting.place_protection(kind="STOP_LOSS", side="LONG", price="79000.00")
    again, _, _ = build(tmp_path, book=book)
    again.resting.attach_pending_store(tmp_path / "pending.json")
    assert again.resting.pending["STOP_LOSS"]["price"] == "79000.00"
    again.resting.cancel(source="PENDING", order_id="STOP_LOSS")
    assert again.resting.pending == {}
    third, _, _ = build(tmp_path, book=book)
    third.resting.attach_pending_store(tmp_path / "pending.json")
    assert third.resting.pending == {}


def test_the_protection_permission_accepts_only_close_all_of_our_own(tmp_path) -> None:
    live, _, _ = build(tmp_path, armed=False)
    base = {"algoType": "CONDITIONAL", "symbol": SYMBOL, "side": "SELL", "type": "STOP_MARKET",
            "triggerPrice": "79000.00", "closePosition": "true", "clientAlgoId": "usbm-stoploss-1"}
    for bad in ({**base, "closePosition": "false"}, {**base, "clientAlgoId": "web_1"},
                {**base, "quantity": "0.01"}, {**base, "reduceOnly": "true"},
                {**base, "type": "STOP"}):
        with pytest.raises(TradingDisabled):
            live.client.call_protection("new_algo_order", bad)
    with pytest.raises(TradingDisabled):
        live.client.call_protection("new_order", {**base, "type": "MARKET"})
    live.client.call_protection("new_algo_order", base)


# ------------------------------------------------------------------ routes

@pytest.fixture
def api(monkeypatch, tmp_path: Path):
    from fastapi.testclient import TestClient
    from app.crypto.terminal import live_routes
    from app.crypto.terminal.api import app

    live, fake, book = build(tmp_path, flat=False)
    monkeypatch.setattr(live_routes.live_runtime, "adapter", live)
    monkeypatch.setattr(live_routes.live_runtime, "config", live.config)
    monkeypatch.setattr(live_routes.live_runtime, "error", None)
    monkeypatch.setattr(live_routes.live_runtime, "start_resting_watch", lambda *a, **k: None)
    return TestClient(app), live, fake, book


def test_the_routes_list_place_and_cancel(api) -> None:
    client, live, fake, book = api
    placed = client.post("/api/crypto/binance/resting",
                         json={"kind": "STOP_LOSS", "side": "LONG", "price": "80000.00", "symbol": SYMBOL})
    assert placed.status_code == 200, placed.text
    book.algos = [dict(ALGO_NEW)]
    listed = client.get("/api/crypto/binance/resting", params={"symbol": SYMBOL}).json()
    assert [(row["kind"], row["side"], row["ours"]) for row in listed["orders"]] == [("STOP_LOSS", "LONG", True)]
    cancelled = client.post("/api/crypto/binance/resting/cancel",
                            json={"source": "ALGO", "order_id": "9001", "symbol": SYMBOL})
    assert cancelled.status_code == 200, cancelled.text
    assert sent(fake, "DELETE", "/fapi/v1/algoOrder")[0]["algoId"] == "9001"


def test_a_route_refusal_and_an_exchange_refusal_keep_their_codes(api) -> None:
    client, _, fake, _ = api
    refused = client.post("/api/crypto/binance/resting",
                          json={"kind": "STOP_LOSS", "side": "LONG", "price": "84000.00"})
    assert refused.status_code == 409 and refused.json()["error"]["code"] == "WOULD_TRIGGER_NOW"
    fake.fail("POST", "/fapi/v1/algoOrder", 400, -2021, "Order would immediately trigger.")
    refused = client.post("/api/crypto/binance/resting",
                          json={"kind": "STOP_LOSS", "side": "LONG", "price": "80000.00"})
    assert refused.status_code == 409 and refused.json()["error"]["code"] == "WOULD_TRIGGER_NOW"
    missing = client.post("/api/crypto/binance/resting",
                          json={"kind": "LIMIT", "side": "LONG", "price": "80000.00"})
    assert missing.status_code == 400
