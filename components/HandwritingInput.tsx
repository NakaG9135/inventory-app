"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { recognizeHandwriting, type Stroke } from "@/lib/handwriting";

// 入力方法（キーボード / 手書き）の切り替えと、画面下に出す手書きパッド。
// 使い方：
//   const hw = useHandwritingInput("report");
//   <input {...hw.bind("site", "現場名", siteName, setSiteName)} ... />
//   {hw.toggle} … 切り替えボタン、{hw.pad} … 手書きパッド（ページの最後に置く）
// 手書きモードでは入力欄を押しても端末のキーボードは出ず、画面下の枠に指やペンで書く。
// 書いた字は自動で読み取られ、候補を押すと入力欄のカーソル位置に入る。

type Field = { label: string; value: string; set: (v: string) => void };
type TextEl = HTMLInputElement | HTMLTextAreaElement;

const STORAGE_KEY = "inputMode:";

export function useHandwritingInput(scope: string) {
  const [enabled, setEnabledState] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const fields = useRef<Record<string, Field>>({});
  const activeEl = useRef<TextEl | null>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    try {
      setEnabledState(localStorage.getItem(STORAGE_KEY + scope) === "hand");
    } catch {}
  }, [scope]);

  const setEnabled = (on: boolean) => {
    setEnabledState(on);
    try {
      localStorage.setItem(STORAGE_KEY + scope, on ? "hand" : "keyboard");
    } catch {}
    if (!on) setActiveKey(null);
  };

  // 入力欄に付ける属性。onFocus / onBlur は既存の処理とぶつからないよう capture で受ける
  const bind = (key: string, label: string, value: string, set: (v: string) => void) => {
    fields.current[key] = { label, value, set };
    return {
      inputMode: enabled ? ("none" as const) : undefined,
      onFocusCapture: (e: React.FocusEvent<TextEl>) => {
        if (!enabled) return;
        if (blurTimer.current) clearTimeout(blurTimer.current);
        activeEl.current = e.currentTarget;
        setActiveKey(key);
        const el = e.currentTarget;
        // パッドに隠れないよう入力欄を画面の上の方へ
        setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
      },
      onBlurCapture: () => {
        if (!enabled) return;
        if (blurTimer.current) clearTimeout(blurTimer.current);
        blurTimer.current = setTimeout(() => setActiveKey((k) => (k === key ? null : k)), 200);
      },
    };
  };

  const editActive = useCallback((edit: (v: string, start: number, end: number) => { value: string; caret: number }) => {
    const key = activeKey;
    const el = activeEl.current;
    if (!key || !fields.current[key]) return;
    const f = fields.current[key];
    const v = f.value ?? "";
    const start = el?.selectionStart ?? v.length;
    const end = el?.selectionEnd ?? v.length;
    const r = edit(v, Math.min(start, v.length), Math.min(end, v.length));
    f.set(r.value);
    requestAnimationFrame(() => {
      if (!el) return;
      try {
        if (document.activeElement !== el) el.focus({ preventScroll: true });
        el.setSelectionRange(r.caret, r.caret);
      } catch {}
    });
  }, [activeKey]);

  const insert = useCallback((text: string) => {
    editActive((v, s, e) => ({ value: v.slice(0, s) + text + v.slice(e), caret: s + text.length }));
  }, [editActive]);

  const backspace = useCallback(() => {
    editActive((v, s, e) => {
      if (s !== e) return { value: v.slice(0, s) + v.slice(e), caret: s };
      if (s === 0) return { value: v, caret: 0 };
      // サロゲートペア（絵文字・一部の漢字）を壊さない
      const before = Array.from(v.slice(0, s));
      before.pop();
      const head = before.join("");
      return { value: head + v.slice(s), caret: head.length };
    });
  }, [editActive]);

  const close = () => {
    activeEl.current?.blur();
    setActiveKey(null);
  };

  const toggle = (
    <div className="inline-flex rounded-lg border overflow-hidden text-sm shrink-0" role="group" aria-label="入力方法">
      <button type="button" onClick={() => setEnabled(false)}
        className={`px-3 py-1.5 ${!enabled ? "bg-blue-500 text-white font-bold" : "bg-white text-gray-600 hover:bg-gray-50"}`}>
        ⌨ キーボード
      </button>
      <button type="button" onClick={() => setEnabled(true)}
        className={`px-3 py-1.5 border-l ${enabled ? "bg-blue-500 text-white font-bold" : "bg-white text-gray-600 hover:bg-gray-50"}`}>
        ✍ 手書き
      </button>
    </div>
  );

  const open = enabled && activeKey !== null && !!fields.current[activeKey];
  const isTextarea = activeEl.current?.tagName === "TEXTAREA";

  const pad = open ? (
    <HandwritingPad
      label={fields.current[activeKey!].label}
      multiline={isTextarea}
      onInsert={insert}
      onBackspace={backspace}
      onClose={close}
    />
  ) : null;

  return { enabled, setEnabled, bind, toggle, pad, padOpen: open };
}

type PadProps = {
  label: string;
  multiline: boolean;
  onInsert: (text: string) => void;
  onBackspace: () => void;
  onClose: () => void;
};

function HandwritingPad({ label, multiline, onInsert, onBackspace, onClose }: PadProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const strokes = useRef<Stroke[]>([]);
  const drawing = useRef<Stroke | null>(null);
  const t0 = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aborter = useRef<AbortController | null>(null);
  const [candidates, setCandidates] = useState<string[]>([]);
  const [status, setStatus] = useState<"idle" | "busy" | "error">("idle");
  const [hasInk, setHasInk] = useState(false);

  // キャンバスの大きさを画面幅に合わせる（高精細画面でもにじまないように）
  useEffect(() => {
    const resize = () => {
      const c = canvasRef.current;
      const w = wrapRef.current;
      if (!c || !w) return;
      const dpr = window.devicePixelRatio || 1;
      const width = w.clientWidth;
      const height = Math.min(220, Math.max(150, Math.round(window.innerHeight * 0.26)));
      c.style.width = `${width}px`;
      c.style.height = `${height}px`;
      c.width = Math.round(width * dpr);
      c.height = Math.round(height * dpr);
      redraw();
    };
    resize();
    window.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      if (timer.current) clearTimeout(timer.current);
      aborter.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const redraw = () => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    // 書く目安の線
    const h = c.height / dpr;
    ctx.strokeStyle = "#e5e7eb";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(8, h * 0.5);
    ctx.lineTo(c.width / dpr - 8, h * 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = 3.5;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const all = drawing.current ? [...strokes.current, drawing.current] : strokes.current;
    for (const s of all) {
      ctx.beginPath();
      s.xs.forEach((x, i) => (i === 0 ? ctx.moveTo(x, s.ys[i]) : ctx.lineTo(x, s.ys[i])));
      if (s.xs.length === 1) ctx.lineTo(s.xs[0] + 0.1, s.ys[0]);
      ctx.stroke();
    }
  };

  const recognize = () => {
    const c = canvasRef.current;
    if (!c || strokes.current.length === 0) return;
    aborter.current?.abort();
    const ac = new AbortController();
    aborter.current = ac;
    setStatus("busy");
    recognizeHandwriting(strokes.current, c.clientWidth, c.clientHeight, ac.signal)
      .then((list) => {
        if (ac.signal.aborted) return;
        setCandidates(list.slice(0, 10));
        setStatus("idle");
      })
      .catch(() => {
        if (ac.signal.aborted) return;
        setCandidates([]);
        setStatus("error");
      });
  };

  const clear = () => {
    strokes.current = [];
    drawing.current = null;
    aborter.current?.abort();
    if (timer.current) clearTimeout(timer.current);
    setCandidates([]);
    setStatus("idle");
    setHasInk(false);
    redraw();
  };

  const undoStroke = () => {
    strokes.current = strokes.current.slice(0, -1);
    redraw();
    setHasInk(strokes.current.length > 0);
    if (strokes.current.length === 0) clear();
    else recognize();
  };

  const pick = (text: string) => {
    onInsert(text);
    clear();
  };

  const point = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  const onDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    if (timer.current) clearTimeout(timer.current);
    if (strokes.current.length === 0) t0.current = Date.now();
    const p = point(e);
    drawing.current = { xs: [p.x], ys: [p.y], ts: [Date.now() - t0.current] };
    setHasInk(true);
    redraw();
  };
  const onMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawing.current) return;
    e.preventDefault();
    const p = point(e);
    const s = drawing.current;
    const lx = s.xs[s.xs.length - 1];
    const ly = s.ys[s.ys.length - 1];
    if (Math.abs(p.x - lx) + Math.abs(p.y - ly) < 1.5) return;
    s.xs.push(p.x);
    s.ys.push(p.y);
    s.ts.push(Date.now() - t0.current);
    redraw();
  };
  const onUp = () => {
    if (!drawing.current) return;
    strokes.current = [...strokes.current, drawing.current];
    drawing.current = null;
    redraw();
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(recognize, 350);
  };

  const btn = "px-2.5 py-2 rounded border bg-white text-sm text-gray-700 active:bg-gray-100 shrink-0";

  return (
    <div
      className="fixed inset-x-0 bottom-0 z-40 bg-gray-100 border-t shadow-[0_-4px_12px_rgba(0,0,0,0.08)] pb-[env(safe-area-inset-bottom)]"
      // パッドを触っても入力欄からフォーカスが外れないように
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="max-w-3xl mx-auto px-2 pt-2">
        <div className="flex items-center gap-2 mb-1.5">
          <span className="text-xs text-gray-500 truncate">✍ 手書き：<b className="text-gray-700">{label}</b></span>
          <span className="flex-1" />
          <button type="button" onClick={onClose} className="text-xs text-gray-500 px-2 py-1 shrink-0">閉じる ✕</button>
        </div>

        {/* 候補 */}
        <div className="flex gap-1.5 overflow-x-auto min-h-[44px] items-center mb-1.5">
          {candidates.length > 0 ? (
            candidates.map((c, i) => (
              <button key={`${c}|${i}`} type="button" onClick={() => pick(c)}
                className={`px-3 py-2 rounded-lg border text-base whitespace-nowrap shrink-0 ${i === 0 ? "bg-blue-500 text-white border-blue-500 font-bold" : "bg-white text-gray-800"}`}>
                {c}
              </button>
            ))
          ) : (
            <span className="text-xs text-gray-400 px-1">
              {status === "busy" ? "読み取り中…" : status === "error" ? "読み取れませんでした。通信を確認して、もう一度書いてください" : hasInk ? "" : "下の枠に書くと、ここに文字の候補が出ます。押すと入力されます"}
            </span>
          )}
        </div>

        <div ref={wrapRef} className="bg-white rounded-lg border overflow-hidden">
          <canvas
            ref={canvasRef}
            className="block touch-none select-none"
            onPointerDown={onDown}
            onPointerMove={onMove}
            onPointerUp={onUp}
            onPointerCancel={onUp}
          />
        </div>

        <div className="flex gap-1.5 py-2 overflow-x-auto">
          <button type="button" onClick={undoStroke} disabled={!hasInk} className={`${btn} disabled:opacity-40`}>1画戻す</button>
          <button type="button" onClick={clear} disabled={!hasInk} className={`${btn} disabled:opacity-40`}>書き直す</button>
          <span className="flex-1" />
          <button type="button" onClick={() => onInsert("　")} className={btn}>空白</button>
          {multiline && <button type="button" onClick={() => onInsert("\n")} className={btn}>改行</button>}
          <button type="button" onClick={onBackspace} className={btn} aria-label="1文字消す">⌫ 消す</button>
        </div>
      </div>
    </div>
  );
}
