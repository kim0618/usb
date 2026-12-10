/** Resting orders - limit entries, take profit, stop loss - in one shape for both accounts.
 *
 *  PAPER returns them on its state (`resting_orders`); LIVE reads Binance's two open lists
 *  (`/api/crypto/binance/resting`), which also hold orders placed in the Binance app. Both are
 *  turned into `RestingRow` so the panel and the chart lines are one piece of code. */
import { useCallback, useEffect, useRef, useState } from "react";
import { CRYPTO_API_BASE, CryptoApiError, num } from "@/lib/crypto-paper";
import type { ChartOverlay, PaperRestingOrder, RestingKind } from "@/lib/crypto-paper";
import { visiblePoll } from "@/lib/visible-poll";

export type RestingSide = "LONG" | "SHORT";

export type RestingRow = {
  /** What a cancel names: the paper order id, or Binance's order / algo id. */
  id: string;
  /** LIVE only: which Binance list the row came from, needed to cancel it. `PENDING` is a take
   *  profit / stop loss the server holds until its entry fills (Binance refuses a close-all
   *  conditional with no position). */
  source?: "ORDER" | "ALGO" | "PENDING";
  kind: RestingKind | "OTHER";
  /** The position side: the side an entry opens, or the side a take profit / stop loss closes. */
  side: RestingSide;
  price: number | null;
  qty: number | null;
  /** Placed by this terminal. Only these can be cancelled from here. */
  ours: boolean;
  /** Waiting for the entry to fill; placed on Binance at that moment. */
  pending?: boolean;
  /** Why the last attempt to place a pending one failed; retried on the next pass. */
  lastError?: string | null;
};

export type LiveRestingRow = {
  source: "ORDER" | "ALGO" | "PENDING"; id: string; client_id: string | null; ours: boolean;
  kind: RestingKind | "OTHER"; type: string | null; side: RestingSide; order_side: string;
  price: string | null; qty: string | null; status: string | null; close_position: boolean;
  pending?: boolean; last_error?: string | null;
};

export type LiveRestingView = {
  symbol: string; orders: LiveRestingRow[]; ours: number; others: number;
  last_cleanup: { at_ms: number; cancelled: string[]; failed: { client_id: string; error: string }[] } | null;
  read_at_ms: number;
};

export const KIND_LABEL: Record<RestingRow["kind"], string> = {
  LIMIT: "지정가 진입", TAKE_PROFIT: "익절", STOP_LOSS: "손절", OTHER: "기타 주문",
};

export function paperRestingRows(orders: PaperRestingOrder[] | undefined | null): RestingRow[] {
  return (orders ?? []).map(order => ({
    id: order.order_id, kind: order.kind, side: order.side, price: num(order.price),
    qty: num(order.qty), ours: true,
  }));
}

export function liveRestingRows(view: LiveRestingView | null | undefined): RestingRow[] {
  return (view?.orders ?? []).map(order => ({
    id: order.id, source: order.source, kind: order.kind, side: order.side,
    price: num(order.price), qty: num(order.qty), ours: order.ours,
    ...(order.source === "PENDING" ? { pending: true, lastError: order.last_error ?? null } : {}),
  }));
}

/** One dashed price line per resting price. An order placed in the Binance app is drawn too:
 *  it acts on the same position whoever placed it. */
export function restingOverlays(rows: readonly RestingRow[]): ChartOverlay[] {
  return rows.flatMap((row, index) => {
    if (row.price == null || row.price <= 0 || row.kind === "OTHER") return [];
    const kind = row.kind === "LIMIT" ? "LIMIT_ENTRY" : row.kind;
    const label = row.kind === "LIMIT"
      ? `예약 ${row.side === "LONG" ? "롱" : "숏"}${row.qty != null ? ` ${row.qty}` : ""}`
      : `${KIND_LABEL[row.kind]}${row.pending ? "(대기)" : ""}`;
    return [{ id: `resting-${row.source ?? "P"}-${row.id}-${index}`, price: row.price, label, kind }];
  });
}

/** The side a take profit / stop loss would protect: the held position, else the side of the
 *  resting entries, else what the operator picked. */
export function protectedSide(position: RestingSide | null, rows: readonly RestingRow[],
                              picked: RestingSide): RestingSide {
  if (position) return position;
  const entry = rows.find(row => row.kind === "LIMIT" && row.ours);
  return entry ? entry.side : picked;
}

/** Why a take profit / stop loss price cannot go in, checked on the mark the screen shows. The
 *  server checks again on Binance's or the engine's own mark; this only saves a round trip. */
export function triggerProblem(kind: "TAKE_PROFIT" | "STOP_LOSS", side: RestingSide,
                               trigger: number, mark: number | null): string | null {
  if (!(trigger > 0)) return "가격을 입력하세요.";
  if (mark == null) return null;
  // A LONG's take profit and a SHORT's stop sit above the mark; the other two below it.
  const wantAbove = (kind === "TAKE_PROFIT") === (side === "LONG");
  if (wantAbove ? trigger > mark : trigger < mark) return null;
  const name = kind === "TAKE_PROFIT" ? "익절" : "손절";
  return `${side === "LONG" ? "롱" : "숏"} ${name}은 현재 마크 가격보다 ${wantAbove ? "높아야" : "낮아야"} 합니다.`;
}

/** LIVE with no position: a take profit / stop loss waits for its entry, so it is checked
 *  against the entries it protects, not the mark. A long's stop sits below every entry and its
 *  take profit above every entry, or the first fill would set it off at once. */
export function pendingTriggerProblem(kind: "TAKE_PROFIT" | "STOP_LOSS", side: RestingSide,
                                      trigger: number, entries: readonly number[]): string | null {
  if (!(trigger > 0)) return "가격을 입력하세요.";
  if (entries.length === 0) return null;
  const wantAbove = (kind === "TAKE_PROFIT") === (side === "LONG");
  const edge = wantAbove ? Math.max(...entries) : Math.min(...entries);
  if (wantAbove ? trigger > edge : trigger < edge) return null;
  const name = kind === "TAKE_PROFIT" ? "익절" : "손절";
  return `${name}은 지정가 진입 ${edge.toLocaleString("en-US")}보다 ${wantAbove ? "높아야" : "낮아야"} 합니다.`;
}

export type RestingPlanStage = {
  /** The entry price this stage adds, or null for the position already held. */
  price: number | null;
  qty: number;
  avg: number;
  stopPnl: number | null;
  takePnl: number | null;
};

export type RestingPlan = {
  side: RestingSide;
  stop: number | null;
  take: number | null;
  stages: RestingPlanStage[];
};

/** What the resting plan makes or loses as it fills, stage by stage: the held position (if
 *  any), then each of this terminal's entries in the order the price reaches them (a long's
 *  highest bid first). The stop and take profit are close-all, so each stage's amount is the
 *  whole quantity at that point; the stop amount appears only on the stage the stop can
 *  actually close. Fees left out; a rough guide, like the ticket's own summary. */
export function restingPlan(rows: readonly RestingRow[], positionSide: RestingSide | null,
                            entry: number | null, positionQty: number | null): RestingPlan | null {
  const side = positionSide ?? protectedSide(null, rows, "LONG");
  const entries = rows
    .filter(row => row.kind === "LIMIT" && row.ours && row.side === side
      && row.price != null && row.qty != null && row.qty > 0)
    .sort((a, b) => side === "LONG" ? b.price! - a.price! : a.price! - b.price!);
  const trigger = (kind: "STOP_LOSS" | "TAKE_PROFIT") =>
    rows.find(row => row.kind === kind && row.side === side && row.price != null)?.price ?? null;
  const stop = trigger("STOP_LOSS");
  const take = trigger("TAKE_PROFIT");
  if (stop == null && take == null) return null;
  const sign = side === "LONG" ? 1 : -1;
  const pnl = (target: number | null, avg: number, qty: number) =>
    target == null ? null : (target - avg) * qty * sign;
  const stages: RestingPlanStage[] = [];
  let qty = 0;
  let cost = 0;
  if (positionSide != null && entry != null && positionQty != null && positionQty > 0) {
    qty = positionQty;
    cost = entry * positionQty;
    stages.push({ price: null, qty, avg: entry, stopPnl: pnl(stop, entry, qty), takePnl: pnl(take, entry, qty) });
  }
  for (const row of entries) {
    qty += row.qty!;
    cost += row.price! * row.qty!;
    const avg = cost / qty;
    stages.push({ price: row.price, qty, avg, stopPnl: pnl(stop, avg, qty), takePnl: pnl(take, avg, qty) });
  }
  // The stop is only reached after every entry between here and it has filled, so a stage's
  // stop amount is real only for the last stage before the stop. An entry past the stop never
  // fills (the stop closes everything first), so its stage has no stop amount either.
  const beforeStop = (price: number) => stop != null && (side === "LONG" ? price > stop : price < stop);
  stages.forEach((stage, index) => {
    const next = stages[index + 1];
    if ((stage.price != null && !beforeStop(stage.price)) || (next?.price != null && beforeStop(next.price))) {
      stage.stopPnl = null;
    }
  });
  return stages.length ? { side, stop, take, stages } : null;
}

/** Why a limit entry price cannot go in: through the book it would fill now. */
export function limitProblem(side: RestingSide, price: number, bid: number | null,
                             ask: number | null): string | null {
  if (!(price > 0)) return "가격을 입력하세요.";
  if (side === "LONG" && ask != null && price >= ask) return "롱 예약은 현재 매도호가보다 낮아야 합니다.";
  if (side === "SHORT" && bid != null && price <= bid) return "숏 예약은 현재 매수호가보다 높아야 합니다.";
  return null;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${CRYPTO_API_BASE}${path}`, {
      ...init, headers: { "Content-Type": "application/json", ...init?.headers }, cache: "no-store",
    });
  } catch {
    throw new CryptoApiError(0, "NETWORK_ERROR", "Terminal API에 연결할 수 없습니다.");
  }
  const body = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
  if (!response.ok) {
    throw new CryptoApiError(response.status, body?.error?.code || "HTTP_ERROR",
      body?.error?.message || `HTTP ${response.status}`);
  }
  return body as T;
}

export const liveRestingApi = {
  list: (symbol: string, signal?: AbortSignal) =>
    request<LiveRestingView>(`/api/crypto/binance/resting?symbol=${encodeURIComponent(symbol)}`, { signal }),
  place: (symbol: string, body: { kind: RestingKind; side: RestingSide; price: string; qty?: string }) =>
    request<unknown>("/api/crypto/binance/resting",
      { method: "POST", body: JSON.stringify({ ...body, symbol }) }),
  cancel: (symbol: string, source: "ORDER" | "ALGO" | "PENDING", orderId: string) =>
    request<unknown>("/api/crypto/binance/resting/cancel",
      { method: "POST", body: JSON.stringify({ source, order_id: orderId, symbol }) }),
};

/** Two weight-1 list reads and a position read on the server per poll. */
export const LIVE_RESTING_POLL_MS = 3_000;

export function useLiveResting(symbol: string, enabled: boolean) {
  const [view, setView] = useState<LiveRestingView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const asked = useRef(symbol);

  const read = useCallback(async (signal?: AbortSignal) => {
    const wanted = symbol;
    try {
      const next = await liveRestingApi.list(wanted, signal);
      if (asked.current === wanted) { setView(next); setError(null); }
    } catch (exception) {
      if (signal?.aborted) return;
      if (asked.current === wanted) {
        setError(exception instanceof CryptoApiError ? exception.message : "예약 주문 목록을 읽지 못했습니다.");
      }
    }
  }, [symbol]);

  useEffect(() => {
    asked.current = symbol;
    setView(null);
    if (!enabled) return undefined;
    const controller = new AbortController();
    const stop = visiblePoll(() => read(controller.signal), LIVE_RESTING_POLL_MS);
    return () => { stop(); controller.abort(); };
  }, [symbol, enabled, read]);

  const act = useCallback((run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void run()
      .then(() => read())
      .catch(exception => setError(
        exception instanceof CryptoApiError ? exception.message : "요청 실패"))
      .finally(() => setBusy(false));
  }, [read]);

  const place = useCallback(
    (order: { kind: RestingKind; side: RestingSide; price: string; qty?: string }) =>
      liveRestingApi.place(symbol, order), [symbol]);
  const cancel = useCallback((row: RestingRow) =>
    liveRestingApi.cancel(symbol, row.source ?? "ORDER", row.id), [symbol]);

  return { view, rows: liveRestingRows(view), error, busy, act, place, cancel };
}

/** PAPER's resting orders live on the state the paper hook already polls, so this only runs the
 *  writes, with an error of its own rather than the order ticket's. */
export function usePaperResting(refresh: () => unknown) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = useCallback((run: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    void run()
      .then(() => refresh())
      .catch(exception => setError(
        exception instanceof CryptoApiError ? `${exception.code} · ${exception.message}` : "요청 실패"))
      .finally(() => setBusy(false));
  }, [refresh]);
  return { error, busy, act };
}
