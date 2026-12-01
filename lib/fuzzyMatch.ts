// 全角英数→半角
function toHankaku(str: string): string {
  return str
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/　/g, " ");
}

// ひらがな→カタカナ
function toKatakana(str: string): string {
  return str.replace(/[\u3041-\u3096]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) + 0x60)
  );
}

// ローマ字→カタカナ（長音符・促音は無視して読み変換）
function romajiToKatakana(str: string): string {
  let s = str;
  const r: [RegExp, string][] = [
    // 3文字パターン優先
    [/sha/g, "シャ"], [/shi/g, "シ"], [/shu/g, "シュ"], [/she/g, "シェ"], [/sho/g, "ショ"],
    [/chi/g, "チ"], [/cha/g, "チャ"], [/chu/g, "チュ"], [/che/g, "チェ"], [/cho/g, "チョ"],
    [/tsu/g, "ツ"],
    [/kya/g, "キャ"], [/kyu/g, "キュ"], [/kyo/g, "キョ"],
    [/nya/g, "ニャ"], [/nyu/g, "ニュ"], [/nyo/g, "ニョ"],
    [/hya/g, "ヒャ"], [/hyu/g, "ヒュ"], [/hyo/g, "ヒョ"],
    [/mya/g, "ミャ"], [/myu/g, "ミュ"], [/myo/g, "ミョ"],
    [/rya/g, "リャ"], [/ryu/g, "リュ"], [/ryo/g, "リョ"],
    [/gya/g, "ギャ"], [/gyu/g, "ギュ"], [/gyo/g, "ギョ"],
    [/bya/g, "ビャ"], [/byu/g, "ビュ"], [/byo/g, "ビョ"],
    [/pya/g, "ピャ"], [/pyu/g, "ピュ"], [/pyo/g, "ピョ"],
    [/ja/g, "ジャ"], [/ji/g, "ジ"], [/ju/g, "ジュ"], [/je/g, "ジェ"], [/jo/g, "ジョ"],
    // 2文字パターン
    [/ka/g, "カ"], [/ki/g, "キ"], [/ku/g, "ク"], [/ke/g, "ケ"], [/ko/g, "コ"],
    [/ga/g, "ガ"], [/gi/g, "ギ"], [/gu/g, "グ"], [/ge/g, "ゲ"], [/go/g, "ゴ"],
    [/sa/g, "サ"], [/su/g, "ス"], [/se/g, "セ"], [/so/g, "ソ"],
    [/za/g, "ザ"], [/zu/g, "ズ"], [/ze/g, "ゼ"], [/zo/g, "ゾ"],
    [/ta/g, "タ"], [/te/g, "テ"], [/to/g, "ト"],
    [/da/g, "ダ"], [/de/g, "デ"], [/do/g, "ド"],
    [/na/g, "ナ"], [/ni/g, "ニ"], [/nu/g, "ヌ"], [/ne/g, "ネ"], [/no/g, "ノ"],
    [/ha/g, "ハ"], [/hi/g, "ヒ"], [/fu/g, "フ"], [/hu/g, "フ"], [/he/g, "ヘ"], [/ho/g, "ホ"],
    [/ma/g, "マ"], [/mi/g, "ミ"], [/mu/g, "ム"], [/me/g, "メ"], [/mo/g, "モ"],
    [/ya/g, "ヤ"], [/yu/g, "ユ"], [/yo/g, "ヨ"],
    [/ra/g, "ラ"], [/ri/g, "リ"], [/ru/g, "ル"], [/re/g, "レ"], [/ro/g, "ロ"],
    [/wa/g, "ワ"], [/wo/g, "ヲ"],
    [/ba/g, "バ"], [/bi/g, "ビ"], [/bu/g, "ブ"], [/be/g, "ベ"], [/bo/g, "ボ"],
    [/pa/g, "パ"], [/pi/g, "ピ"], [/pu/g, "プ"], [/pe/g, "ペ"], [/po/g, "ポ"],
    // n処理（母音の前以外はン）
    [/nn/g, "ン"], [/n(?=[^aiueo]|$)/g, "ン"],
    // 単独母音
    [/a/g, "ア"], [/i/g, "イ"], [/u/g, "ウ"], [/e/g, "エ"], [/o/g, "オ"],
  ];
  for (const [pat, rep] of r) s = s.replace(pat, rep);
  return s;
}

// 完全正規化：全角→半角 → 小文字 → ひらがな→カタカナ → ローマ字→カタカナ
function fullNormalize(str: string): string {
  return romajiToKatakana(toKatakana(toHankaku(str.trim().toLowerCase())));
}

export function isFuzzyMatch(a: string, b: string): boolean {
  const x = fullNormalize(a);
  const y = fullNormalize(b);
  if (!x || !y) return false;

  // 部分一致（前方一致・後方一致・含む）
  if (x.includes(y) || y.includes(x)) return true;

  // バイグラム類似度（Dice係数）
  const getBigrams = (str: string): Set<string> => {
    const s = new Set<string>();
    for (let i = 0; i < str.length - 1; i++) s.add(str.slice(i, i + 2));
    return s;
  };
  const bx = getBigrams(x);
  const by = getBigrams(y);
  if (bx.size === 0 || by.size === 0) return false;
  let common = 0;
  bx.forEach((bg) => { if (by.has(bg)) common++; });
  return (2 * common) / (bx.size + by.size) >= 0.35;
}

// ── 「これですか？」候補用 ─────────────────────────────
// 手書きやうろ覚えの入力でも登録済みの言葉に当てるための並べ替え。
// 全角/半角・大文字/小文字・ひらがな/カタカナ・空白の違いは同じとみなし、
// 1文字だけ違う（手書きの読み違いなど）ものも候補に入れる。

// 比較用の正規化（ローマ字変換はしない：VVF などの型番が崩れないように）
export function matchKey(str: string): string {
  return toKatakana(String(str ?? "").normalize("NFKC").toUpperCase())
    .replace(/ヶ/g, "ケ")
    .replace(/ヵ/g, "カ")
    .replace(/[\s・･]/g, "");
}

// 編集距離（max を超えたら打ち切り）
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

// 1文字違いで当たるか。
// ・全体が同じ長さ（±1）で1文字違い（2文字以上の言葉）
// ・入力が候補の先頭と1文字違い（2文字以上）
// ・3文字以上の入力が、候補の一部と1文字違い
function nearlyContains(q: string, v: string): boolean {
  if (q.length < 2) return false;
  if (editDistance(q, v, 1) <= 1) return true;
  // 先頭が1文字違い（「中鳥」→「中島 悠介」など）
  if (editDistance(q, v.slice(0, q.length), 1) <= 1) return true;
  if (q.length < 3) return false;
  for (let len = q.length - 1; len <= q.length + 1; len++) {
    for (let i = 0; i + len <= v.length; i++) {
      if (editDistance(q, v.slice(i, i + len), 1) <= 1) return true;
    }
  }
  return false;
}

// 入力と候補の近さ。小さいほど近い。当たらなければ -1
// 0 完全一致 / 1 前方一致 / 2 含む / 3 1文字違い / 4 似ている
export function matchScore(query: string, candidate: string): number {
  const q = matchKey(query);
  const v = matchKey(candidate);
  if (!q || !v) return -1;
  if (v === q) return 0;
  if (v.startsWith(q)) return 1;
  if (v.includes(q)) return 2;
  if (nearlyContains(q, v)) return 3;
  if (q.length >= 2 && isFuzzyMatch(query, candidate)) return 4;
  return -1;
}

// 候補を近い順に並べる。texts は1つの候補を表す文字（部材なら種類・メーカー・詳細）
export function rankByMatch<T>(query: string, items: T[], texts: (item: T) => string[], max = 30): T[] {
  if (!query.trim()) return [];
  const scored: { item: T; score: number; i: number }[] = [];
  items.forEach((item, i) => {
    let best = -1;
    for (const t of texts(item)) {
      if (!t) continue;
      const s = matchScore(query, t);
      if (s >= 0 && (best < 0 || s < best)) best = s;
    }
    if (best >= 0) scored.push({ item, score: best, i });
  });
  scored.sort((a, b) => a.score - b.score || a.i - b.i);
  return scored.slice(0, max).map((s) => s.item);
}
