"""Resting orders on the paper engine: limit entries waiting for a price, and a take profit and a
stop loss that close the whole position on the mark price.

They are the paper twin of what LIVE sends Binance (`live.resting`), so an operator can practise
the same plan without money behind it:

* **Limit entry** - a post-only limit. It is refused if it would fill the moment it is placed
  (a LONG at or above the best ask, a SHORT at or below the best bid), the way Binance refuses a
  GTX order that would take. It fills whole, at its own price, as a maker, on the first book
  that reaches it. Several can rest at once, which is how a 68K / 72K split is entered.
* **Take profit / stop loss** - one of each, for one side. They close the *whole* position when
  the mark price reaches the trigger (Binance's `closePosition=true` on `MARK_PRICE`), so they
  keep covering a position that grew when a second limit filled. The close is a market order
  and pays the book, like any market close.

When the position goes back to flat, every resting order is cancelled. A take profit that has
done its job must not stay behind to close the next position, and an entry left over from a
finished plan must not open a new one.

Determinism is the engine's: nothing here reads a clock. A resting order is placed by a tape
command and evaluated on tape market records, so a replay rebuilds the same fills.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:  # pragma: no cover
    from .book import Quote
    from .engine import PaperEngine

LIMIT = "LIMIT"
TAKE_PROFIT = "TAKE_PROFIT"
STOP_LOSS = "STOP_LOSS"
PROTECTION_KINDS = (TAKE_PROFIT, STOP_LOSS)
#: A plan is a few prices, not a grid. Past this the screen would stop being readable.
MAX_RESTING_ENTRIES = 10

EVENT_PLACED = "RESTING_PLACED"
EVENT_CANCELED = "RESTING_CANCELED"
EVENT_TRIGGERED = "RESTING_TRIGGERED"


@dataclass
class RestingOrder:
    order_id: str
    kind: str
    #: The position side the order belongs to: the side a limit opens, or the side a take profit
    #: or stop loss closes.
    side: str
    price: Decimal
    qty: Decimal | None
    created_ts_ms: int

    def view(self) -> dict[str, Any]:
        return {"order_id": self.order_id, "kind": self.kind, "side": self.side,
                "price": self.price, "qty": self.qty, "created_ts_ms": self.created_ts_ms}

    @classmethod
    def load(cls, payload: dict[str, Any]) -> "RestingOrder":
        return cls(order_id=str(payload["order_id"]), kind=str(payload["kind"]),
                   side=str(payload["side"]), price=Decimal(str(payload["price"])),
                   qty=Decimal(str(payload["qty"])) if payload.get("qty") is not None else None,
                   created_ts_ms=int(payload["created_ts_ms"]))


@dataclass
class RestingBook:
    orders: dict[str, RestingOrder] = field(default_factory=dict)

    def entries(self) -> list[RestingOrder]:
        return [order for order in self.orders.values() if order.kind == LIMIT]

    def protection(self, kind: str) -> RestingOrder | None:
        return next((order for order in self.orders.values() if order.kind == kind), None)

    def view(self) -> list[dict[str, Any]]:
        return [order.view() for order in self.orders.values()]

    def dump(self) -> list[dict[str, Any]]:
        return [{key: (str(value) if isinstance(value, Decimal) else value)
                 for key, value in order.view().items()} for order in self.orders.values()]

    @classmethod
    def load(cls, rows: list[dict[str, Any]] | None) -> "RestingBook":
        book = cls()
        for row in rows or []:
            order = RestingOrder.load(row)
            book.orders[order.order_id] = order
        return book


def on_tick(price: Decimal, tick: Decimal) -> bool:
    return tick > 0 and (price / tick) % 1 == 0


def protection_hit(order: RestingOrder, mark: Decimal) -> bool:
    """Binance's rule for a close-all order on `MARK_PRICE`. A LONG is closed by a SELL: its take
    profit fires at mark >= trigger and its stop at mark <= trigger. A SHORT is the mirror."""
    if order.side == "LONG":
        return mark >= order.price if order.kind == TAKE_PROFIT else mark <= order.price
    return mark <= order.price if order.kind == TAKE_PROFIT else mark >= order.price


def limit_reached(order: RestingOrder, quote: "Quote") -> bool:
    """A resting LONG bid is filled once someone sells down to it: the best ask at or below its
    price. A resting SHORT ask is filled once the best bid is at or above it."""
    if order.side == "LONG":
        return quote.best_ask is not None and quote.best_ask <= order.price
    return quote.best_bid is not None and quote.best_bid >= order.price


def evaluate(engine: "PaperEngine", quote: "Quote") -> None:
    """Run on every market record, after funding and before the liquidation check: a stop that
    the price reached on the way down closes the position before liquidation would."""
    from .engine import NoLiquidity, OrderRejected

    book = engine.resting
    position = engine.account.position
    if not position.is_flat:
        for kind in (STOP_LOSS, TAKE_PROFIT):
            order = book.protection(kind)
            if order is None or order.side != position.side or not protection_hit(order, quote.mark_price):
                continue
            engine.ledger.append(ts_ms=quote.ts_ms, event_type=EVENT_TRIGGERED,
                                 order_id=order.order_id, kind=order.kind, side=order.side,
                                 trigger_price=order.price, mark_price=quote.mark_price)
            # Out of the book before the close, so the close-out that follows cancels only what
            # did not fire.
            del book.orders[order.order_id]
            try:
                engine.submit_order(ts_ms=quote.ts_ms, side=position.side, qty=None,  # type: ignore[arg-type]
                                    intent="CLOSE", request_id=f"{kind.lower()}-{order.order_id}",
                                    reason=kind)
            except (OrderRejected, NoLiquidity, ValueError):
                # The rejection is a ledger event. The order goes back and is tried on the next
                # book, which is what a stop on an exchange does when a fill fails.
                book.orders[order.order_id] = order
                continue
            break   # the position is flat now and `close_out` has cleared the book
    for order in list(book.entries()):
        if order.order_id not in book.orders or not limit_reached(order, quote):
            continue
        fill_limit(engine, order, quote)


def fill_limit(engine: "PaperEngine", order: RestingOrder, quote: "Quote") -> None:
    from .engine import PRICE_EMBEDDED, FillOutcome, OrderRejected

    position = engine.account.position
    request_id = f"limit-{order.order_id}"
    qty = order.qty or Decimal(0)
    if not position.is_flat and position.side != order.side:
        cancel(engine, order.order_id, ts_ms=quote.ts_ms, reason="REVERSE_NOT_ALLOWED")
        return
    fee = engine._fee_for(order.price, qty, "MAKER")
    outcome = FillOutcome(fill_price=order.price, fill_qty=qty, book_avg_price=order.price,
                          reference_price=order.price, levels_consumed=0,
                          slippage_component=Decimal(0), fee=fee)
    delta = qty if order.side == "LONG" else -qty
    blocked = engine.state.blocks_new_entry_reason()
    try:
        if blocked is not None:
            raise OrderRejected(blocked, f"new entries are blocked in {engine.state.mode}")
        engine._check_margin(position, outcome, qty, delta)
    except OrderRejected as exc:
        engine.ledger.append(ts_ms=quote.ts_ms, event_type="ORDER_REJECTED", request_id=request_id,
                             side=order.side, qty=qty, intent="OPEN", code=exc.code,
                             message=str(exc), resting_order_id=order.order_id)
        cancel(engine, order.order_id, ts_ms=quote.ts_ms, reason=exc.code)
        return
    del engine.resting.orders[order.order_id]
    engine.ledger.append(
        ts_ms=quote.ts_ms, event_type="FILL", request_id=request_id, side=order.side,
        intent="OPEN", fill_price=order.price, fill_qty=qty, signed_delta=delta,
        notional=order.price * qty, book_avg_price=order.price, reference_price=order.price,
        levels_consumed=0, slippage_component=Decimal(0), liquidity="MAKER",
        spread=quote.spread, best_bid=quote.best_bid, best_ask=quote.best_ask,
        mark_price=quote.mark_price, price_embedded_costs=PRICE_EMBEDDED, reason="LIMIT_ENTRY",
        resting_order_id=order.order_id)
    engine._settle_increase(quote.ts_ms, fill_price=order.price, delta=delta, reason="LIMIT_ENTRY",
                            liquidity="MAKER", mark_price=quote.mark_price, fee=fee,
                            request_id=request_id)


def cancel(engine: "PaperEngine", order_id: str, *, ts_ms: int, reason: str) -> RestingOrder | None:
    order = engine.resting.orders.pop(order_id, None)
    if order is not None:
        engine.ledger.append(ts_ms=ts_ms, event_type=EVENT_CANCELED, order_id=order.order_id,
                             kind=order.kind, side=order.side, price=order.price, qty=order.qty,
                             reason=reason)
    return order


def close_out(engine: "PaperEngine", ts_ms: int) -> None:
    """The position is flat again: the plan is over, and nothing of it may act on the next one."""
    for order_id in list(engine.resting.orders):
        cancel(engine, order_id, ts_ms=ts_ms, reason="POSITION_CLOSED")


__all__ = ["LIMIT", "TAKE_PROFIT", "STOP_LOSS", "PROTECTION_KINDS", "MAX_RESTING_ENTRIES",
           "RestingBook", "RestingOrder", "evaluate", "cancel", "close_out", "on_tick",
           "protection_hit", "limit_reached"]
