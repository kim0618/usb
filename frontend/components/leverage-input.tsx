"use client";

import { useState } from "react";

/** A typed leverage, beside the step buttons, for a value the row does not offer (7x, 25x).
 *
 *  It only checks that the figure is a whole number from 1 to the ceiling on screen; the server
 *  validates it again and Binance (LIVE) or the engine (PAPER) has the last word, so the value
 *  shown afterwards is still the one that came back, never the one typed. */
export function LeverageInput({ max, disabled, onSubmit, testId, custom }: {
  max: number | null;
  /** The setting in force when no step button shows it (7x, 25x): named here, since otherwise
   *  the row would show nothing selected. Null when a step button already carries it. */
  custom?: number | null;
  disabled?: boolean;
  onSubmit: (leverage: number) => void;
  testId: string;
}) {
  const [text, setText] = useState("");
  const value = Number(text);
  const whole = text.trim() !== "" && Number.isInteger(value) && value >= 1;
  const aboveMax = whole && max != null && value > max;
  const ok = whole && !aboveMax;
  const hint = text.trim() === "" ? null
    : !whole ? "1 이상의 정수만 입력할 수 있습니다."
    : aboveMax ? `최대 ${max}x까지 입력할 수 있습니다.` : null;

  const submit = () => {
    if (!ok || disabled) return;
    onSubmit(value);
    setText("");
  };

  return (
    <div className="mt-2">
      <form className="flex items-center gap-1.5" data-testid={testId}
        onSubmit={event => { event.preventDefault(); submit(); }}>
        <input type="number" inputMode="numeric" min={1} max={max ?? undefined} step={1}
          value={text} disabled={disabled} placeholder="직접 입력"
          aria-label="레버리지 직접 입력" data-testid={`${testId}-field`}
          onChange={event => setText(event.target.value)}
          className="h-8 w-24 rounded-md border border-line bg-transparent px-2 text-xs tabular-nums
            text-foreground disabled:cursor-not-allowed disabled:opacity-40" />
        <span className="text-xs text-muted">x</span>
        <button type="submit" disabled={disabled || !ok} data-testid={`${testId}-apply`}
          className="h-8 rounded-md border border-line px-2.5 text-xs font-bold text-muted
            hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40">적용</button>
        {custom != null && (
          <span className="ml-1 rounded-md border border-danger bg-danger-soft px-2 py-1 text-xs font-bold
            tabular-nums text-danger" data-testid={`${testId}-current`}>현재 {custom}x</span>
        )}
      </form>
      {hint && <p className="mt-1 text-[11px] text-warning" data-testid={`${testId}-hint`}>{hint}</p>}
    </div>
  );
}
