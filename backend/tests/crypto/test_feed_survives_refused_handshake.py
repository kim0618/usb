"""A refused handshake must not end the paper feed.

On 2026-11-12 21:03 KST the BTCUSDT socket closed, the reconnect raised something other than the
three network errors the loop caught, and the task ended. Nothing restarts a finished feed, so
the quote on screen stayed at 72,970 for 4.8 days while the chart (REST) moved on.
"""
import asyncio
import json

from websockets.exceptions import InvalidHandshake

from app.crypto.terminal.feed import BybitPublicFeed


class RefusingThenServing:
    """First attempt: a refused handshake. Second: a live socket that serves one ticker."""

    def __init__(self, feed: BybitPublicFeed) -> None:
        self.feed = feed
        self.attempts = 0

    def __call__(self) -> "RefusingThenServing":
        self.attempts += 1
        if self.attempts == 1:
            raise InvalidHandshake("server rejected WebSocket connection: HTTP 503")
        return self

    async def __aenter__(self) -> "RefusingThenServing":
        return self

    async def __aexit__(self, *_: object) -> None:
        return None

    async def send(self, _payload: str) -> None:
        return None

    async def recv(self) -> str:
        self.feed._stop.set()  # one frame is enough; let the loop end cleanly
        return json.dumps({"topic": "tickers.BTCUSDT", "type": "snapshot", "ts": 1,
                           "data": {"symbol": "BTCUSDT", "markPrice": "64583.7"}})


def test_reconnects_after_a_refused_handshake() -> None:
    feed = BybitPublicFeed(symbol="BTCUSDT")
    connector = RefusingThenServing(feed)
    asyncio.run(asyncio.wait_for(feed.run(connector=connector, backoff=lambda _a: 0.0), timeout=5))
    assert connector.attempts == 2
    assert feed.telemetry.connects == 1 and feed.telemetry.reconnects == 1
    assert "InvalidHandshake" in (feed.telemetry.last_error or "")


def test_stop_still_ends_the_loop() -> None:
    async def scenario() -> None:
        feed = BybitPublicFeed(symbol="BTCUSDT")

        class Hang:
            def __call__(self): return self
            async def __aenter__(self): return self
            async def __aexit__(self, *_): return None
            async def send(self, _p): return None
            async def recv(self):
                await asyncio.sleep(3600)

        task = asyncio.create_task(feed.run(connector=Hang(), backoff=lambda _a: 0.0))
        await asyncio.sleep(0.05)
        task.cancel()
        try:
            await asyncio.wait_for(task, timeout=2)
        except asyncio.CancelledError:
            pass
        assert task.done()

    asyncio.run(scenario())
