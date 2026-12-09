"""Resting orders on the real Binance account: limit entries, and a take profit and a stop loss
that close the whole position on the mark price.

Same plan as the paper twin (`paper.resting`), sent to Binance:

* **Limit entry** - `POST /fapi/v1/order`, `type=LIMIT`, `timeInForce=GTX` (post-only). A price
  through the book is refused here before anything is sent; if the book moved in between,
  Binance answers `EXPIRED` instead of filling, and that is reported as the same refusal. Several
  can rest, which is how a 68K / 72K split is entered.
* **Take profit / stop loss** - `POST /fapi/v1/algoOrder`, `algoType=CONDITIONAL`,
  `TAKE_PROFIT_MARKET` / `STOP_MARKET`, `workingType=MARK_PRICE`, `closePosition=true`. Since
  2025-12-09 Binance refuses conditional types on `/fapi/v1/order` (`-4120
  STOP_ORDER_SWITCH_ALGO`, change log 2025-11-06), so they go to the algo service. Close-all
  rather than a quantity, because a quantity is wrong the moment a second limit fills, and
  close-all can only ever close: Binance forbids `reduceOnly` beside it because it already is.
  One of each; a new one is placed first and the old one cancelled after, so there is never a
  moment with no stop.

When the position goes from open to flat, every resting order this terminal placed on the
symbol is cancelled, the paper rule. A close-all stop left behind would close the next position
the operator opens, and an entry left over from a finished plan would open one. That cleanup is
the only write that does not need the arm session: it can only cancel, only orders whose client
id carries this terminal's prefix, and only while the symbol is flat (`rest.call_cleanup`). The
deployment flag still has to be on.

A take profit / stop loss asked for while the symbol is still flat cannot be sent: Binance
accepts a close-all conditional only beside an open position (`-4509`, "TIF GTE can only be
used with open positions", measured on the live account 2026-12-09), and the order API has no
"attach to this entry" form the way the web order ticket does. So it is registered here as a
*pending* protection, persisted beside the mirror, and placed by `reconcile` the moment a
position on that side exists. The watch loop is woken by the user-data stream, so the gap after
a fill is the stream's latency plus one REST round trip. The trigger is checked against the
entries it protects rather than the current mark: a long's take profit at 46,000 is valid for an
entry at 44,000 even with the mark at 47,500 now. That placement uses its own narrow permission
(`rest.call_protection`, close-all only), so it does not depend on the arm session still being
alive when the fill happens.

Fills of a resting order happen while nobody is pressing anything, so `reconcile` notices an
order this terminal was tracking leave the open lists, reads what it did, and writes the same
`LIVE_ORDER_INTENT`/`LIVE_ORDER_RESULT` pair a market order leaves. The chart markers and the
current-position filter are built from those pairs. Parameter names were checked against
Binance's own connector (`binance-connector-python`, derivatives_trading_usds_futures
`trade_api.py`) on 2026-11-17, because the docs page truncates before these sections.
"""
from __future__ import annotations

import json
import os
import threading
import time
from pathlib import Path
from decimal import Decimal, InvalidOperation
from typing import TYPE_CHECKING, Any

from .mirror import LiveEvent
from .models import LONG, SHORT
from .orders import (ACCOUNT_NOT_READY, CLIENT_ORDER_PREFIX, LIVE_TRADING_DISABLED,
                     REVERSE_NOT_ALLOWED, OrderRefused)
from .rest import BinanceError

if TYPE_CHECKING:  # pragma: no cover
    from .adapter import BinanceLiveAdapter

LIMIT = "LIMIT"
TAKE_PROFIT = "TAKE_PROFIT"
STOP_LOSS = "STOP_LOSS"
OTHER = "OTHER"
SOURCE_ORDER = "ORDER"
SOURCE_ALGO = "ALGO"
#: A take profit / stop loss registered while flat, waiting for its entry to fill.
SOURCE_PENDING = "PENDING"
MAX_RESTING_ENTRIES = 10
ALGO_TYPE = {TAKE_PROFIT: "TAKE_PROFIT_MARKET", STOP_LOSS: "STOP_MARKET"}
KIND_OF_ALGO = {value: key for key, value in ALGO_TYPE.items()}
#: Client ids this module writes. Under the router's `usbm` prefix, so the existing execution and
#: performance code still recognises every one as this terminal's.
PREFIX = f"{CLIENT_ORDER_PREFIX}-"


def _dec(value: Any) -> Decimal | None:
    if value in (None, ""):
        return None
    try:
        parsed = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return parsed if parsed.is_finite() else None


def _client_id(kind: str, ts_ms: int | None = None) -> str:
    stamp = int(time.time() * 1000) if ts_ms is None else ts_ms
    return f"{PREFIX}{kind.lower().replace('_', '')}-{stamp}"[:36]


def ours(client_id: Any) -> bool:
    return isinstance(client_id, str) and client_id.startswith(PREFIX)


def protection_hit(kind: str, side: str, trigger: Decimal, mark: Decimal) -> bool:
    """Binance's trigger rule for a close-all order on the mark. LONG is closed by a SELL: take
    profit at mark >= trigger, stop at mark <= trigger. SHORT is the mirror."""
    if side == LONG:
        return mark >= trigger if kind == TAKE_PROFIT else mark <= trigger
    return mark <= trigger if kind == TAKE_PROFIT else mark >= trigger


def normalise_order(row: dict[str, Any]) -> dict[str, Any]:
    """One `GET /fapi/v1/openOrders` row as the screen shows it."""
    order_side = str(row.get("side") or "")
    reduce = bool(row.get("reduceOnly")) or bool(row.get("closePosition"))
    kind = LIMIT if row.get("type") == LIMIT and not reduce else OTHER
    side = (LONG if order_side == "BUY" else SHORT) if not reduce else (
        SHORT if order_side == "BUY" else LONG)
    return {"source": SOURCE_ORDER, "id": str(row.get("orderId")),
            "client_id": row.get("clientOrderId"), "ours": ours(row.get("clientOrderId")),
            "kind": kind, "type": row.get("type"), "side": side, "order_side": order_side,
            "price": _dec(row.get("price")), "qty": _dec(row.get("origQty")),
            "executed_qty": _dec(row.get("executedQty")), "status": row.get("status"),
            "close_position": bool(row.get("closePosition")),
            "created_ms": row.get("time") or row.get("updateTime")}


def normalise_algo(row: dict[str, Any]) -> dict[str, Any]:
    """One `GET /fapi/v1/openAlgoOrders` row. A close order's side is the position it closes."""
    order_side = str(row.get("side") or "")
    return {"source": SOURCE_ALGO, "id": str(row.get("algoId")),
            "client_id": row.get("clientAlgoId"), "ours": ours(row.get("clientAlgoId")),
            "kind": KIND_OF_ALGO.get(str(row.get("orderType")), OTHER),
            "type": row.get("orderType"), "side": SHORT if order_side == "BUY" else LONG,
            "order_side": order_side, "price": _dec(row.get("triggerPrice")),
            "qty": _dec(row.get("quantity")), "executed_qty": None,
            "status": row.get("algoStatus"), "close_position": bool(row.get("closePosition")),
            "working_type": row.get("workingType"), "created_ms": row.get("createTime")}


class LiveResting:
    """The resting orders of one adapter's symbol. Built by the adapter, one per symbol."""

    def __init__(self, adapter: "BinanceLiveAdapter") -> None:
        self.adapter = adapter
        #: client id -> the row last seen open. What `reconcile` compares against to notice a fill.
        self.tracked: dict[str, dict[str, Any]] = {}
        #: Whether the position was open at the last reconcile; None until the first one.
        self.was_open: bool | None = None
        self.last_cleanup: dict[str, Any] | None = None
        #: kind -> {"kind", "side", "price", "registered_ms", "last_error"}. Survives a restart
        #: through `pending_path`; empty and unsaved until a store is attached.
        self.pending: dict[str, dict[str, Any]] = {}
        self.pending_path: Path | None = None
        self._lock = threading.RLock()

    # ------------------------------------------------------------------ pending store

    def attach_pending_store(self, path: Path) -> None:
        """Load what a previous process registered. A file that cannot be read is reported
        and left in place rather than overwritten, so nothing registered is silently lost."""
        with self._lock:
            self.pending_path = path
            if not path.exists():
                return
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                items = data.get("pending") if isinstance(data, dict) else None
                if data.get("symbol") != self.symbol or not isinstance(items, dict):
                    raise ValueError("pending store does not match this symbol")
                self.pending = {kind: dict(item) for kind, item in items.items()
                                if kind in ALGO_TYPE and isinstance(item, dict)}
            except (OSError, ValueError, AttributeError) as exc:
                self._record(LiveEvent.RECONCILE, reason="PENDING_STORE_UNREADABLE",
                             error=type(exc).__name__)

    def _save_pending(self) -> None:
        if self.pending_path is None:
            return
        self.pending_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.pending_path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"symbol": self.symbol, "pending": self.pending},
                                  ensure_ascii=False, sort_keys=True), encoding="utf-8")
        os.replace(tmp, self.pending_path)

    def pending_rows(self) -> list[dict[str, Any]]:
        return [{"source": SOURCE_PENDING, "id": kind, "client_id": None, "ours": True,
                 "kind": kind, "type": ALGO_TYPE[kind], "side": item["side"],
                 "order_side": "SELL" if item["side"] == LONG else "BUY",
                 "price": _dec(item["price"]), "qty": None, "executed_qty": None,
                 "status": "PENDING", "close_position": True, "pending": True,
                 "last_error": item.get("last_error"), "created_ms": item.get("registered_ms")}
                for kind, item in sorted(self.pending.items())]

    def _drop_pending(self, kind: str, reason: str) -> None:
        item = self.pending.pop(kind, None)
        if item is None:
            return
        self._save_pending()
        self._record(LiveEvent.RECONCILE, reason=f"PENDING_DROPPED_{reason}", kind=kind,
                     side=item.get("side"), trigger_price=item.get("price"))

    def _sync_pending(self, rows: list[dict[str, Any]], position: Any) -> None:
        """Place what is pending once its position exists; forget it once nothing is left that
        could fill it. Failures stay pending and are retried on the next pass."""
        for kind, item in list(self.pending.items()):
            side = item["side"]
            if position.is_flat:
                if not any(row["ours"] and row["kind"] == LIMIT and row["side"] == side
                           for row in rows):
                    self._drop_pending(kind, "ENTRIES_GONE")
                continue
            if position.side != side:
                self._drop_pending(kind, "SIDE_CHANGED")
                continue
            if any(row["ours"] and row["source"] == SOURCE_ALGO and row["kind"] == kind
                   for row in rows):
                # One placed by hand after the fill wins; the pending one would replace it.
                self._drop_pending(kind, "ALREADY_PLACED")
                continue
            try:
                self._activate(kind, item, position)
            except Exception as exc:  # noqa: BLE001 - kept pending, shown on screen, retried
                message = getattr(exc, "message", None) or str(exc) or type(exc).__name__
                if item.get("last_error") != message:
                    item["last_error"] = message
                    self._save_pending()
                    self._record(LiveEvent.ORDER_REFUSED, stage="PENDING_ACTIVATE", kind=kind,
                                 code=str(getattr(exc, "code", None) or type(exc).__name__),
                                 message=message)

    def _activate(self, kind: str, item: dict[str, Any], position: Any) -> None:
        side = item["side"]
        trigger = _dec(item["price"])
        assert trigger is not None
        router = self.adapter.router
        mark = position.mark_price
        if mark is not None and protection_hit(kind, side, trigger, mark):
            # The mark is already past the trigger: Binance would refuse a conditional that
            # fires at once, and leaving the position unprotected is the worse outcome. Close
            # it the way the trigger would have, through the close-only permission.
            plan = self.adapter.plan_order("", "CLOSE")
            response = router.submit_close_only(plan)
            self.pending.pop(kind, None)
            self._save_pending()
            self._record(LiveEvent.RECONCILE, reason="PENDING_TRIGGER_ALREADY_HIT_CLOSED",
                         kind=kind, side=side, trigger_price=trigger, mark=mark,
                         client_order_id=plan.client_order_id, response=response)
            return
        client_id = _client_id(kind)
        params = {"algoType": "CONDITIONAL", "symbol": self.symbol,
                  "side": "SELL" if side == LONG else "BUY", "type": ALGO_TYPE[kind],
                  "triggerPrice": format(trigger, "f"), "workingType": "MARK_PRICE",
                  "closePosition": "true", "clientAlgoId": client_id,
                  "recvWindow": self.adapter.config.recv_window_ms}
        self._record(LiveEvent.ORDER_INTENT, stage="PENDING_ACTIVATE", kind=kind, side=side,
                     trigger_price=trigger, client_order_id=client_id)
        response = router.place_pending_protection(params, side=side)
        self.tracked[client_id] = normalise_algo({**(response if isinstance(response, dict) else {}),
                                                  "symbol": self.symbol})
        self.pending.pop(kind, None)
        self._save_pending()

    # ------------------------------------------------------------------ plumbing

    @property
    def symbol(self) -> str:
        return self.adapter.config.symbol

    def _record(self, event: str, **payload: Any) -> None:
        if self.adapter.mirror is not None:
            self.adapter.mirror.append(event, **{"symbol": self.symbol, **payload})

    def _refuse(self, code: str, message: str, **payload: Any) -> None:
        self._record(LiveEvent.ORDER_REFUSED, stage="RESTING", code=code, message=message, **payload)
        raise OrderRefused(code, message)

    def _gate(self, **payload: Any) -> None:
        router = self.adapter.router
        if not router.armed:
            self._refuse(LIVE_TRADING_DISABLED, router._locked_message(), **payload)

    def _ready_snapshot(self, symbol: str | None) -> Any:
        state = self.adapter.snapshot(force=True)
        if not state.ready:
            self._refuse(ACCOUNT_NOT_READY, state.blockers[0].message if state.blockers
                         else "Binance 계좌를 읽지 못했습니다.")
        if state.filters is None or state.book is None or state.position is None or state.mark is None:
            self._refuse(ACCOUNT_NOT_READY, "Binance 계좌 스냅샷이 완성되지 않았습니다.")
        self.adapter.router._agree_on_symbol(symbol, state, state.position)
        return state

    def open_rows(self) -> list[dict[str, Any]]:
        """Both open lists for this symbol, read now. A failed read raises."""
        client = self.adapter.client
        orders = client.call("open_orders", {"symbol": self.symbol})
        algos = client.call("open_algo_orders", {"symbol": self.symbol})
        if not isinstance(orders, list) or not isinstance(algos, list):
            raise BinanceError(status=0, code=None,
                               message="openOrders/openAlgoOrders response shape changed")
        rows = [normalise_order(row) for row in orders if isinstance(row, dict)
                and row.get("symbol") in (None, self.symbol)]
        rows += [normalise_algo(row) for row in algos if isinstance(row, dict)
                 and row.get("symbol") in (None, self.symbol)]
        return rows

    # ------------------------------------------------------------------ reads

    def view(self) -> dict[str, Any]:
        rows = self.reconcile() + self.pending_rows()
        return {"symbol": self.symbol, "orders": rows,
                "ours": sum(1 for row in rows if row["ours"]),
                "others": sum(1 for row in rows if not row["ours"]),
                "last_cleanup": self.last_cleanup, "read_at_ms": int(time.time() * 1000)}

    def reconcile(self) -> list[dict[str, Any]]:
        """Read the open lists and the position; record fills of tracked orders that left the
        list; cancel what this terminal left resting when the position has just gone flat."""
        with self._lock:
            rows = self.open_rows()
            position = self.adapter.reader.position()
            open_now = not position.is_flat
            seen = {row["client_id"]: row for row in rows if row["ours"]}
            for client_id, row in list(self.tracked.items()):
                if client_id not in seen:
                    self.tracked.pop(client_id, None)
                    try:
                        self._record_outcome(row, position)
                    except Exception as exc:  # noqa: BLE001 - an audit read must not stop reconcile
                        self._record(LiveEvent.RECONCILE, reason="RESTING_OUTCOME_UNREAD",
                                     client_order_id=client_id, error=type(exc).__name__)
            self.tracked.update(seen)
            if self.was_open and not open_now and (seen or self.pending):
                rows = self._cleanup(rows, position)
            if self.pending:
                before = dict(self.pending)
                self._sync_pending(rows, position)
                if open_now and self.pending != before:
                    rows = self.open_rows()  # show what was just placed on this read
            self.was_open = open_now
            return rows

    def _record_outcome(self, row: dict[str, Any], position: Any) -> None:
        """A tracked order is no longer open: filled, cancelled, or expired. Only a fill leaves a
        trace here, as the plan/result pair the execution builder already reads."""
        reader = self.adapter.reader
        if row["source"] == SOURCE_ORDER:
            answer = reader.order(int(row["id"]))
            executed = _dec(answer.get("executedQty")) or Decimal(0)
            if executed <= 0:
                return
            held_after = position.qty if not position.is_flat and position.side == row["side"] else Decimal(0)
            plan = {"symbol": self.symbol, "intent": "OPEN", "side": row["side"],
                    "order_side": row["order_side"], "qty": executed, "type": LIMIT,
                    "price": row["price"], "client_order_id": row["client_id"],
                    "position_qty_at_plan": max(held_after - executed, Decimal(0)),
                    "leverage": self._leverage()}
        else:
            algo = self.adapter.client.call("query_algo_order", {"algoId": int(row["id"])})
            actual = (algo or {}).get("actualOrderId") if isinstance(algo, dict) else None
            if actual in (None, ""):
                return
            answer = reader.order(int(actual))
            executed = _dec(answer.get("executedQty")) or Decimal(0)
            if executed <= 0:
                return
            plan = {"symbol": self.symbol, "intent": "CLOSE", "side": row["side"],
                    "order_side": row["order_side"], "qty": executed, "type": row["type"],
                    "price": row["price"], "client_order_id": row["client_id"],
                    "position_qty_at_plan": executed, "leverage": self._leverage(),
                    "kind": row["kind"]}
        self._record(LiveEvent.ORDER_INTENT, stage="SUBMIT", resting_fill=True, **plan)
        self._record(LiveEvent.ORDER_RESULT, client_order_id=row["client_id"],
                     resting_fill=True, response=answer)

    def _leverage(self) -> Decimal | None:
        snapshot = self.adapter._snapshot
        config = getattr(snapshot, "symbol_config", None) if snapshot is not None else None
        return getattr(config, "leverage", None)

    def _cleanup(self, rows: list[dict[str, Any]], position: Any) -> list[dict[str, Any]]:
        """The position just went flat. Cancel this terminal's resting orders on the symbol."""
        cancelled, failed = [], []
        for row in [row for row in rows if row["ours"]]:
            try:
                self.adapter.router.cancel_resting_cleanup(row, flat=position.is_flat)
                cancelled.append(row["client_id"])
                self.tracked.pop(row["client_id"], None)
            except Exception as exc:  # noqa: BLE001 - reported on screen, never swallowed
                failed.append({"client_id": row["client_id"],
                               "error": getattr(exc, "message", None) or type(exc).__name__})
        for kind in list(self.pending):
            self._drop_pending(kind, "POSITION_CLOSED")
        self.last_cleanup = {"at_ms": int(time.time() * 1000), "cancelled": cancelled,
                             "failed": failed}
        self._record(LiveEvent.RECONCILE, reason="RESTING_CLEANUP_POSITION_CLOSED",
                     cancelled=cancelled, failed=failed)
        return [row for row in rows if row["client_id"] not in cancelled]

    # ------------------------------------------------------------------ writes

    def place_limit(self, *, side: str, price: str, qty: str,
                    symbol: str | None = None) -> dict[str, Any]:
        side = side.upper()
        request = {"kind": LIMIT, "side": side, "price": price, "qty": qty}
        self._record(LiveEvent.ORDER_INTENT, stage="RESTING_PLAN", **request)
        with self._lock:
            limit_price, size = _dec(price), _dec(qty)
            if side not in (LONG, SHORT):
                self._refuse("UNKNOWN_SIDE", f"side must be LONG or SHORT, got {side!r}")
            if limit_price is None or size is None:
                self._refuse("INVALID_REQUEST", "가격과 수량은 숫자여야 합니다.")
            assert limit_price is not None and size is not None
            state = self._ready_snapshot(symbol)
            filters, book, position = state.filters, state.book, state.position
            if not position.is_flat and position.side != side:
                self._refuse(REVERSE_NOT_ALLOWED,
                             f"{position.side} 포지션이 있어 {side} 지정가 진입은 걸 수 없습니다. "
                             "줄이거나 청산은 시장가로 하세요.")
            rows = self.open_rows()
            mine = [row for row in rows if row["ours"]]
            other = next((row for row in mine if row["side"] != side), None)
            if other is not None:
                self._refuse("SIDE_CONFLICT",
                             f"{other['side']} 쪽 예약 주문이 걸려 있습니다. 한 번에 한 방향만 걸 수 있습니다.")
            if sum(1 for row in mine if row["kind"] == LIMIT) >= MAX_RESTING_ENTRIES:
                self._refuse("TOO_MANY_RESTING", f"지정가 진입은 최대 {MAX_RESTING_ENTRIES}개까지 걸 수 있습니다.")
            if limit_price <= 0 or (limit_price % filters.price_tick) != 0:
                self._refuse("PRICE_OFF_GRID", f"가격은 {filters.price_tick} 단위여야 합니다.")
            if size <= 0 or size < filters.min_qty:
                self._refuse("QTY_BELOW_MINIMUM", f"수량은 최소 {filters.min_qty} 이상이어야 합니다.")
            if size > filters.max_qty:
                self._refuse("QTY_ABOVE_MAXIMUM", f"수량은 최대 {filters.max_qty}까지입니다.")
            if (size % filters.qty_step) != 0 or -size.as_tuple().exponent > filters.quantity_precision:
                self._refuse("QTY_OFF_GRID", f"수량은 {filters.qty_step} 단위여야 합니다.")
            notional = size * limit_price
            if notional < filters.min_notional:
                self._refuse("NOTIONAL_BELOW_MINIMUM",
                             f"주문 금액 {notional} USDT가 최소 {filters.min_notional} USDT보다 작습니다.")
            if ((side == LONG and limit_price >= book.best_ask)
                    or (side == SHORT and limit_price <= book.best_bid)):
                self._refuse("WOULD_FILL_NOW",
                             "현재가를 넘어선 가격이라 바로 체결됩니다. 예약 진입은 현재가보다 "
                             + ("낮게" if side == LONG else "높게") + " 걸어 주세요.")
            leverage = self._leverage()
            if leverage is not None and state.balance is not None and leverage > 0:
                required = notional / Decimal(str(leverage))
                if required > state.balance.available_balance:
                    self._refuse("INSUFFICIENT_MARGIN",
                                 f"필요 증거금 약 {required:.2f} USDT가 사용 가능 잔고 "
                                 f"{state.balance.available_balance:.2f} USDT보다 큽니다.")
            if state.brackets is not None and leverage is not None:
                pending = sum(((row["qty"] or Decimal(0)) * (row["price"] or Decimal(0))
                               for row in mine if row["kind"] == LIMIT), Decimal(0))
                total = position.qty * limit_price + pending + notional
                cap = state.brackets.max_notional_at(Decimal(str(leverage)))
                if total > cap:
                    self._refuse("LEVERAGE_TIER_EXCEEDED",
                                 f"보유와 예약을 합친 {total:.0f} USDT가 {leverage}x 한도 {cap:.0f} USDT를 넘습니다.")
            client_id = _client_id(LIMIT)
            plan = {"symbol": self.symbol, "intent": "OPEN", "side": side,
                    "order_side": "BUY" if side == LONG else "SELL", "qty": size,
                    "price": limit_price, "type": LIMIT, "time_in_force": "GTX",
                    "client_order_id": client_id, "position_qty_at_plan": position.qty,
                    "leverage": leverage, "reduce_only": False}
            self._record(LiveEvent.ORDER_INTENT, stage="SUBMIT", **plan)
            self._gate(client_order_id=client_id)
            params = {"symbol": self.symbol, "side": plan["order_side"], "type": LIMIT,
                      "timeInForce": "GTX", "quantity": format(size, "f"),
                      "price": format(limit_price, "f"), "newClientOrderId": client_id,
                      "newOrderRespType": "RESULT",
                      "recvWindow": self.adapter.config.recv_window_ms}
            response = self._send("new_order", params, client_id)
            if str(response.get("status")) == "EXPIRED":
                self._refuse("WOULD_FILL_NOW", "주문 순간 가격이 움직여 바로 체결될 가격이 됐습니다. "
                             "Binance가 주문을 취소했습니다(체결 없음).", client_order_id=client_id)
            self.tracked[client_id] = normalise_order({**response, "symbol": self.symbol})
            self.was_open = not position.is_flat
            return {"plan": plan, "response": response}

    def place_protection(self, *, kind: str, side: str, price: str,
                         symbol: str | None = None) -> dict[str, Any]:
        kind, side = kind.upper(), side.upper()
        self._record(LiveEvent.ORDER_INTENT, stage="RESTING_PLAN", kind=kind, side=side, price=price)
        with self._lock:
            trigger = _dec(price)
            if kind not in ALGO_TYPE:
                self._refuse("UNKNOWN_KIND", f"kind must be TAKE_PROFIT or STOP_LOSS, got {kind!r}")
            if side not in (LONG, SHORT):
                self._refuse("UNKNOWN_SIDE", f"side must be LONG or SHORT, got {side!r}")
            if trigger is None:
                self._refuse("INVALID_REQUEST", "가격은 숫자여야 합니다.")
            assert trigger is not None
            state = self._ready_snapshot(symbol)
            position, filters, mark = state.position, state.filters, state.mark.mark_price
            rows = self.open_rows()
            mine = [row for row in rows if row["ours"]]
            entries = [row["price"] for row in mine
                       if row["kind"] == LIMIT and row["side"] == side and row["price"] is not None]
            if position.is_flat:
                if not entries:
                    self._refuse("NOTHING_TO_PROTECT",
                                 f"{side} 포지션도, {side} 지정가 진입도 없어 걸 대상이 없습니다.")
            elif position.side != side:
                self._refuse("SIDE_CONFLICT", f"지금 포지션은 {position.side}입니다.")
            if trigger <= 0 or (trigger % filters.price_tick) != 0:
                self._refuse("PRICE_OFF_GRID", f"가격은 {filters.price_tick} 단위여야 합니다.")
            if position.is_flat:
                return self._register_pending(kind, side, trigger, entries)
            if protection_hit(kind, side, trigger, mark):
                name = "익절" if kind == TAKE_PROFIT else "손절"
                self._refuse("WOULD_TRIGGER_NOW",
                             f"마크 가격 {mark}에서 이미 닿는 {name} 가격입니다. 바로 청산되므로 걸지 않았습니다.")
            previous = [row for row in mine if row["source"] == SOURCE_ALGO and row["kind"] == kind]
            client_id = _client_id(kind)
            params = {"algoType": "CONDITIONAL", "symbol": self.symbol,
                      "side": "SELL" if side == LONG else "BUY", "type": ALGO_TYPE[kind],
                      "triggerPrice": format(trigger, "f"), "workingType": "MARK_PRICE",
                      "closePosition": "true", "clientAlgoId": client_id,
                      "recvWindow": self.adapter.config.recv_window_ms}
            self._record(LiveEvent.ORDER_INTENT, stage="ALGO", kind=kind, side=side,
                         trigger_price=trigger, client_order_id=client_id,
                         replaces=[row["client_id"] for row in previous])
            self._gate(client_order_id=client_id)
            response = self._send("new_algo_order", params, client_id)
            self.tracked[client_id] = normalise_algo({**response, "symbol": self.symbol})
            self.was_open = not position.is_flat
            replaced, replace_failed = [], []
            for row in previous:
                try:
                    self._cancel_row(row)
                    replaced.append(row["client_id"])
                except (BinanceError, OrderRefused) as exc:
                    replace_failed.append({"client_id": row["client_id"],
                                           "error": getattr(exc, "message", str(exc))})
            return {"response": response, "replaced": replaced, "replace_failed": replace_failed}

    def _register_pending(self, kind: str, side: str, trigger: Decimal,
                          entries: list[Decimal]) -> dict[str, Any]:
        """Flat, with entries resting on `side`: remember the trigger and place it on the fill.

        Checked against the entries rather than the mark, because the mark is not where the
        position will be opened. A long's stop must sit below every entry and its take profit
        above every entry, or the first fill would trigger it at once."""
        name = "익절" if kind == TAKE_PROFIT else "손절"
        low, high = min(entries), max(entries)
        below = (side == LONG) == (kind == STOP_LOSS)
        if below and trigger >= low:
            self._refuse("PENDING_TRIGGER_CROSSES_ENTRY",
                         f"{name} {trigger}은 지정가 진입 {low}보다 낮아야 합니다.")
        if not below and trigger <= high:
            self._refuse("PENDING_TRIGGER_CROSSES_ENTRY",
                         f"{name} {trigger}은 지정가 진입 {high}보다 높아야 합니다.")
        self._gate(kind=kind, pending=True)
        replaced = self.pending.get(kind)
        item = {"kind": kind, "side": side, "price": format(trigger, "f"),
                "registered_ms": int(time.time() * 1000), "last_error": None}
        self.pending[kind] = item
        self._save_pending()
        self._record(LiveEvent.ORDER_INTENT, stage="PENDING_REGISTERED", kind=kind, side=side,
                     trigger_price=trigger, replaces=replaced["price"] if replaced else None)
        return {"pending": next(row for row in self.pending_rows() if row["id"] == kind),
                "replaced": [replaced["price"]] if replaced else [], "replace_failed": []}

    def cancel(self, *, source: str, order_id: str, symbol: str | None = None) -> dict[str, Any]:
        with self._lock:
            if symbol not in (None, "") and str(symbol).upper() != self.symbol:
                self._refuse("SYMBOL_MISMATCH", "취소 요청의 심볼이 이 화면의 심볼과 다릅니다.")
            if source == SOURCE_PENDING:
                row = next((row for row in self.pending_rows() if row["id"] == str(order_id)), None)
                if row is None:
                    self._refuse("UNKNOWN_ORDER", "이미 걸렸거나 취소된 대기 주문입니다. 목록을 새로고침하세요.")
                self._gate(kind=order_id, pending=True)
                self.pending.pop(str(order_id), None)
                self._save_pending()
                self._record(LiveEvent.RECONCILE, reason="PENDING_CANCELLED", kind=order_id)
                return {"cancelled": row, "response": None}
            row = next((row for row in self.open_rows()
                        if row["source"] == source and row["id"] == str(order_id)), None)
            if row is None:
                self._refuse("UNKNOWN_ORDER", "이미 체결되었거나 취소된 주문입니다. 목록을 새로고침하세요.")
            assert row is not None
            if not row["ours"]:
                self._refuse("NOT_OURS", "이 화면에서 건 주문만 취소할 수 있습니다. Binance 앱에서 취소하세요.")
            self._gate(client_order_id=row["client_id"])
            response = self._cancel_row(row)
            self.tracked.pop(row["client_id"], None)
            return {"cancelled": row, "response": response}

    def _cancel_row(self, row: dict[str, Any]) -> Any:
        if row["source"] == SOURCE_ORDER:
            name, params = "cancel_order", {"symbol": self.symbol, "orderId": int(row["id"])}
        else:
            name, params = "cancel_algo_order", {"algoId": int(row["id"])}
        params["recvWindow"] = self.adapter.config.recv_window_ms
        return self._send(name, params, row["client_id"])

    def _send(self, name: str, params: dict[str, Any], client_id: str) -> Any:
        self._record(LiveEvent.ORDER_SENT, client_order_id=client_id, endpoint=name, params=params)
        try:
            response = self.adapter.client.call(name, params)
        except BinanceError as exc:
            self._record(LiveEvent.ORDER_REFUSED, stage="EXCHANGE", endpoint=name,
                         code=str(exc.code), message=exc.message, client_order_id=client_id)
            raise
        self._record(LiveEvent.ORDER_RESULT, client_order_id=client_id, endpoint=name,
                     response=response)
        return response if isinstance(response, dict) else {"response": response}


__all__ = ["LiveResting", "LIMIT", "TAKE_PROFIT", "STOP_LOSS", "SOURCE_ORDER", "SOURCE_ALGO",
           "SOURCE_PENDING",
           "normalise_order", "normalise_algo", "protection_hit", "ours"]
