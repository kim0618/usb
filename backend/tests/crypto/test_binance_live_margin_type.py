"""Switching a symbol between ISOLATED and CROSSED from the LIVE terminal.

`POST /fapi/v1/marginType` came off the deny list on 2026-12-09. What is defended here: the write
is gated by the same arm as an order, never leaves the process while a position or any regular or
algo order is open, treats Binance's "no need to change" as success, and the route reports what
Binance reads back rather than what was asked.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.crypto.live import endpoints, orders
from app.crypto.live.account import AccountReader
from app.crypto.live.adapter import BinanceLiveAdapter
from app.crypto.live.arm import CONFIRMATION, ArmSession
from app.crypto.live.mirror import LiveEvent, LiveMirror
from app.crypto.live.orders import LiveOrderRouter, OrderRefused
from app.crypto.live.rest import BinanceError
from app.crypto.terminal import live_routes
from app.crypto.terminal.server import app
from tests.crypto.binance_fixtures import (FakeBinance, POSITION_RISK_FLAT, SYMBOL, SYMBOL_CONFIG,
                                           make_client, make_config)

MARGIN = "/fapi/v1/marginType"


def flat_fake(**extra) -> FakeBinance:
    fake = FakeBinance()
    fake.position_rows = POSITION_RISK_FLAT
    fake.open_orders = []
    fake.algos = []
    fake.margin = "CROSSED"
    fake.routes[("GET", "/fapi/v1/openAlgoOrders")] = lambda: fake.algos
    fake.routes[("GET", "/fapi/v1/symbolConfig")] = lambda: [
        {**SYMBOL_CONFIG[0], "marginType": fake.margin}]

    def change():
        _, _, params = fake.calls[-1]
        fake.margin = params["marginType"]
        return {"code": 200, "msg": "success"}
    fake.routes[("POST", MARGIN)] = change
    for key, value in extra.items():
        setattr(fake, key, value)
    return fake


def router(fake: FakeBinance, *, armed: bool, tmp_path: Path):
    client, fake = make_client(fake, trading_enabled=armed)
    config = make_config(trading_enabled=armed)
    mirror = LiveMirror(path=tmp_path / "live" / "events.jsonl", account_fingerprint=config.fingerprint)
    return LiveOrderRouter(reader=AccountReader(client, config), client=client, config=config,
                           mirror=mirror), fake, mirror


def test_the_registry_holds_margin_type_as_a_trade_write_and_the_guard_lets_it_through() -> None:
    row = endpoints.resolve("set_margin_type")
    assert (row.method, row.path, row.security) == ("POST", MARGIN, endpoints.TRADE)
    endpoints.guard("POST", MARGIN)
    for still_denied in ("/fapi/v1/positionSide/dual", "/fapi/v1/positionMargin",
                         "/fapi/v1/multiAssetsMargin"):
        with pytest.raises(endpoints.EndpointForbidden):
            endpoints.guard("POST", still_denied)


def test_flat_and_empty_reaches_binance_with_the_symbol_and_the_mode(tmp_path: Path) -> None:
    route, fake, mirror = router(flat_fake(), armed=True, tmp_path=tmp_path)
    route.set_margin_type("isolated")
    method, path, params = fake.calls[-1]
    assert (method, path) == ("POST", MARGIN)
    assert params["symbol"] == SYMBOL and params["marginType"] == "ISOLATED"
    kinds = [row["event_type"] for row in mirror.events]
    assert LiveEvent.MARGIN_TYPE_INTENT in kinds and LiveEvent.MARGIN_TYPE_RESULT in kinds


def test_unarmed_is_refused_before_anything_is_sent(tmp_path: Path) -> None:
    route, fake, _ = router(flat_fake(), armed=False, tmp_path=tmp_path)
    with pytest.raises(OrderRefused) as caught:
        route.set_margin_type("ISOLATED")
    assert caught.value.code == orders.LIVE_TRADING_DISABLED
    assert fake.count(MARGIN) == 0


def test_an_unknown_mode_is_refused(tmp_path: Path) -> None:
    route, fake, _ = router(flat_fake(), armed=True, tmp_path=tmp_path)
    with pytest.raises(OrderRefused) as caught:
        route.set_margin_type("PORTFOLIO")
    assert caught.value.code == orders.UNSUPPORTED_MARGIN_TYPE
    assert fake.count(MARGIN) == 0


def test_an_open_position_is_refused_locally(tmp_path: Path) -> None:
    fake = flat_fake()
    from tests.crypto.binance_fixtures import POSITION_RISK_LONG
    fake.position_rows = POSITION_RISK_LONG
    route, fake, _ = router(fake, armed=True, tmp_path=tmp_path)
    with pytest.raises(OrderRefused) as caught:
        route.set_margin_type("ISOLATED")
    assert caught.value.code == orders.MARGIN_TYPE_POSITION_OPEN
    assert fake.count(MARGIN) == 0


@pytest.mark.parametrize("which", ["open_orders", "algos"])
def test_a_resting_order_of_either_kind_is_refused_locally(tmp_path: Path, which: str) -> None:
    fake = flat_fake()
    setattr(fake, which, [{"symbol": SYMBOL, "orderId": 1, "algoId": 1}])
    route, fake, _ = router(fake, armed=True, tmp_path=tmp_path)
    with pytest.raises(OrderRefused) as caught:
        route.set_margin_type("ISOLATED")
    assert caught.value.code == orders.MARGIN_TYPE_ORDERS_OPEN
    assert fake.count(MARGIN) == 0


def test_an_unreadable_order_list_refuses_rather_than_guesses(tmp_path: Path) -> None:
    fake = flat_fake()
    fake.fail("GET", "/fapi/v1/openAlgoOrders", 500, -1000, "boom")
    route, fake, _ = router(fake, armed=True, tmp_path=tmp_path)
    with pytest.raises(OrderRefused) as caught:
        route.set_margin_type("ISOLATED")
    assert caught.value.code == orders.MARGIN_TYPE_CHECK_FAILED
    assert fake.count(MARGIN) == 0


def test_no_need_to_change_is_success(tmp_path: Path) -> None:
    fake = flat_fake()
    fake.fail("POST", MARGIN, 400, -4046, "No need to change margin type.")
    route, _, _ = router(fake, armed=True, tmp_path=tmp_path)
    assert route.set_margin_type("CROSSED")["unchanged"] is True


@pytest.mark.parametrize("code,expected", [(-4047, orders.MARGIN_TYPE_ORDERS_OPEN),
                                           (-4048, orders.MARGIN_TYPE_POSITION_OPEN),
                                           (-4168, orders.MARGIN_TYPE_MULTI_ASSETS)])
def test_binance_refusals_become_the_same_named_reasons(tmp_path: Path, code, expected) -> None:
    fake = flat_fake()
    fake.fail("POST", MARGIN, 400, code, "refused")
    route, _, _ = router(fake, armed=True, tmp_path=tmp_path)
    with pytest.raises(OrderRefused) as caught:
        route.set_margin_type("ISOLATED")
    assert caught.value.code == expected


def test_any_other_binance_refusal_propagates(tmp_path: Path) -> None:
    fake = flat_fake()
    fake.fail("POST", MARGIN, 400, -1102, "bad param")
    route, _, mirror = router(fake, armed=True, tmp_path=tmp_path)
    with pytest.raises(BinanceError):
        route.set_margin_type("ISOLATED")
    refusal = next(r for r in mirror.events if r["event_type"] == LiveEvent.MARGIN_TYPE_REFUSED)
    assert refusal["stage"] == "EXCHANGE" and refusal["code"] == -1102


# ------------------------------------------------------------------ route

@pytest.fixture
def live(monkeypatch, tmp_path: Path):
    fake = flat_fake()
    client, fake = make_client(fake, trading_enabled=False)
    config = make_config(trading_enabled=True, client_armed=False)
    mirror = LiveMirror(path=tmp_path / "live" / "events.jsonl", account_fingerprint=config.fingerprint)
    adapter = BinanceLiveAdapter(config=config, client=client, mirror=mirror)
    session = ArmSession(client=client)
    monkeypatch.setattr(live_routes.live_runtime, "adapter", adapter)
    monkeypatch.setattr(live_routes.live_runtime, "config", config)
    monkeypatch.setattr(live_routes.live_runtime, "arm", session)
    monkeypatch.setattr(live_routes.live_runtime, "error", None)
    return TestClient(app), fake, session


def test_the_route_refuses_while_disarmed(live) -> None:
    client, fake, _ = live
    response = client.post("/api/crypto/binance/margin-type", json={"margin_type": "ISOLATED"})
    assert response.status_code == 409
    assert fake.count(MARGIN) == 0


def test_the_route_rejects_a_bad_value(live) -> None:
    client, fake, _ = live
    response = client.post("/api/crypto/binance/margin-type", json={"margin_type": "x"})
    assert response.status_code == 400
    assert fake.count(MARGIN) == 0


def test_the_route_changes_and_reports_the_read_back(live) -> None:
    client, fake, session = live
    session.arm(confirmation=CONFIRMATION, ttl_s=60)
    response = client.post("/api/crypto/binance/margin-type",
                           json={"margin_type": "ISOLATED", "symbol": SYMBOL})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["margin_type"] == "ISOLATED" and body["requested"] == "ISOLATED"
    assert fake.count(MARGIN) == 1


def test_the_route_names_the_open_order_reason(live) -> None:
    client, fake, session = live
    fake.algos = [{"symbol": SYMBOL, "algoId": 7}]
    session.arm(confirmation=CONFIRMATION, ttl_s=60)
    response = client.post("/api/crypto/binance/margin-type", json={"margin_type": "ISOLATED"})
    assert response.status_code == 409
    assert response.json()["error"]["code"] == orders.MARGIN_TYPE_ORDERS_OPEN
    assert fake.count(MARGIN) == 0
