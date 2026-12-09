/** Binance LIVE (real account) client for the manual terminal.
 *
 *  Same screen, different account. This file talks to `/api/crypto/binance/*` and holds no
 *  credential of any kind: the key lives in the backend's environment and nothing derived from
 *  it beyond a fingerprint ever crosses the wire.
 *
 *  Every figure arrives as a decimal string and stays one until it is formatted, exactly as
 *  `crypto-paper.ts` does. Nothing here computes a balance, a PnL or a liquidation price - when
 *  the backend cannot supply one, the panel shows "-" rather than a number this file invented.
 */
import { CRYPTO_API_BASE, CryptoApiError, OrderSide, num } from "@/lib/crypto-paper";
import type { ChartOverlay } from "@/lib/crypto-paper";
import type { ExecutionsAnswer } from "@/lib/crypto-executions";
import { DEFAULT_SYMBOL, withSymbol } from "@/lib/crypto-symbols";

export type AccountSource = "PAPER" | "BINANCE_LIVE";

export type LiveBlocker = { code: string; message: string };

export type LiveGates = {
  armed: boolean; env_flag: boolean; client_armed: boolean; env_flag_name: string;
  arm_session?: LiveArmState | null;
};

/** The manual arm window.
 *
 *  `env_flag` is the deployment's capability and `armed` is whether an order can be sent right
 *  now. The two are separate because they fail for different reasons and need different
 *  remedies: one is a server setting, the other is a click that expires. */
export type LiveArmState = {
  armed: boolean; armed_by: "ENV" | "SESSION" | null;
  armed_at_ms: number | null; expires_at_ms: number | null; remaining_s: number | null;
  ttl_s: number; arm_count: number; disarm_count: number;
  last_disarm_reason: string | null; last_disarm_ms: number | null;
  operator_note: string | null; confirmation_phrase: string; env_armed: boolean; role: string;
  available?: boolean; capability?: boolean; reason?: string;
  gates?: LiveGates;
};

export type LiveLeverageBracket = {
  bracket: number; initialLeverage: number; notionalCap: number; notionalFloor: number;
  maintMarginRatio: number; cum: number;
};

/** One step the account may not select, with the reason and the moment it lifts.
 *
 *  Learned on the server from Binance's own refusals, never assumed here. A step missing from
 *  this map is not a promise that it works; it means nothing has refused it yet. */
export type LiveLeverageRestriction = {
  above: number; code: number | null; until_ms: number | null; until_utc: string | null;
  observed_at_ms: number; code_name: string; message: string;
  /** `EXCHANGE_REFUSAL` when this process was refused, `AUDIT_MIRROR_BOOTSTRAP` when it
   *  recovered the refusal from its own audit file at startup. Not rendered; the screen shows
   *  the same sentence either way. */
  source?: string;
};

/** An account-wide leverage limit Binance stated on one symbol.
 *
 *  Distinct from `unavailable`, which is what *this* symbol has been refused. This one is
 *  reported on every symbol because Binance's own reason named the account's registration age
 *  rather than an instrument, and it carries the symbol it was heard on so the screen can say
 *  where it came from instead of looking like a limit nobody observed. */
export type LiveAccountScope = {
  above: number; code: number | null; until_ms: number | null; until_utc: string | null;
  observed_at_ms: number; source?: string; account_scoped?: boolean;
  observed_on_symbol: string | null; scope: "ACCOUNT";
  blocked: number[]; messages: Record<string, string>; authority: string;
};

export type LiveLeverageOptions = {
  symbol: string; symbols?: string[]; base_asset?: string;
  account_scope?: LiveAccountScope | null;
  current: string | null; margin_type: string | null;
  max_leverage: number; options: number[]; brackets: LiveLeverageBracket[];
  notional_coef: number | null; authority: string; margin_type_note: string;
  /** Keyed by the leverage as a decimal string, the way the server sent it. */
  unavailable?: Record<string, LiveLeverageRestriction> | null;
  capability?: Record<string, unknown> | null;
  capability_authority?: string;
  /** Every step the row shows; the ones above `max_leverage` are shown disabled. */
  candidates?: number[];
  /** False when Binance reports a setting above this symbol's maximum. Every opening order is
   *  refused at it, and nothing lowers it: the operator chooses again. */
  current_valid?: boolean;
  current_invalid_message?: string | null;
};

/** The steps the LIVE leverage row offers before the symbol's own maximum is applied. */
export const LIVE_LEVERAGE_CANDIDATES = [1, 2, 3, 5, 10, 20, 50, 100] as const;

export type LiveLeverageValidity = {
  /** This symbol's maximum from its own bracket table; null until it has been read. */
  max: number | null;
  /** Binance's setting on this symbol, as the account snapshot reports it. */
  current: number | null;
  invalid: boolean;
  message: string | null;
};

/** Whether the setting on screen can open a position on this symbol at all.
 *
 *  Read from the account (the setting) and the leverage options (the symbol's maximum), and
 *  only when both are about the same symbol: a table still on screen from the previous HOT
 *  symbol says nothing about this one. Unknown is not invalid here - the server's preflight
 *  refuses the order on its own - so nothing is blocked on a figure that has not arrived. */
export function liveLeverageValidity(account: LiveAccount | null | undefined,
                                     options: LiveLeverageOptions | null | undefined): LiveLeverageValidity {
  const symbol = account?.symbol ?? null;
  const setting = Number(account?.symbol_config?.leverage);
  const current = Number.isFinite(setting) && setting > 0 ? setting : null;
  if (!options || !symbol || options.symbol !== symbol || !(options.max_leverage > 0)) {
    return { max: null, current, invalid: false, message: null };
  }
  const max = options.max_leverage;
  const invalid = current != null && current > max;
  return {
    max, current, invalid,
    message: invalid ? (options.current_invalid_message
      ?? `현재 심볼(${symbol})은 최대 ${max}x입니다. 레버리지를 다시 선택하세요.`) : null,
  };
}

/** The restriction on one step, or null when there is none on record.
 *
 *  Two sources, and the per-symbol one wins when both speak. `unavailable` is what Binance has
 *  refused **on this symbol**; `account_scope` is a refusal whose own sentence named the
 *  *account* rather than an instrument (the 30-day Futures registration cap), which is reported
 *  on every symbol because that is what Binance said it was about.
 *
 *  Both are needed. Without `account_scope`, a symbol that has never been refused offers 50x
 *  as a live button and pressing it sends a write Binance rejects - which is precisely the
 *  "button whose press is a write that will be rejected" this whole layer exists to avoid. And
 *  without `unavailable` taking precedence, a symbol's own observed refusal would be reported
 *  with the weaker account-wide wording.
 */
export function leverageRestriction(options: LiveLeverageOptions | null, value: number):
    LiveLeverageRestriction | null {
  const own = options?.unavailable?.[String(value)];
  if (own) return own;
  const scope = options?.account_scope;
  if (!scope || !(scope.blocked ?? []).includes(value)) return null;
  return {
    above: scope.above, code: scope.code, until_ms: scope.until_ms, until_utc: scope.until_utc,
    observed_at_ms: scope.observed_at_ms, code_name: "ACCOUNT_LEVERAGE_NOT_YET_AVAILABLE",
    // The server's own sentence for this step, which already says it is the account's limit and
    // names the symbol it was heard on when the audit line carried one.
    message: scope.messages?.[String(value)]
      ?? `현재 계정에서 ${value}x를 사용할 수 없습니다.`,
    source: scope.source,
  };
}

/** Asset-denominated figures (`wallet_balance` and friends) come from Binance's `assets[USDT]`
 *  row. The `account_*_usd` figures are the same account valued in USD by Binance and drift with
 *  the peg; they are shown as a footnote, never as the balance. */
export type LiveBalance = {
  asset: string; wallet_balance: string; available_balance: string; margin_balance: string;
  unrealized_pnl: string; max_withdraw: string; initial_margin: string; maint_margin: string;
  account_wallet_usd: string; account_available_usd: string; account_margin_usd: string;
  account_unrealized_usd: string; usd_valuation_ratio: string | null;
  update_time_ms: number | null; balance_source: string;
};

export type LivePosition = {
  symbol: string; side: OrderSide | null; position_side: string; qty: string; signed_qty: string;
  entry_price: string | null; break_even_price: string | null; mark_price: string | null;
  unrealized_pnl: string; liquidation_price: string | null; isolated_margin: string | null;
  notional: string | null; initial_margin: string | null; maint_margin: string | null;
  adl: number | null; update_time_ms: number | null; is_flat: boolean;
};

export type LiveSymbolConfig = {
  symbol: string; margin_type: string; leverage: string; max_notional: string | null;
  is_auto_add_margin: boolean | null;
};

export type LiveAccount = {
  symbol: string; ready: boolean; blockers: LiveBlocker[]; fetched_at_ms: number; age_ms: number;
  stale: boolean; source: "BINANCE_LIVE";
  balance: LiveBalance | null; position: LivePosition | null;
  symbol_config: LiveSymbolConfig | null;
  position_mode: { dual_side: boolean; mode: "ONE_WAY" | "HEDGE" } | null;
  commission: { symbol: string; maker: string; taker: string; source: string } | null;
  mark: { symbol: string; mark_price: string; index_price: string | null;
          last_funding_rate: string | null; next_funding_time_ms: number | null } | null;
  book: { best_bid: string; best_ask: string; bid_qty: string; ask_qty: string; spread: string } | null;
  filters: Record<string, string | number | null> | null;
  krw: Record<string, string> | null;
  position_krw: Record<string, string> | null;
  krw_per_usdt: string | null;
  krw_note: string;
  gates: LiveGates;
  stream: Record<string, unknown> | null;
  /** Binance's own `baseAsset` for this symbol: the unit every quantity on screen is in.
   *  Absent only when the filters could not be read, in which case the panel falls back to
   *  stripping "USDT" from the symbol rather than printing "BTC" on an ETH screen. */
  base_asset?: string;
  symbols?: string[];
};

export type LiveStatus = {
  source: "BINANCE_LIVE"; available: boolean; ready: boolean; blockers: LiveBlocker[];
  /** What the *server* permits. The tab strip renders this, never the client's own list. */
  symbol?: string; symbols?: string[]; default_symbol?: string; base_asset?: string;
  gates: LiveGates; config: Record<string, unknown>; runtime_error: string | null;
  endpoints: { name: string; method: string; path: string; security: string; weight: string; doc: string }[];
  stream?: Record<string, unknown> | null;
  rest?: Record<string, unknown> | null;
  mirror?: Record<string, unknown> | null;
};

/** What the PAPER screen needs in order to offer LIVE: `available`, answered from the server's
 *  local configuration with no Binance request. The full `LiveStatus` reads the whole account. */
export type LiveLocalStatus = { available: boolean; symbol?: string; symbols?: string[] };

export type LivePreviewSide = {
  side: OrderSide; feasible: boolean; qty?: string; notional?: string; leverage?: string | null;
  configured_leverage?: string | null; bracket_max_leverage?: string | null;
  leverage_capped_by_bracket?: boolean; bracket?: number;
  required_margin?: string | null; entry_fill_price?: string; entry_fee?: string;
  expected_entry_vwap?: string; expected_entry_notional?: string;
  expected_entry_fee?: string; expected_entry_slippage_cost?: string;
  expected_entry_total_cost?: string;
  exit_fill_price?: string; exit_fee?: string; round_trip_cost?: string;
  immediate_round_trip_net?: string; breakeven_exit_fill_price?: string;
  breakeven_mark_price?: string; breakeven_move?: string; breakeven_move_pct?: string;
  fee_rate?: string; fee_source?: string; fill_basis?: string;
  reject_stage?: string; reject_code?: string; reject_message?: string;
  /** Pre-trade estimate from Binance's formula (`live/liquidation.py`); null with a reason code
   *  in `liquidation_refused` when an input is missing. Binance's own figure replaces it after
   *  the fill. */
  liquidation_price?: string | null; liquidation_distance_pct?: string | null;
  liquidation_refused?: string | null; liquidation_margin_type?: string | null;
  liquidation_basis?: string;
};

export type LivePreview = {
  source: "BINANCE_LIVE"; symbol: string; krw_per_usdt: string | null;
  mark_price: string | null; fetched_at_ms: number;
  sides: Partial<Record<OrderSide, LivePreviewSide>>;
};

/** The quick-size ladder, computed by the server.
 *
 *  Every quantity here came out of `live/sizing.py`, which put each candidate through the same
 *  rules the order router applies - the local ceiling, Binance's filters, both sides of the
 *  book, and the account's available margin. This file passes those numbers to an input box and
 *  does no sizing arithmetic of its own; the one thing it computes is which of the two sides'
 *  ladders is the smaller, because the box it fills is shared by LONG and SHORT.
 */
export type LiveSizePreset = {
  label: string; fraction: string; qty: string; feasible: boolean;
  notional?: string; required_margin?: string | null; entry_fee?: string;
  required_total?: string; available_after?: string;
  entry_fill_price?: string; exit_fill_price?: string;
  reject_code?: string | null; reject_message?: string | null;
};

export type LiveSideSizing = {
  /** The leverage MAX is priced at: the configured setting, capped by the leverage band the
   *  resulting position falls in. `configured_leverage` is the setting itself. */
  side: OrderSide; leverage: string | null; available_balance: string | null;
  configured_leverage?: string | null; bracket_max_leverage?: string | null;
  leverage_capped_by_bracket?: boolean;
  local_max_qty: string | null; max_qty: string; max_feasible: boolean;
  reject_code: string | null; reject_message: string | null; max_definition: string;
  instrument: Record<string, string>;
  presets: LiveSizePreset[];
};

export type LiveSizing = {
  source: "BINANCE_LIVE"; available: boolean; symbol?: string;
  fetched_at_ms?: number; age_ms?: number;
  reject_code?: string; reject_message?: string;
  sides?: Partial<Record<OrderSide, LiveSideSizing>>;
};

/** The ladder in the order the panel shows it. */
export const LIVE_PRESET_LABELS = ["25%", "HALF", "75%", "MAX"] as const;
export type LivePresetLabel = (typeof LIVE_PRESET_LABELS)[number];

/** Which sides an OPEN *adds to or opens* right now, given what Binance reports is held.
 *
 *  Flat allows both; a held position allows the side it is already on. The other side is not
 *  disabled (Manual UX Final V1): the router sends it reduceOnly, up to the held size, and
 *  refuses anything past it, because a flip is never sent as one LIVE order.
 */
export type LiveSideAllowance = {
  /** The side a position is held on, or null when flat. */
  holding: OrderSide | null;
  /** Sides an OPEN may be sent on. One entry while a position is held. */
  allowed: OrderSide[];
  /** The side that would reverse the position, or null when flat. */
  blocked: OrderSide | null;
};

export const OPPOSITE_SIDE_NOTE = "현재 포지션을 먼저 청산하세요.";

export function liveSideAllowance(position: LivePosition | null | undefined): LiveSideAllowance {
  const sides: OrderSide[] = ["LONG", "SHORT"];
  if (!position || position.is_flat || position.side == null) {
    return { holding: null, allowed: sides, blocked: null };
  }
  const holding = position.side;
  return { holding, allowed: [holding],
           blocked: holding === "LONG" ? "SHORT" : "LONG" };
}

/** One offerable size for a label, or the reason there is none.
 *
 *  The quantity box feeds both LONG and SHORT, so while the account is flat a size is only
 *  offered when both sides accept it and the smaller of the two is handed over. Once a position
 *  is held only one side can be opened, and only that side's ladder is consulted.
 *
 *  That distinction is the whole of it. The both-sides rule used to run unconditionally, so a
 *  held SHORT made the LONG ladder answer `REVERSE_NOT_ALLOWED` and every quick size went dead
 *  - the screen refused to size an add-on to a position it was perfectly able to add to. The
 *  refusal was right about LONG and irrelevant to the button being pressed.
 *
 *  Selecting the smaller of two server-computed answers is not sizing arithmetic: no number
 *  here is derived from a balance, a price or a leverage.
 */
export function livePresetQty(sizing: LiveSizing | null, label: string,
                              sides: OrderSide[] = ["LONG", "SHORT"]):
    { qty: string | null; reason: string | null } {
  if (!sizing?.available || !sizing.sides) {
    return { qty: null, reason: sizing?.reject_message || "주문 가능 수량을 계산하지 못했습니다." };
  }
  if (sides.length === 0) {
    return { qty: null, reason: OPPOSITE_SIDE_NOTE };
  }
  const rows = sides.map(side => sizing.sides?.[side]?.presets.find(row => row.label === label));
  if (rows.some(row => row == null)) {
    return { qty: null, reason: "주문 가능 수량을 계산하지 못했습니다." };
  }
  const refused = rows.find(row => row!.feasible === false);
  if (refused) {
    return { qty: null, reason: refused.reject_message || refused.reject_code || "주문 불가" };
  }
  const smaller = rows.reduce((left, right) =>
    Number(left!.qty) <= Number(right!.qty) ? left : right)!;
  return { qty: smaller.qty, reason: null };
}

/** The held position, its own history, and what closing it now would net.
 *
 *  Assembled by `live/position_card.py` from Binance's own record: `positionRisk` for what is
 *  held, `userTrades` walked back to the fill that opened it, `income` for funding inside that
 *  window, and the real book for the close. The card below formats these and computes none of
 *  them - in particular `net_if_closed` is the server's figure, not a subtraction done here.
 */
export type LiveCloseNow = {
  feasible: boolean; qty: string; basis: string;
  exit_fill_price?: string; exit_fee?: string; gross_pnl?: string; fee_rate?: string;
  reference_price?: string; fee_source?: string;
  reject_code?: string | null; reject_message?: string | null;
};

export type LivePositionCard = {
  open: boolean; available?: boolean; symbol?: string; fetched_at_ms?: number; age_ms?: number;
  reject_code?: string; reject_message?: string;
  side?: OrderSide; qty?: string; leverage?: string | null;
  entry_price?: string | null; break_even_price?: string | null; mark_price?: string | null;
  liquidation_price?: string | null; unrealized_pnl?: string; notional?: string | null;
  /** "포지션 규모": how much market this position holds, positive. `abs(positionRisk.notional)`
   *  on the server; `exposure_basis` says which of the two sources it came from. */
  exposure?: string | null; exposure_basis?: string | null;
  initial_margin?: string | null; maint_margin?: string | null; margin_basis?: string | null;
  opened_at_ms?: number | null; opened_source?: string;
  commission_paid?: string | null; realized_since_open?: string | null;
  funding_income?: string | null;
  close?: LiveCloseNow; net_if_closed?: string | null; net_basis?: string; net_complete?: boolean;
  krw?: { unrealized_pnl?: string; net_if_closed?: string; exposure?: string;
          initial_margin?: string } | null;
  krw_per_usdt?: string | null;
};

export type LiveFill = {
  id: number; order_id: number; side: string; price: string; qty: string; quote_qty: string;
  realized_pnl: string; commission: string; commission_asset: string; maker: boolean;
  time_ms: number;
};

export type LiveFunding = {
  symbol: string; income_type: string; income: string; asset: string; time_ms: number;
};

export type LiveEventRow = { seq: number; ts_ms: number; event_type: string } & Record<string, unknown>;

export type LiveExitGuard = {
  state: "OFF" | "ARMED" | "TRIGGERING" | "CLOSING" | "COMPLETE" | "ERROR";
  enabled: boolean; symbol: string | null; side: OrderSide | null;
  position_qty: string | null; opened_at_ms: number | null;
  /** The size the thresholds were typed against. `scaled_in` is true once the live size has
   *  grown past it, which is a notice rather than a fault: the guard still closes the real
   *  position in full. */
  configured_qty?: string | null; scaled_in?: boolean;
  take_profit_krw: string | null; stop_loss_krw: string | null;
  current_net_usdt: string | null; current_net_krw: string | null;
  created_at_ms: number | null; updated_at_ms: number | null; last_error: string | null;
};

export type LiveExitGuardUnavailable = {
  state: "UNAVAILABLE"; enabled: false; available: false; guard_symbol: string;
  requested_symbol: string; unavailable_reason: "AUTO_SINGLE_SYMBOL"; unavailable_message: string;
};

export type LivePerformance = {
  available: boolean; has_trades: boolean; first_trade_at_ms?: number;
  first_trade_kst_date?: string; running_day?: number;
  cumulative_net_usdt?: string; today_net_usdt?: string;
  cumulative_net_krw?: string | null; today_net_krw?: string | null;
  krw_per_usdt?: string | null; classification_complete: boolean;
  last_error: string | null; last_calculated_ms: number | null;
};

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

/** Every open position the account holds, for the strip above the tabs.
 *
 *  Not per symbol: this is the one call that is deliberately about all of them, so the summary
 *  cannot disagree with itself across three reads taken at three instants. */
export type LivePositionsSummary = {
  source: "BINANCE_LIVE"; symbols: string[]; default_symbol: string;
  positions: (LivePosition & { available: boolean; base_asset?: string;
                               krw?: Record<string, string> | null;
                               reject_code?: string; reject_message?: string })[];
  /** Positions on symbols this terminal does not trade. Read only, no controls. */
  others: { symbol: string; side: OrderSide; qty: string; signed_qty: string;
            unrealized_pnl: string | null; notional: string | null; tradable_here: false }[];
  krw_per_usdt: string | null; fetched_at_ms: number; authority: string; others_note: string;
};

/** The whole LIVE API, every route carrying the symbol it is about.
 *
 *  `symbol` is a required first argument on every per-symbol call rather than an optional one
 *  with a default. An optional symbol would mean a forgotten argument silently reads BTCUSDT,
 *  and a request that quietly answers about the wrong instrument is the failure mode this whole
 *  change exists to prevent - so the compiler is made to catch it instead.
 *
 *  `arm`, `disarm` and `armState` take no symbol: arming is permission over the account, and
 *  there is one account.
 */
export const liveApi = {
  status: (symbol: string = DEFAULT_SYMBOL, signal?: AbortSignal) =>
    request<LiveStatus>(withSymbol("/api/crypto/binance/status", symbol), { signal }),
  localStatus: (symbol: string = DEFAULT_SYMBOL, signal?: AbortSignal) =>
    request<LiveLocalStatus>(withSymbol("/api/crypto/binance/local-status", symbol), { signal }),
  account: (symbol: string, signal?: AbortSignal) =>
    request<LiveAccount>(withSymbol("/api/crypto/binance/account", symbol), { signal }),
  positions: (signal?: AbortSignal) =>
    request<LivePositionsSummary>("/api/crypto/binance/positions", { signal }),
  preview: (symbol: string, params: { side?: OrderSide; qty?: string; notional_usdt?: string },
            signal?: AbortSignal) => {
    const query = new URLSearchParams(
      Object.entries(params).filter(([, v]) => v != null && v !== "") as [string, string][]);
    return request<LivePreview>(
      withSymbol(`/api/crypto/binance/preview?${query.toString()}`, symbol), { signal });
  },
  /** Read only. Empty when the account is flat; the server does no extra reads then. */
  positionCard: (symbol: string, signal?: AbortSignal) =>
    request<LivePositionCard>(withSymbol("/api/crypto/binance/position", symbol), { signal }),
  performance: (symbol: string, signal?: AbortSignal) =>
    request<LivePerformance>(withSymbol("/api/crypto/binance/performance", symbol), { signal }),
  exitGuard: (symbol: string, signal?: AbortSignal) =>
    request<LiveExitGuard>(withSymbol("/api/crypto/binance/exit-guard", symbol), { signal }),
  setExitGuard: (symbol: string, take_profit_krw: string, stop_loss_krw: string) =>
    request<LiveExitGuard>("/api/crypto/binance/exit-guard",
      { method: "POST", body: JSON.stringify({ take_profit_krw, stop_loss_krw, symbol }) }),
  disableExitGuard: () => request<LiveExitGuard>("/api/crypto/binance/exit-guard",
    { method: "DELETE" }),
  /** Read only. The server computes the ladder; this never sends or arms anything. */
  sizing: (symbol: string, signal?: AbortSignal) =>
    request<LiveSizing>(withSymbol("/api/crypto/binance/sizing", symbol), { signal }),
  fills: (symbol: string, limit = 20) =>
    request<{ total: number; fills: LiveFill[]; authority: string }>(
      withSymbol(`/api/crypto/binance/fills?limit=${limit}`, symbol)),
  funding: (symbol: string, limit = 20) =>
    request<{ total: number; funding: LiveFunding[]; authority: string }>(
      withSymbol(`/api/crypto/binance/funding?limit=${limit}`, symbol)),
  /** This account's fills on this symbol from the LIVE audit mirror (the orders this terminal
   *  sent and Binance answered), each classified against the position at plan time. A local file
   *  read on the server: no signed Binance request is made for it. */
  executions: (symbol: string, signal?: AbortSignal) =>
    request<ExecutionsAnswer>(withSymbol("/api/crypto/binance/executions", symbol), { signal }),
  events: (symbol: string, limit = 50) =>
    request<{ total: number; events: LiveEventRow[]; role?: string }>(
      withSymbol(`/api/crypto/binance/events?limit=${limit}`, symbol)),
  /** Sends the order. The backend refuses it unless the deployment has the capability flag
   *  *and* the operator has armed a manual window; both refusals come back as real responses,
   *  so the button exercises the real path rather than a disabled stub.
   *
   *  The symbol goes in the body and the server checks it against the four symbols its own
   *  order path already holds, so a mismatch is refused rather than filled. */
  order: (symbol: string,
          body: { side: string; intent: "OPEN" | "CLOSE"; qty?: string; notional_usdt?: string }) =>
    request<{ symbol?: string; plan: Record<string, unknown>; response: Record<string, unknown> }>(
      "/api/crypto/binance/order", { method: "POST", body: JSON.stringify({ ...body, symbol }) }),
  armState: (signal?: AbortSignal) =>
    request<LiveArmState>("/api/crypto/binance/arm", { signal }),
  arm: (body: { confirmation: string; note?: string; ttl_s?: number }) =>
    request<LiveArmState>("/api/crypto/binance/arm",
      { method: "POST", body: JSON.stringify(body) }),
  disarm: () => request<LiveArmState>("/api/crypto/binance/disarm", { method: "POST" }),
  leverageOptions: (symbol: string, signal?: AbortSignal) =>
    request<LiveLeverageOptions>(withSymbol("/api/crypto/binance/leverage", symbol), { signal }),
  /** Asks Binance to change the leverage. The response carries what Binance reports afterwards;
   *  the caller shows that, never the requested value. Binance scopes the write to a symbol, so
   *  this changes one instrument's setting and leaves the others alone. */
  setLeverage: (symbol: string, leverage: number) =>
    request<{ symbol?: string; requested: string; leverage: string | null;
              response: Record<string, unknown> }>(
      "/api/crypto/binance/leverage",
      { method: "POST", body: JSON.stringify({ leverage: String(leverage), symbol }) }),
  /** ISOLATED or CROSSED for one symbol. Refused while that symbol has a position or any open
   *  order; the response carries the margin type Binance reports afterwards. */
  setMarginType: (symbol: string, marginType: "ISOLATED" | "CROSSED") =>
    request<{ symbol?: string; requested: string; margin_type: string | null;
              response: Record<string, unknown> }>(
      "/api/crypto/binance/margin-type",
      { method: "POST", body: JSON.stringify({ margin_type: marginType, symbol }) }),
};

/** Whether an order may leave this screen right now, and if not, why not.
 *
 *  One function, because the badge at the top and the buttons in the ticket answering
 *  differently is the failure that matters: a screen that says "거래가능" over a button the
 *  server will refuse, or the reverse. Everything here is read from the server's own answers -
 *  `account.gates.armed` is the router's both-gates verdict and `arm.armed` is the session that
 *  expires on read - and the two are ANDed, so a snapshot that has drifted from the arm poll
 *  fails closed rather than open.
 *
 *  Connection counts as part of the gate. A stale or unreadable account is not a screen anybody
 *  should be sending a market order from, even while the window is legitimately armed.
 */
export type LiveTradeGate = {
  /** The one boolean the buttons read. */
  tradable: boolean;
  /** The account is readable and its snapshot is current. */
  connected: boolean;
  /** `BINANCE_LIVE_TRADING_ENABLED` on the server. Not something a click can change. */
  capability: boolean;
  /** The server says an order can be sent now. */
  armed: boolean;
  remaining_s: number | null;
  armed_by: "ENV" | "SESSION" | null;
  /** Empty when tradable. Shown only when the operator opens the status detail. */
  reasons: LiveBlocker[];
};

export function liveTradeGate(account: LiveAccount | null, arm: LiveArmState | null,
                              error?: string | null): LiveTradeGate {
  const reasons: LiveBlocker[] = [];
  const available = arm?.available !== false;
  // `env_flag` on the account snapshot is the same server setting as `capability` on the arm
  // state, and it is present on every poll. The arm *response* to a POST carries neither, so
  // reading `env_armed` before it would report a capable server as incapable for the one render
  // between arming and the re-read.
  const capability = Boolean(arm?.capability ?? account?.gates.env_flag ?? arm?.env_armed ?? false);
  // The account snapshot carries the router's verdict; the arm poll carries the session's. Both
  // have to say yes, so a disagreement between two reads a tick apart locks rather than opens.
  const armed = Boolean(account?.gates.armed) && (arm == null || Boolean(arm.armed));
  const connected = Boolean(account?.ready && !account.stale);

  if (!available) {
    reasons.push({ code: "LIVE_UNAVAILABLE", message: arm?.reason || "LIVE를 사용할 수 없습니다." });
  }
  if (!account) {
    reasons.push({ code: "NOT_CONNECTED", message: "계좌를 아직 읽지 못했습니다." });
  } else if (!account.ready) {
    if (account.blockers.length) reasons.push(...account.blockers);
    else reasons.push({ code: "NOT_CONNECTED", message: "계좌를 읽을 수 없습니다." });
  } else if (account.stale) {
    reasons.push({ code: "SNAPSHOT_STALE",
                   message: `계좌 응답이 ${Math.round(account.age_ms / 1000)}초째 갱신되지 않았습니다.` });
  }
  if (!capability) {
    reasons.push({ code: "LIVE_TRADING_DISABLED",
                   message: `이 서버는 ${account?.gates.env_flag_name || "BINANCE_LIVE_TRADING_ENABLED"}=false 입니다. 서버 설정을 바꿔야 열립니다.` });
  } else if (!armed) {
    reasons.push({ code: "NOT_ARMED", message: "거래 활성화 후 직접 해제할 때까지 주문이 나갑니다." });
  }
  if (error) reasons.push({ code: "LIVE_ERROR", message: error });

  return {
    tradable: available && connected && capability && armed,
    connected, capability, armed,
    remaining_s: arm?.remaining_s ?? null,
    armed_by: arm?.armed_by ?? null,
    reasons,
  };
}

/** Typed verbatim to arm. Mirrors `live.arm.CONFIRMATION`; the server checks it again and is
 *  the authority, so a drift here fails closed with a visible refusal. */
export const ARM_CONFIRMATION = "ARM LIVE TRADING";

/** Why LIVE is unavailable, in the operator's language. An unknown code falls through to itself
 *  rather than to a vague sentence, the same rule the paper screen follows. */
export const LIVE_BLOCKER_LABELS: Record<string, string> = {
  CREDENTIALS_MISSING: "API 키 미설정",
  NOT_CONNECTED: "계좌 연결 안 됨",
  SNAPSHOT_STALE: "계좌 응답 지연",
  NOT_ARMED: "거래 비활성",
  LIVE_ERROR: "연결 오류",
  HEDGE_MODE_UNSUPPORTED: "Hedge Mode 계정 · V1 미지원",
  SYMBOL_NOT_TRADING: "심볼 거래 중지",
  BINANCE_UNREACHABLE: "Binance 연결 실패",
  BINANCE_AUTH_FAILED: "인증 거부 · 키 권한/IP 확인",
  CLOCK_SKEW: "서버 시각 오차",
  RESPONSE_SHAPE_CHANGED: "응답 형식 변경 감지",
  LIVE_UNAVAILABLE: "LIVE 사용 불가",
  LIVE_TRADING_DISABLED: "실거래 잠금",
  INVALID_LEVERAGE: "잘못된 레버리지",
  LEVERAGE_POSITION_OPEN: "포지션 보유 중 변경 불가",
  UNSUPPORTED_LEVERAGE: "지원하지 않는 레버리지",
  LEVERAGE_CONSTRAINT_UNAVAILABLE: "레버리지 범위 확인 실패",
  ACCOUNT_LEVERAGE_LIMIT: "계정 레버리지 제한",
  LEVERAGE_TIMEOUT: "Binance 응답 지연",
  BINANCE_LEVERAGE_REJECTED: "Binance 변경 거부",
  INVALID_MARGIN_TYPE: "잘못된 마진 모드",
  UNSUPPORTED_MARGIN_TYPE: "잘못된 마진 모드",
  MARGIN_TYPE_POSITION_OPEN: "포지션 보유 중 변경 불가",
  MARGIN_TYPE_ORDERS_OPEN: "열린 주문 있음",
  MARGIN_TYPE_CHECK_FAILED: "열린 주문 확인 실패",
  MARGIN_TYPE_MULTI_ASSETS: "멀티에셋 모드라 격리 불가",
  MARGIN_TYPE_RESYNC_FAILED: "계좌 동기화 실패",
  MARGIN_TYPE_CONFIRMATION_FAILED: "변경 확인 실패",
  MARGIN_TYPE_TIMEOUT: "Binance 응답 지연",
  BINANCE_MARGIN_TYPE_REJECTED: "Binance 변경 거부",
  LEVERAGE_RESYNC_FAILED: "변경 후 동기화 실패",
  LEVERAGE_CONFIRMATION_FAILED: "변경값 확인 실패",
  ACCOUNT_LEVERAGE_NOT_YET_AVAILABLE: "계정에서 아직 사용 불가",
  REVERSE_NOT_ALLOWED: "반대 방향 진입 차단",
  INSUFFICIENT_MARGIN: "주문가능 잔고 부족",
};

export const liveBlockerLabel = (code: string) => LIVE_BLOCKER_LABELS[code] || code;

export const MARGIN_MODE_LABELS: Record<string, string> = {
  CROSSED: "교차 (Cross)", CROSS: "교차 (Cross)", ISOLATED: "격리 (Isolated)",
};

/** The one sentence the LIVE screen must always be able to say about itself. */
export const LIVE_AUTHORITY_NOTE =
  "LIVE에서는 Binance 응답이 정본입니다. 잔고·포지션·청산가·수수료·펀딩 모두 Binance 값을 그대로 표시합니다.";

export const LIVE_LOCK_NOTE =
  "실주문은 거래가능 상태인 동안에만 나갑니다. 서버 재시작·시간 만료·해제 중 하나라도 발생하면 다시 잠깁니다.";

/** Shown next to the arm control. States the three ways the window closes, because an operator
 *  who believes it stays open is the one who leaves an armed account unattended. */
export const ARM_NOTE =
  "거래 활성화는 이 서버 프로세스의 메모리에만 있습니다. 직접 해제하거나 서버가 재시작하면 " +
  "거래불가로 돌아가고, 시간이 지났다고 저절로 풀리지는 않습니다. AUTO는 활성화 여부와 무관하게 " +
  "실계좌 주문을 낼 수 없습니다.";

/** The one line the confirmation dialog has to say. Everything the operator needs in order to
 *  decide is in it: this is the real account, and orders from this screen reach it. */
export const ACTIVATE_CONFIRM_NOTE = "실제 Binance 계좌에서 주문이 실행됩니다.";

/** The operating default for BINANCE LIVE.
 *
 *  A policy, not an action. Nothing in this screen applies it: the panel reads whatever Binance
 *  reports and marks this value as the one operations settled on, and only a click sends the
 *  change. That separation is the whole point - a page that set the account to its own idea of
 *  a default on load would move an operator's margin and liquidation price without them asking,
 *  and a page load is not a decision.
 *
 *  Leverage is a margin setting. At 10x the same 0.001 BTC is still 0.001 BTC; what changes is
 *  how much of the wallet is held against it and how far the liquidation sits.
 */
export const LIVE_DEFAULT_LEVERAGE = 10;

/** Put on a flat symbol with nothing resting, once per arm session (crypto-terminal.tsx). */
export const LIVE_DEFAULT_MARGIN_TYPE = "ISOLATED" as const;

export const LIVE_LEVERAGE_POLICY_NOTE =
  `운영 기본은 격리 · ${LIVE_DEFAULT_LEVERAGE}x입니다. 거래를 활성화하면 포지션과 주문이 없는 ` +
  `종목에 한 번 맞추고, 그 뒤에 직접 고른 값은 다음 활성화까지 그대로 둡니다.`;

/** Shown before the server's own `margin_type_note` has arrived. */
export const MARGIN_MODE_READONLY_NOTE =
  "마진 모드는 포지션과 열린 주문이 없을 때만 바꿀 수 있습니다. 종목마다 따로 적용됩니다.";


/** The price lines the LIVE chart draws, taken from Binance and from nowhere else.
 *
 *  This exists because the LIVE screen was drawing the *paper* account's lines. The chart panel
 *  is shared with the paper terminal, and it built its overlays from the paper terminal state it
 *  was handed, so the blue 진입 line on a LIVE screen was the paper engine's `avg_entry` and the
 *  Mark line was the paper feed's Bybit mark. Two accounts, one canvas: on 2026-10-02 the paper
 *  account held LONG 0.106 at 83,962.30 while Binance held SHORT 0.080 at 83,938.05, and the
 *  line drawn was the first of those.
 *
 *  So the authority is stated here rather than inferred: `positionRisk.entryPrice`,
 *  `positionRisk.liquidationPrice` and the Binance mark, passed through `num` and never
 *  computed. There is no averaging of fills, no price read off a candle and no paper figure in
 *  reach of this function - it cannot see one.
 *
 *  The lifecycle falls out of that. Flat means no `entry` and no `liquidation` in the list, and
 *  the chart removes any line whose id is absent. A re-entry is a new `entryPrice` on the next
 *  account poll. A same-side add-on is the weighted `entryPrice` Binance reports after the REST
 *  reconcile, so the line moves to the real average without this file averaging anything. A
 *  timeframe switch replaces the candles and not the overlays, which are props.
 */
export function liveOverlays(account: LiveAccount | null | undefined): ChartOverlay[] {
  const overlays: ChartOverlay[] = [];
  if (!account) return overlays;
  const position = account.position;
  // Binance's mark, not the chart feed's. The candles are still the paper screen's exchange in
  // V1 and are labelled as such; the lines an operator reads against their own position must
  // all come from one account or the distances between them mean nothing.
  const mark = num(position?.mark_price ?? null) ?? num(account.mark?.mark_price ?? null);
  if (mark != null) overlays.push({ id: "mark", price: mark, label: "Mark", kind: "MARK" });
  if (!position || position.is_flat) return overlays;
  const entry = num(position.entry_price);
  if (entry != null && entry > 0) {
    overlays.push({ id: "entry", price: entry, label: "평균진입", kind: "ENTRY" });
  }
  const liquidation = num(position.liquidation_price);
  if (liquidation != null && liquidation > 0) {
    overlays.push({ id: "liquidation", price: liquidation, label: "청산", kind: "LIQUIDATION" });
  }
  return overlays;
}

/** What the LIVE chart's candles actually are, said on screen beside them. */
export const LIVE_CHART_SOURCE_NOTE =
  "차트 캔들은 페이퍼 피드(Bybit)입니다. 진입·청산·Mark 선은 Binance 실포지션 값입니다.";


/** The leverage an OPEN on `side` is priced at, as the confirmation states it.
 *
 *  The server prices margin at min(configured, the band's maximum). When the band caps the
 *  setting the sentence says both, so the operator confirming the order reads the leverage the
 *  margin was actually computed at rather than the account setting. */
export function liveLeverageLabel(configured: string | null | undefined,
                                  side?: Pick<LiveSideSizing, "leverage" | "configured_leverage"
                                    | "bracket_max_leverage" | "leverage_capped_by_bracket"> | null): string | null {
  const setting = configured ?? side?.configured_leverage ?? null;
  if (side?.leverage_capped_by_bracket && side.leverage != null) {
    return `${Number(side.leverage)}x (설정 ${Number(setting)}x · 구간 최대 ${Number(side.bracket_max_leverage)}x)`;
  }
  return setting != null ? `${Number(setting)}x` : null;
}
