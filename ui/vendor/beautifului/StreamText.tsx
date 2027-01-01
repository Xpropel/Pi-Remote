"use client";

import { useEffect, useEffectEvent, useMemo, useState } from "react";

/* ─────────────────────────────────────────────────────────
 * STREAM TEXT — reusable streaming primitive
 * Reveals characters quickly (fast, like a real token stream);
 * the leading edge resolves out of a soft blur, and the caret
 * stays solid while streaming, then blinks once the text
 * settles. Inherits typography from its context, so it drops
 * into any text surface (Selection Actions, chat, etc.).
 * ───────────────────────────────────────────────────────── */

export function StreamText({
  text,
  charsPerTick = 2,
  tickMs = 9,
  blurTail = 6,
  caret = true,
  className,
  onProgress,
  onDone,
}: {
  text: string;
  /** characters revealed per tick — higher is faster */
  charsPerTick?: number;
  /** interval between reveals, ms */
  tickMs?: number;
  /** how many trailing characters carry the soft blur edge */
  blurTail?: number;
  /** render the caret (solid while streaming, blinks once idle) */
  caret?: boolean;
  className?: string;
  /** fires each tick — useful for re-anchoring UI to reflowing text */
  onProgress?: () => void;
  /** fires once the full string is shown */
  onDone?: () => void;
}) {
  // A replacement starts empty on its first render. Prop-only callback
  // changes must neither restart the reveal nor leak an uncommitted handler.
  const run = useMemo(() => ({ text, charsPerTick, tickMs }), [text, charsPerTick, tickMs]);
  const [frame, setFrame] = useState<{ run: typeof run; end: number } | null>(null);
  const notify = useEffectEvent((finished: boolean) => {
    onProgress?.();
    if (finished) onDone?.();
  });

  useEffect(() => {
    const step = Number.isFinite(run.charsPerTick) ? Math.max(1, Math.trunc(run.charsPerTick)) : 2;
    let end = 0;
    const id = setInterval(() => {
      // Advance by Unicode code points without rescanning the whole prefix.
      for (let n = 0; n < step && end < run.text.length; n++) {
        end += run.text.codePointAt(end)! > 0xffff ? 2 : 1;
      }
      const finished = end >= run.text.length;
      if (finished) clearInterval(id);
      setFrame({ run, end });
      notify(finished);
    }, run.tickMs);
    return () => clearInterval(id);
  }, [run]);

  const end = frame?.run === run ? frame.end : 0;
  const streaming = end < text.length;
  let split = end;
  if (streaming) {
    for (let n = 0; n < blurTail && split > 0; n++) {
      split -= split > 1 && text.codePointAt(split - 2)! > 0xffff ? 2 : 1;
    }
  }

  return (
    <span className={className}>
      {text.slice(0, split)}
      {split < end && (
        <span className="stream-tail">{text.slice(split, end)}</span>
      )}
      {caret && (
        <span
          aria-hidden
          className={`stream-caret${streaming ? " is-streaming" : ""}`}
        />
      )}
    </span>
  );
}
