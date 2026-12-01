// 手書きの線を文字に変える（Google の手書き入力の読み取りを使う）。
// 送るのは書いた線の座標だけで、画像や入力欄の内容・ログイン情報は送らない。
// 公式に提供されているサービスではないため、使えなくなった時は空の結果を返す。

export type Stroke = { xs: number[]; ys: number[]; ts: number[] };

const ENDPOINT = "https://inputtools.google.com/request?ime=handwriting&app=inventory&cs=1&oe=UTF-8";

export async function recognizeHandwriting(
  strokes: Stroke[],
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<string[]> {
  if (strokes.length === 0) return [];
  const body = {
    options: "enable_pre_space",
    requests: [
      {
        writing_guide: { writing_area_width: Math.round(width), writing_area_height: Math.round(height) },
        ink: strokes.map((s) => [s.xs.map(Math.round), s.ys.map(Math.round), s.ts]),
        language: "ja",
        max_num_results: 10,
        max_completions: 0,
      },
    ],
  };
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (!Array.isArray(json) || json[0] !== "SUCCESS") throw new Error("認識できませんでした");
  const list = json?.[1]?.[0]?.[1];
  if (!Array.isArray(list)) return [];
  // 同じ文字の重複を除く
  return [...new Set(list.filter((c: unknown): c is string => typeof c === "string" && c.trim() !== ""))];
}
