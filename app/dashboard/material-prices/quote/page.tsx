"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from "react";
import NoteLines from "@/components/NoteLines";
import QuoteConditionsForm from "@/components/QuoteConditionsForm";
import { usePermissions } from "@/components/PermissionsProvider";
import SuggestInput, { type SuggestOption } from "@/components/SuggestInput";
import { LEVEL_EDIT, LEVEL_OPERATE, LEVEL_VIEW } from "@/lib/permissions";
import { supabase } from "@/lib/supabaseClient";
import { calcCover, calcGroup, isBlankItem, withAutoItems } from "@/lib/quote/calc";
import {
  EMPTY_CONDITIONS,
  conditionParts,
  draftFromCase,
  rankCases,
  type CaseConditions,
  type CaseGroup,
  type MatchLevel,
  type QuoteCaseInfo,
} from "@/lib/quote/cases";
import { fetchAllCaseGroups, fetchCase, fetchCaseEditor, fetchCaseInfos, registerQuotePrices, saveQuoteCase } from "@/lib/quote/caseStore";
import { buildCatalog, learnPairs, mainUnit, nameOptions, noteOptions, specOptions } from "@/lib/quote/catalog";
import {
  addItem,
  blankGroup,
  changeSection,
  cloneGroup,
  commitMaterial,
  fillUnit,
  moveGroup,
  moveItem,
  removeItem,
  renumber,
  reprice,
  stepGroup,
  stepItem,
  syncLinkedQty,
} from "@/lib/quote/edit";
import { buildQuoteWorkbook, quoteFileName } from "@/lib/quote/exportExcel";
import { displayText, normKey } from "@/lib/quote/normalize";
import { newId, parseDraftWorkbook } from "@/lib/quote/parseDraft";
import {
  caseFromEditor,
  conditionsOf,
  infoOf,
  mergeConditions,
  openQuote,
  pricesToRegister,
  quoteSourceName,
  snapshotOf,
  type EditorState,
  type PriceRegistration,
} from "@/lib/quote/saved";
import { fetchCompanyLines, storeCompanyLines } from "@/lib/quote/settingsStore";
import {
  applyPriceTable,
  buildPriceIndex,
  suggestPrices,
  type PriceCandidate,
  type PriceIndex,
  type PriceRow,
} from "@/lib/quote/prices";
import {
  DEFAULT_SETTINGS,
  EMPTY_FIXED_REMARKS,
  SALE_TYPES,
  SECTION_LABELS,
  type CoverExtra,
  type CoverInfo,
  type FixedKey,
  type FixedRemarks,
  type QuoteGroup,
  type QuoteItem,
  type QuoteSettings,
  type SaleType,
  type Section,
} from "@/lib/quote/types";

// 自社情報：DBの既定値（quote_settings）→ このブラウザに覚えたもの → 下の既定値 の順に使う。
// 口座番号はリポジトリに置かないので、下の既定値では取引銀行・口座の行は空
const COMPANY_STORAGE_KEY = "quote.companyLines";
const DEFAULT_COMPANY_LINES = [
  "　　　札幌市白石区菊水5条2丁目4-5",
  "　　丸弘佐々木電設株式会社",
  "　　　電　　　話　　（011）832-8551",
  "",
  "",
  "　　　 登録番号　　T9-4300-0102-3675",
];

// 表紙によく入る行（過去の見積りから）
const EXTRA_PRESETS: Omit<CoverExtra, "id">[] = [
  { name: "運搬費", spec: "", unit: "回", qty: 2, unitPrice: 3000 },
  { name: "運搬費", spec: "4ｔユニック車", unit: "回", qty: 2, unitPrice: 30000 },
  { name: "普通運搬費", spec: "", unit: "回", qty: 2, unitPrice: 3000 },
  { name: "北電申請書類作成・提出", spec: "", unit: "件", qty: 1, unitPrice: 20000 },
];

const SECTIONS: Section[] = ["material", "labor", "other"];
const UNITS = ["ｍ", "本", "台", "面", "ヶ所", "ケ", "組", "式", "回", "件", "基", "台月", "ヶ月"];

const yen = (n: number) => `¥${Math.round(n).toLocaleString("ja-JP")}`;
const num = (n: number | null) => (n === null ? "" : n.toLocaleString("ja-JP"));

// 見積書の決まった行と、金額を直接入れた時に入れる設定
const OVERRIDE_KEY: Record<FixedKey, "removalOverride" | "overheadOverride" | "welfareOverride"> = {
  removal: "removalOverride",
  overhead: "overheadOverride",
  welfare: "welfareOverride",
};

function regSummary(rows: PriceRegistration[]): string {
  const parts = ["材料費", "労務費", "その他"]
    .map((c) => [c, rows.filter((r) => r.category === c).length] as const)
    .filter(([, n]) => n > 0)
    .map(([c, n]) => `${c} ${n}件`);
  const noPrice = rows.filter((r) => !(r.unit_price > 0)).length;
  return parts.length > 0 ? parts.join("・") + (noPrice > 0 ? `（うち単価なし ${noPrice}件）` : "") : "なし";
}

function todayString() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function loadCompanyLines(): string[] {
  try {
    const saved = localStorage.getItem(COMPANY_STORAGE_KEY);
    if (saved) {
      const lines = JSON.parse(saved);
      if (Array.isArray(lines)) return lines.map(String);
    }
  } catch {
    // 保存できない環境では既定値
  }
  return DEFAULT_COMPANY_LINES;
}

function saveCompanyLines(lines: string[]) {
  try {
    localStorage.setItem(COMPANY_STORAGE_KEY, JSON.stringify(lines));
  } catch {
    // 保存できなくても続行
  }
}

async function fetchAllPrices(): Promise<PriceRow[]> {
  const rows: PriceRow[] = [];
  const size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await supabase
      .from("material_prices")
      .select("id, category, name, specification, unit, unit_price, source_file, created_at, updated_at, sale_type, company_name, quote_case_id")
      .order("id")
      .range(from, from + size - 1);
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as PriceRow[]));
    if (!data || data.length < size) break;
  }
  return rows;
}

function SourceBadge({ item }: { item: QuoteItem }) {
  const base = "inline-block px-1.5 py-0.5 rounded text-xs whitespace-nowrap";
  switch (item.source) {
    case "draft":
      return <span className={`${base} bg-gray-100 text-gray-700`}>下書きの単価</span>;
    case "manual":
      return <span className={`${base} bg-blue-100 text-blue-700`}>手入力</span>;
    case "auto":
      return <span className={`${base} bg-purple-100 text-purple-700`}>自動計算</span>;
    case "none":
      return <span className={`${base} bg-red-100 text-red-700`}>単価表になし</span>;
    case "case":
      return (
        <span className={`${base} bg-orange-100 text-orange-800`} title={item.priceFile}>
          元の見積りの単価（{item.priceDate ?? "日付不明"}）
        </span>
      );
    case "saved":
      return (
        <span className={`${base} bg-teal-100 text-teal-800`} title={item.priceFile}>
          保存した単価 {item.priceDate ?? ""}
        </span>
      );
    case "table":
      if (item.stale) {
        return (
          <span className={`${base} bg-orange-100 text-orange-800`} title={item.priceFile}>
            要確認（{item.priceDate ? `${item.priceDate}の単価` : "日付不明"}）
          </span>
        );
      }
      if (item.priceSpec) {
        return (
          <span className={`${base} bg-amber-100 text-amber-800`} title={item.priceFile}>
            規格違い（{displayText(item.priceSpec)}）
          </span>
        );
      }
      return (
        <span className={`${base} bg-green-100 text-green-700`} title={item.priceFile}>
          単価表 {item.priceDate ?? ""}
        </span>
      );
  }
}

const MATCH_STYLES: Record<MatchLevel, string> = {
  same: "bg-green-100 text-green-800",
  near: "bg-yellow-100 text-yellow-800",
  diff: "bg-gray-100 text-gray-500 line-through",
  unknown: "bg-gray-50 text-gray-400",
};

export default function QuoteBuilderPage() {
  const { can } = usePermissions();
  const canPrices = can("material_prices", LEVEL_VIEW);
  const canCases = can("quote_cases", LEVEL_VIEW);
  const canSave = can("quote_cases", LEVEL_OPERATE);
  // 材料単価への登録（操作）と、上書きの時に前に登録した分を消す（編集）
  const canRegister = can("material_prices", LEVEL_OPERATE);
  const canReplace = can("material_prices", LEVEL_EDIT);
  const [priceRows, setPriceRows] = useState<PriceRow[] | null>(null);
  const index = useMemo<PriceIndex | null>(() => (priceRows ? buildPriceIndex(priceRows) : null), [priceRows]);
  const [priceError, setPriceError] = useState<string | null>(null);

  // 作り方：下書きExcelから / 似た見積りから
  const [mode, setMode] = useState<"draft" | "case">("draft");
  const [query, setQuery] = useState<CaseConditions>(EMPTY_CONDITIONS);
  const [caseInfos, setCaseInfos] = useState<QuoteCaseInfo[] | null>(null);
  const [casesError, setCasesError] = useState<string | null>(null);
  const [showMoreCases, setShowMoreCases] = useState(false);
  const [loadingCaseId, setLoadingCaseId] = useState<string | null>(null);
  const [baseCase, setBaseCase] = useState<QuoteCaseInfo | null>(null);
  const [startedNew, setStartedNew] = useState(false);
  // 「このまま開いて直す」で開いた見積り
  const [opened, setOpened] = useState<QuoteCaseInfo | null>(null);

  // 保存：上書き保存で置き換える見積り（開いた・元にした・保存した見積り）と、似た見積りを探す時の条件・メモ
  const [linked, setLinked] = useState<QuoteCaseInfo | null>(null);
  const [saveCond, setSaveCond] = useState<CaseConditions>(EMPTY_CONDITIONS);
  const [saveNote, setSaveNote] = useState("");
  const [showSaveCond, setShowSaveCond] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMsgs, setSaveMsgs] = useState<{ ok: boolean; text: string }[]>([]);
  const [registerPrices, setRegisterPrices] = useState(true);
  const [showRegList, setShowRegList] = useState(false);

  const [fileName, setFileName] = useState("");
  const [fileData, setFileData] = useState<ArrayBuffer | null>(null);
  const [sheetNames, setSheetNames] = useState<string[]>([]);
  const [sheetName, setSheetName] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);

  const [groups, setGroups] = useState<QuoteGroup[]>([]);
  const [cover, setCover] = useState<CoverInfo>({ client: "", title: "", companyLines: DEFAULT_COMPANY_LINES });
  // 自社情報の既定値（DBに保存したもの）。db＝DBに保存できる、local＝DBが使えないのでこのブラウザに覚える
  const [savedCompany, setSavedCompany] = useState<string[] | null>(null);
  const [companyStore, setCompanyStore] = useState<"loading" | "db" | "local">("loading");
  const [companyMsg, setCompanyMsg] = useState<string | null>(null);
  const [savingCompany, setSavingCompany] = useState(false);
  // 下書きのExcelを読んだり手で直したりした後は、後から届いたDBの既定値で上書きしない
  const companyEdited = useRef(false);
  const [date, setDate] = useState(todayString());
  const [coverNotes, setCoverNotes] = useState<string[]>([]);
  const [fixedRemarks, setFixedRemarks] = useState<FixedRemarks>(EMPTY_FIXED_REMARKS);
  const [extras, setExtras] = useState<CoverExtra[]>([{ id: newId("x"), ...EXTRA_PRESETS[0] }]);
  const [settings, setSettings] = useState<QuoteSettings>(DEFAULT_SETTINGS);
  const [showSettings, setShowSettings] = useState(false);
  // 保存した見積りを開いて設定が変わった時に、設定の入力欄を作り直す
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [openSuggest, setOpenSuggest] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  // 内訳を直す時の候補と、材料→労務の組み合わせ（見積り事例の内訳から覚える）
  const [caseGroups, setCaseGroups] = useState<CaseGroup[]>([]);
  const [caseGroupsError, setCaseGroupsError] = useState<string | null>(null);
  const [focusItemId, setFocusItemId] = useState<string | null>(null);
  // 行をドラッグで動かしている時：動かしている行と、落とす位置（どの行の上か下か）
  const [drag, setDrag] = useState<{ gid: string; id: string; section: Section } | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; below: boolean } | null>(null);
  // 工事区分をドラッグで動かしている時：動かしている工事区分と、落とす位置
  const [dragGroup, setDragGroup] = useState<string | null>(null);
  const [groupDropAt, setGroupDropAt] = useState<{ id: string; below: boolean } | null>(null);

  // 他の見積りから工事区分をコピー
  const [showCopy, setShowCopy] = useState(false);
  const [copySearch, setCopySearch] = useState("");
  const [copyFrom, setCopyFrom] = useState<QuoteCaseInfo | null>(null);
  const [copyGroups, setCopyGroups] = useState<QuoteGroup[] | null>(null);
  const [copySel, setCopySel] = useState<string[]>([]);
  const [copyLoading, setCopyLoading] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [copyReprice, setCopyReprice] = useState(true);
  const [copyAfter, setCopyAfter] = useState<string>("end"); // end＝最後に、それ以外＝その工事区分のidの後に
  const [copyMsg, setCopyMsg] = useState<string | null>(null);

  useEffect(() => {
    setCover((c) => ({ ...c, companyLines: loadCompanyLines() }));
    fetchCompanyLines()
      .then((lines) => {
        setCompanyStore("db");
        if (!lines) return;
        setSavedCompany(lines);
        if (!companyEdited.current) setCover((c) => ({ ...c, companyLines: lines }));
      })
      .catch(() => setCompanyStore("local"));
    fetchAllPrices()
      .then(setPriceRows)
      .catch((e) => setPriceError(`単価表の読み込みに失敗しました: ${e instanceof Error ? e.message : String(e)}`));
    // 事例の一覧は「似た見積りから」と宛先の候補に使う
    fetchCaseInfos()
      .then(setCaseInfos)
      .catch((e) => setCasesError(`見積り事例の読み込みに失敗しました: ${e instanceof Error ? e.message : String(e)}`));
    fetchAllCaseGroups()
      .then(setCaseGroups)
      .catch((e) =>
        setCaseGroupsError(`見積り事例を読めなかったため、労務の自動追加は使えません（${e instanceof Error ? e.message : String(e)}）`),
      );
  }, []);

  const catalog = useMemo(() => buildCatalog(index, caseGroups), [index, caseGroups]);
  const pairModel = useMemo(() => learnPairs(caseGroups), [caseGroups]);
  const noteOpts = useMemo(() => noteOptions(caseGroups, ["※支給品"]).map((n) => ({ value: n })), [caseGroups]);
  const nameOpts = useMemo(() => {
    const out = {} as Record<Section, SuggestOption[]>;
    for (const s of SECTIONS) out[s] = nameOptions(catalog, s).map((n) => ({ value: displayText(n.name), hint: mainUnit(n) }));
    return out;
  }, [catalog]);

  // 宛先の候補：登録済みの見積り事例の宛先（使った回数が多い順、同じなら新しい順）
  const clientOpts = useMemo(() => {
    const byKey = new Map<string, { value: string; count: number; latest: string }>();
    for (const c of caseInfos ?? []) {
      const value = c.client.trim();
      if (!value) continue;
      const key = normKey(value);
      const date = c.quoteDate ?? "";
      const hit = byKey.get(key);
      if (!hit) byKey.set(key, { value, count: 1, latest: date });
      else {
        hit.count += 1;
        if (date > hit.latest) Object.assign(hit, { value, latest: date });
      }
    }
    return [...byKey.values()]
      .sort((a, b) => b.count - a.count || b.latest.localeCompare(a.latest))
      .map((c): SuggestOption => ({ value: c.value, hint: `${c.count}件` }));
  }, [caseInfos]);

  const priceCount = index?.all.length ?? 0;

  const loadDraft = useCallback(
    (data: ArrayBuffer, sheet?: string) => {
      const parsed = parseDraftWorkbook(data, sheet);
      setSheetNames(parsed.sheetNames);
      setSheetName(parsed.sheetName);
      setWarnings(parsed.warnings);
      const withAuto = parsed.groups.map(withAutoItems);
      setGroups(
        index
          ? withAuto.map((g) => ({ ...g, items: applyPriceTable(g.items, index, settings.staleDays) }))
          : withAuto,
      );
      if (parsed.cover.companyLines) companyEdited.current = true;
      setCover((c) => ({
        client: parsed.cover.client ?? c.client,
        title: parsed.cover.title ?? c.title,
        companyLines: parsed.cover.companyLines ?? c.companyLines,
      }));
    },
    [index, settings.staleDays],
  );

  // 単価表の読み込みが後になった時・要確認の日数を変えた時に当てはめ直す
  useEffect(() => {
    if (!index) return;
    setGroups((gs) => gs.map((g) => ({ ...g, items: applyPriceTable(g.items, index, settings.staleDays) })));
  }, [index, settings.staleDays]);


  const ranked = useMemo(
    () => (caseInfos ? rankCases(query, caseInfos, showMoreCases ? 10 : 3) : []),
    [caseInfos, query, showMoreCases],
  );
  const hasQuery = conditionParts(query).length > 0;

  // 保存先（上書き保存で置き換える見積り）と、保存する時の条件・メモを決め直す
  const linkTo = (info: QuoteCaseInfo | null, cond: CaseConditions = EMPTY_CONDITIONS, note = "") => {
    setLinked(info);
    setSaveCond(cond);
    setSaveNote(note);
    setConfirmOverwrite(false);
    setSaveMsgs([]);
  };

  const loadCase = async (info: QuoteCaseInfo) => {
    if (!info.id) return;
    if (groups.length > 0 && !confirm("いま作っている内訳を、この見積りの内容で置き換えますか？")) return;
    setLoadingCaseId(`base:${info.id}`);
    try {
      const c = await fetchCase(info.id);
      const draft = draftFromCase(c, index, { durationMonths: query.durationMonths, staleDays: settings.staleDays });
      setGroups(draft.groups);
      setExtras(draft.extras);
      resetFixedRows();
      setWarnings(draft.messages);
      setBaseCase(info);
      setOpened(null);
      linkTo(info, mergeConditions(info, query));
      setStartedNew(false);
      setFileName("");
      setFileData(null);
      setSheetNames([]);
      setTimeout(() => document.getElementById("quote-cover")?.scrollIntoView({ behavior: "smooth" }), 50);
    } catch (e) {
      alert(`見積りの読み込みに失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoadingCaseId(null);
    }
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    try {
      const data = await file.arrayBuffer();
      setFileName(file.name);
      setFileData(data);
      resetFixedRows();
      setBaseCase(null);
      setOpened(null);
      linkTo(null);
      setStartedNew(false);
      loadDraft(data);
    } catch (e) {
      setWarnings([`ファイルを読み込めませんでした: ${e instanceof Error ? e.message : String(e)}`]);
    }
  };

  // 下書きのExcelを使わずに、空の内訳から作る
  const startNew = () => {
    if (groups.length > 0 && !confirm("いま作っている見積りを消して、新規で作りますか？")) return;
    const { group, id } = addItem(blankGroup(), "material");
    setGroups(renumber([group]));
    setCover((c) => ({ ...c, client: "", title: "", companyLines: savedCompany ?? loadCompanyLines() }));
    setDate(todayString());
    setCoverNotes([]);
    setFixedRemarks(EMPTY_FIXED_REMARKS);
    resetFixedRows();
    setExtras([{ id: newId("x"), ...EXTRA_PRESETS[0] }]);
    setWarnings([]);
    setFileName("");
    setFileData(null);
    setSheetNames([]);
    setBaseCase(null);
    setOpened(null);
    linkTo(null);
    setStartedNew(true);
    setFocusItemId(id);
    setTimeout(() => document.getElementById("quote-cover")?.scrollIntoView({ behavior: "smooth" }), 50);
  };

  // 保存した見積りを、保存した時の内容・単価のまま開く（Excelから登録した見積りは、その見積りの単価のまま）
  const openCase = async (id: string) => {
    if (groups.length > 0 && !confirm("いま作っている見積りを閉じて、この見積りを開きますか？（保存していない変更は消えます）")) return;
    setLoadingCaseId(`open:${id}`);
    try {
      const [c, editor] = await Promise.all([fetchCase(id), fetchCaseEditor(id)]);
      const q = openQuote(c, editor);
      const staleDays = q.settings?.staleDays ?? settings.staleDays;
      setGroups(index ? q.groups.map((g) => ({ ...g, items: applyPriceTable(g.items, index, staleDays) })) : q.groups);
      setExtras(q.extras);
      setCoverNotes(q.coverNotes);
      setFixedRemarks(q.fixedRemarks);
      if (q.settings) {
        setSettings(q.settings);
        setSettingsVersion((v) => v + 1);
      } else {
        resetFixedRows();
      }
      setCover((cv) => ({ ...cv, client: c.client, title: c.title }));
      setDate(c.quoteDate ?? todayString());
      const info = infoOf(c);
      setOpened(info);
      linkTo(info, conditionsOf(c), c.note);
      setBaseCase(null);
      setStartedNew(false);
      setWarnings([]);
      setFileName("");
      setFileData(null);
      setSheetNames([]);
      setTimeout(() => document.getElementById("quote-cover")?.scrollIntoView({ behavior: "smooth" }), 50);
    } catch (e) {
      alert(`見積りを開けませんでした: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoadingCaseId(null);
    }
  };

  // 見積り事例の画面の「見積り作成で開く」（?open=id）
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("open");
    if (!id) return;
    window.history.replaceState(null, "", window.location.pathname);
    setMode("case");
    openCase(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const calcs = useMemo(() => groups.map((g) => calcGroup(g, settings)), [groups, settings]);
  const coverCalc = useMemo(() => calcCover(calcs, extras, settings), [calcs, extras, settings]);

  // 保存した時に材料単価に登録する単価。上書きの時は、この見積りから前に登録した分を除いた単価表と比べる
  const indexWithoutLinked = useMemo(
    () => (priceRows && linked?.id ? buildPriceIndex(priceRows.filter((r) => r.quote_case_id !== linked.id)) : index),
    [priceRows, linked, index],
  );
  const regNew = useMemo(() => pricesToRegister(groups, index, settings.staleDays), [groups, index, settings.staleDays]);
  const regOverwrite = useMemo(
    () => pricesToRegister(groups, indexWithoutLinked, settings.staleDays),
    [groups, indexWithoutLinked, settings.staleDays],
  );
  // 「登録する単価を見る」の一覧（上書き先がある時は上書き保存で登録する分）
  const regList = linked ? regOverwrite : regNew;

  const allItems = groups.flatMap((g) => g.items).filter((i) => !i.auto && !isBlankItem(i));
  const missingCount = allItems.filter((i) => i.unitPrice === null).length;
  const staleCount = allItems.filter((i) => i.source === "table" && i.stale).length;
  const specMismatchCount = allItems.filter((i) => i.source === "table" && !i.stale && i.priceSpec).length;
  const caseCount = allItems.filter((i) => i.source === "case").length;
  const savedCount = allItems.filter((i) => i.source === "saved").length;

  const updateGroup = (gid: string, fn: (g: QuoteGroup) => QuoteGroup) => {
    setGroups((gs) => gs.map((g) => (g.id === gid ? fn(g) : g)));
  };

  // 画面で直した行。材料に合わせて自動で入れた労務を手で直したら、以後は材料と連動しない
  const updateItem = (gid: string, iid: string, patch: Partial<QuoteItem>) => {
    updateGroup(gid, (g) => ({
      ...g,
      items: g.items.map((i) => (i.id !== iid ? i : { ...i, ...patch, ...(i.link ? { link: { ...i.link, touched: true } } : {}) })),
    }));
  };

  const pairCtx = { model: pairModel, index, staleDays: settings.staleDays };

  // 名称・規格が決まった時（候補から選んだ・手入力して欄を離れた）：単位を補い、単価を当て直し、材料なら労務を足す
  const commitText = (gid: string, iid: string, field: "name" | "spec", value: string, option: SuggestOption | null, prev: string) => {
    updateGroup(gid, (g) => {
      const item = g.items.find((i) => i.id === iid);
      if (!item) return g;
      let next: QuoteItem = { ...item, [field]: value };
      if (option?.hint && (field === "spec" || !next.unit.trim())) next.unit = option.hint;
      next = reprice(fillUnit(next, catalog), index, settings.staleDays, true);
      let out: QuoteGroup = { ...g, items: g.items.map((i) => (i.id === iid ? next : i)) };
      if (next.section === "material") {
        const before = field === "name" ? { name: prev, spec: next.spec } : { name: next.name, spec: prev };
        out = commitMaterial(out, iid, before, pairCtx);
      }
      return out;
    });
  };

  const setItemQty = (gid: string, item: QuoteItem, value: string) => {
    const v = value.trim();
    const n = Number(v);
    const qty = v === "" ? null : isNaN(n) ? item.qty : n;
    updateItem(gid, item.id, { qty });
    if (item.section === "material") updateGroup(gid, (g) => syncLinkedQty(g, item.id, qty));
  };

  const setItemSection = (gid: string, iid: string, section: Section) => {
    updateGroup(gid, (g) => {
      const moved = changeSection(g, iid, section, index, settings.staleDays);
      return section === "material" ? commitMaterial(moved, iid, null, pairCtx) : moved;
    });
  };

  // 材料の区分を変えた時は、その区分の単価を当て直す（手入力の単価はそのまま。単価表にない時は今の単価のまま）
  const setItemSaleType = (gid: string, iid: string, saleType: SaleType) => {
    updateGroup(gid, (g) => ({
      ...g,
      items: g.items.map((i) => {
        if (i.id !== iid) return i;
        const next: QuoteItem = { ...i, saleType: saleType || undefined };
        if (!saleType) delete next.saleType;
        const priced = reprice(next, index, settings.staleDays, false);
        return priced.source === "none" && i.unitPrice !== null ? next : priced;
      }),
    }));
  };

  const addRow = (gid: string, section: Section) => {
    const id = newId("i");
    updateGroup(gid, (g) => addItem(g, section, id).group);
    setFocusItemId(id);
  };

  const endDrag = () => {
    setDrag(null);
    setDropAt(null);
  };
  const dropBelow = (e: DragEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2;
  };

  const removeGroup = (g: QuoteGroup) => {
    if (g.items.some((i) => !isBlankItem(i)) && !confirm(`「${g.no}. ${g.name || "（名称なし）"}」を内訳から削除しますか？`)) return;
    setGroups((gs) => renumber(gs.filter((x) => x.id !== g.id)));
  };

  // 工事区分をすぐ下に複製する
  const duplicateGroup = (g: QuoteGroup) => {
    const copy = cloneGroup(g, { index, staleDays: settings.staleDays, repriceAll: false });
    setGroups((gs) => {
      const out = [...gs];
      out.splice(gs.findIndex((x) => x.id === g.id) + 1, 0, copy);
      return renumber(out);
    });
  };

  // 他の見積りを読んで、その工事区分を選べるようにする
  const pickCopySource = async (info: QuoteCaseInfo) => {
    if (!info.id) return;
    setCopyFrom(info);
    setCopyGroups(null);
    setCopySel([]);
    setCopyError(null);
    setCopyMsg(null);
    setCopyLoading(true);
    try {
      const [c, editor] = await Promise.all([fetchCase(info.id), fetchCaseEditor(info.id)]);
      setCopyGroups(openQuote(c, editor).groups);
    } catch (e) {
      setCopyError(`見積りを読めませんでした: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setCopyLoading(false);
    }
  };

  const pasteCopyGroups = () => {
    if (!copyGroups) return;
    const picked = copyGroups.filter((g) => copySel.includes(g.id));
    if (picked.length === 0) return;
    const clones = picked.map((g) => cloneGroup(g, { index, staleDays: settings.staleDays, repriceAll: copyReprice }));
    setGroups((gs) => {
      const at = copyAfter === "end" ? gs.length : gs.findIndex((x) => x.id === copyAfter) + 1;
      const out = [...gs];
      out.splice(at <= 0 && copyAfter !== "end" ? gs.length : at, 0, ...clones);
      return renumber(out);
    });
    setCopySel([]);
    setCopyMsg(`「${picked.map((g) => g.name || "（名称なし）").join("」「")}」を貼り付けました。`);
    setTimeout(() => document.getElementById(`quote-group-${clones[0].id}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  };

  const copyCandidates = useMemo(() => {
    const words = copySearch.normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean);
    return (caseInfos ?? [])
      .filter((c) => c.id)
      .filter((c) => {
        const text = `${c.title} ${c.client} ${c.quoteDate ?? ""} ${c.note}`.normalize("NFKC").toLowerCase();
        return words.every((w) => text.includes(w));
      })
      .sort((a, b) => (b.quoteDate ?? "").localeCompare(a.quoteDate ?? ""));
  }, [caseInfos, copySearch]);

  const setItemPrice = (gid: string, item: QuoteItem, value: string) => {
    const v = value.replace(/[,，¥￥\s]/g, "");
    if (v === "") {
      // 空にしたら自動計算 / 単価表の単価に戻す
      if (item.auto) updateItem(gid, item.id, { unitPrice: null, source: "auto" });
      else if (index) updateItem(gid, item.id, applyPriceTable([{ ...item, source: "none" }], index, settings.staleDays)[0]);
      else updateItem(gid, item.id, { unitPrice: null, source: "none" });
      return;
    }
    const n = Number(v);
    if (!isNaN(n)) updateItem(gid, item.id, { unitPrice: n, source: "manual", stale: false, priceSpec: "" });
  };

  const pickCandidate = (gid: string, item: QuoteItem, c: PriceCandidate) => {
    updateItem(gid, item.id, {
      unitPrice: c.unitPrice,
      source: "manual",
      priceDate: c.date,
      priceFile: c.sourceFile,
      priceSpec: "",
      stale: false,
    });
    setOpenSuggest(null);
  };

  const updateExtra = (id: string, patch: Partial<CoverExtra>) => setExtras((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch } : x)));

  const setSetting = (key: keyof QuoteSettings, value: string, percent = false) => {
    const v = value.trim();
    const n = Number(v);
    if (v === "" || isNaN(n)) return;
    setSettings((s) => ({ ...s, [key]: percent ? n / 100 : n }));
  };

  // 見積書の決まった行（撤去労務費・諸経費・法定福利費）：金額を直接入れる（空なら自動）・消す・戻す
  const setFixedAmount = (k: FixedKey, value: string) => {
    const v = value.replace(/[,，¥￥\s]/g, "");
    const n = Number(v);
    if (v !== "" && (isNaN(n) || n < 0)) return;
    setSettings((s) => ({ ...s, [OVERRIDE_KEY[k]]: v === "" ? null : Math.round(n) }));
  };
  const setFixedRemoved = (k: FixedKey, removed: boolean) =>
    setSettings((s) => {
      const rest = (s.removedFixed ?? []).filter((x) => x !== k);
      return { ...s, removedFixed: removed ? [...rest, k] : rest };
    });
  // 新しい見積りを始める時は、決まった行の手入力の金額と消した行を元に戻す
  const resetFixedRows = () =>
    setSettings((s) => ({ ...s, removalOverride: null, overheadOverride: null, welfareOverride: null, removedFixed: [] }));

  // 見積書の行の表の、決まった行（金額は空なら自動。消した行は灰色で「戻す」）
  const fixedRow = (k: FixedKey, label: string, how: ReactNode) => {
    const override = settings[OVERRIDE_KEY[k]];
    if ((settings.removedFixed ?? []).includes(k)) {
      return (
        <tr key={k} className="text-gray-400">
          <td className="pr-6 py-0.5"><span className="line-through">{label}</span> <span className="text-xs">（消しました。見積書に入りません）</span></td>
          <td className="text-right">—</td>
          <td></td>
          <td className="pl-2 whitespace-nowrap">
            <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setFixedRemoved(k, false)}>戻す</button>
          </td>
        </tr>
      );
    }
    return (
      <tr key={k}>
        <td className="pr-6 py-0.5">
          {label}{" "}
          <span className="text-xs text-gray-500">{override === null ? how : `（手入力。自動なら ${yen(coverCalc.auto[k])}）`}</span>
        </td>
        <td className="text-right whitespace-nowrap">
          <input
            className={`${input} w-28 text-right placeholder:text-gray-800 ${override === null ? "" : "bg-yellow-50 border-yellow-400"}`}
            inputMode="numeric"
            aria-label={`${label}の金額`}
            value={override ?? ""}
            placeholder={num(coverCalc.auto[k])}
            onChange={(e) => setFixedAmount(k, e.target.value)}
          />
        </td>
        <td className="pl-4 py-0.5">
          <input className={`${input} w-56`} value={fixedRemarks[k]} onChange={(e) => setFixedRemarks({ ...fixedRemarks, [k]: e.target.value })} />
        </td>
        <td className="pl-2 whitespace-nowrap">
          {override !== null && (
            <button type="button" className="text-xs text-blue-600 hover:underline mr-2" onClick={() => setFixedAmount(k, "")}>自動に戻す</button>
          )}
          <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => setFixedRemoved(k, true)}>削除</button>
        </td>
      </tr>
    );
  };

  // 自社情報を次からの既定値として保存する（DBが使えない時はこのブラウザに覚える）
  const saveCompany = async () => {
    const lines = cover.companyLines;
    saveCompanyLines(lines);
    if (companyStore !== "db") {
      setCompanyMsg("このブラウザに保存しました。次からこのブラウザでは自動で入ります。");
      return;
    }
    setSavingCompany(true);
    setCompanyMsg(null);
    try {
      await storeCompanyLines(lines);
      setSavedCompany(lines);
      setCompanyMsg("保存しました。次から新規でも似た見積りからでも、この内容が入ります。");
    } catch (e) {
      setCompanyMsg(`保存に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSavingCompany(false);
    }
  };
  const companySaved = savedCompany !== null && savedCompany.join("\n") === cover.companyLines.join("\n");
  const bankMissing = !cover.companyLines[3]?.trim() || !cover.companyLines[4]?.trim();

  const handleDownload = async () => {
    if (groups.length === 0) return;
    if (missingCount > 0 && !confirm(`単価が入っていない品目が${missingCount}件あります（Excelでは黄色になります）。このまま作成しますか？`)) return;
    setDownloading(true);
    try {
      const [y, m, d] = date.split("-").map(Number);
      const when = new Date(y, (m || 1) - 1, d || 1);
      const data = await buildQuoteWorkbook({
        cover,
        date: when,
        coverNotes,
        fixedRemarks,
        groups,
        calcs,
        extras,
        coverCalc,
        settings,
      });
      saveCompanyLines(cover.companyLines);
      const blob = new Blob([data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = quoteFileName(when, cover.title);
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      alert(`Excelの作成に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setDownloading(false);
    }
  };

  // 見積り事例に保存する。overwrite＝開いている見積り（linked）を上書き。上書きは画面の確認とこの確認の2回
  const saveQuote = async (overwrite: boolean) => {
    if (!cover.title.trim()) {
      setSaveMsgs([{ ok: false, text: "件名を入れてから保存してください（「2. 表紙の内容」の件名）。" }]);
      return;
    }
    if (overwrite) {
      if (!linked?.id) return;
      if (!confirm(`本当に「${linked.title}」を上書きしますか？\n上書きすると、元の内容には戻せません。`)) return;
    }
    setSaving(true);
    setSaveMsgs([]);
    try {
      const state: EditorState = {
        client: cover.client,
        title: cover.title,
        date,
        groups,
        calcs,
        extras,
        coverNotes,
        fixedRemarks,
        settings,
        subtotal: coverCalc.subtotal,
      };
      const target = overwrite ? linked : null;
      const c = caseFromEditor(state, saveCond, saveNote, target?.sourceFile ?? "");
      const id = await saveQuoteCase(c, snapshotOf(state), target?.id ?? null);
      setLinked({ ...infoOf(c), id });
      setSaveCond(conditionsOf(c));
      setConfirmOverwrite(false);
      const msgs = [
        {
          ok: true,
          text: overwrite
            ? `「${c.title}」を上書き保存しました。`
            : `「${c.title}」を新しく保存しました。このあと直した時は「上書き保存」でこの見積りを更新できます。`,
        },
      ];
      if (registerPrices && canRegister) {
        // 上書きで前に登録した分を消せない（権限がない）時は、単価表にもうある単価は入れない
        const replace = overwrite && canReplace;
        const rows = replace ? regOverwrite : regNew;
        try {
          const r = await registerQuotePrices(id, rows, { sourceFile: quoteSourceName(c.quoteDate ?? todayString(), c.title), company: c.client }, replace);
          msgs.push({
            ok: true,
            text:
              r.inserted > 0
                ? `材料単価に${r.inserted}件（${regSummary(rows)}）を会社名「${c.client || "宛先なし"}」で登録しました。${r.removed > 0 ? `前に登録した${r.removed}件と入れ替えました。` : ""}`
                : r.removed > 0
                  ? `材料単価の、この見積りから前に登録した${r.removed}件を消しました（登録する新しい単価はありません）。`
                  : "材料単価に登録する新しい単価はありませんでした。",
          });
          fetchAllPrices().then(setPriceRows).catch(() => {});
        } catch (e) {
          msgs.push({ ok: false, text: `見積りは保存しましたが、材料単価への登録に失敗しました: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      setSaveMsgs(msgs);
      fetchCaseInfos().then(setCaseInfos).catch(() => {});
    } catch (e) {
      setSaveMsgs([{ ok: false, text: `保存に失敗しました: ${e instanceof Error ? e.message : String(e)}` }]);
    } finally {
      setSaving(false);
    }
  };

  // 保存した時の単価を、単価表の最新に入れ直す（単価表にない品目は今の単価のまま）
  const refreshSavedPrices = () => {
    if (!index || !confirm("「保存した単価」の品目を、材料単価の表の最新の単価に入れ直しますか？\n（手入力した単価と、単価表にない品目はそのままです）")) return;
    setGroups((gs) =>
      gs.map((g) => ({
        ...g,
        items: g.items.map((i) => {
          if (i.source !== "saved") return i;
          const next = applyPriceTable([{ ...i, source: "none" }], index, settings.staleDays)[0];
          return next.source === "none" ? i : next;
        }),
      })),
    );
  };

  const input = "border rounded px-2 py-1 text-sm";

  return (
    <div className="max-w-6xl mx-auto">
      <div className="flex items-center justify-between flex-wrap gap-2 mb-4">
        <h1 className="text-2xl font-bold">見積り作成</h1>
        {canPrices && (
          <Link href="/dashboard/material-prices" className="text-sm text-blue-600 hover:underline">
            材料単価へ戻る
          </Link>
        )}
      </div>

      <div className="flex gap-1 mb-0 border-b">
        {(
          [
            ["draft", "下書きのExcel・新規で作る"],
            ["case", "似た見積りから作る"],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`px-4 py-2 text-sm rounded-t border border-b-0 ${mode === key ? "bg-white font-bold -mb-px" : "bg-gray-100 text-gray-600 hover:bg-gray-50"}`}
            onClick={() => setMode(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {/* 1. 下書きの読み込み / 似た見積りを探す */}
      <section className="bg-white border border-t-0 rounded-b-lg p-4 mb-4">
        {mode === "draft" ? (
          <>
            <p className="text-sm text-gray-600 mb-3">
              品目と数量だけを入れた内訳（「内訳 (悠介さん)」の形）のExcelを選ぶか、新規で空の内訳から作ると、材料単価の表から単価を当てはめ、
              撤去労務費・諸経費・法定福利費を計算して、今までと同じ書式の見積書Excelを作ります。
            </p>
            <div className="grid md:grid-cols-2 gap-4">
              <div>
                <h2 className="font-bold mb-2">1. 下書きのExcelを選ぶ</h2>
                <div className="flex items-center gap-3 flex-wrap">
                  <label className="bg-blue-600 text-white px-4 py-2 rounded hover:bg-blue-700 cursor-pointer text-sm">
                    Excelファイルを選択
                    <input
                      type="file"
                      accept=".xlsx,.xls"
                      className="hidden"
                      onChange={(e) => {
                        handleFile(e.target.files?.[0]);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  {fileName && <span className="text-sm">{fileName}</span>}
                  {sheetNames.length > 1 && (
                    <label className="text-sm flex items-center gap-1">
                      読み取るシート
                      <select
                        className={input}
                        value={sheetName}
                        onChange={(e) => fileData && loadDraft(fileData, e.target.value)}
                      >
                        {sheetNames.map((s) => (
                          <option key={s} value={s}>{s}</option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              </div>
              <div className="md:border-l md:pl-4">
                <h2 className="font-bold mb-2">2. 新規で作る</h2>
                <p className="text-sm text-gray-600 mb-2">
                  Excelを使わずに、空の内訳から工事区分・品目・数量を入れて作ります。名称を入れると候補が出て、単価は材料単価の表から入ります。
                </p>
                <button type="button" className="bg-green-600 text-white px-4 py-2 rounded hover:bg-green-700 text-sm" onClick={startNew}>
                  新規で作る
                </button>
              </div>
            </div>
            {startedNew && (
              <p className="text-sm text-green-700 mt-3">新規の見積りを用意しました。下で宛先・件名と内訳を入れてください。</p>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-gray-600 mb-3">
              新しい現場の条件を入れると、登録済みの過去の見積りから条件の近いものを探します。選んだ見積りの品目と数量をコピーし、
              単価は材料単価の表の最新に入れ直します。工期を入れると、レンタル（台月）や保守点検（ヶ月）の数量を工期に合わせて直します。
            </p>
            <h2 className="font-bold mb-2">1. 新しい現場の条件を入れる</h2>
            <QuoteConditionsForm value={query} onChange={setQuery} />
            <div className="flex items-center gap-3 mt-2 text-xs">
              <button type="button" className="text-gray-600 hover:underline" onClick={() => setQuery(EMPTY_CONDITIONS)}>
                条件をクリア
              </button>
              {canCases && (
                <Link href="/dashboard/material-prices/cases" className="text-blue-600 hover:underline">
                  過去の見積りを登録・条件を直す
                </Link>
              )}
            </div>

            <h3 className="font-bold text-sm mt-4 mb-2">{hasQuery ? "条件の近い見積り" : "最近の見積り（条件を入れると近い順に並びます）"}</h3>
            {casesError && <p className="text-sm text-red-600">{casesError}</p>}
            {caseInfos === null && !casesError && <p className="text-sm text-gray-500">見積り事例を読み込み中...</p>}
            {caseInfos !== null && caseInfos.length === 0 && (
              <p className="text-sm text-gray-600">
                まだ過去の見積りが登録されていません。
                {canCases ? (
                  <Link href="/dashboard/material-prices/cases" className="text-blue-600 hover:underline">見積り事例</Link>
                ) : (
                  "見積り事例"
                )}
                で最終版の見積りExcelを登録してください。
              </p>
            )}
            <div className="space-y-2">
              {ranked.map((r) => {
                const c = r.quoteCase;
                const isBase = baseCase?.id === c.id;
                const isLinked = linked?.id === c.id;
                return (
                  <div key={c.id} className={`border rounded-lg p-3 ${isBase || isLinked ? "border-green-500 bg-green-50/50" : ""}`}>
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div className="min-w-0">
                        <div className="font-bold text-sm">
                          {hasQuery && <span className="text-green-700 mr-2">近さ {Math.round(r.score * 100)}%</span>}
                          {!c.sourceFile && (
                            <span className="inline-block bg-teal-100 text-teal-800 rounded px-1.5 py-0.5 text-xs font-normal mr-2">この画面で保存</span>
                          )}
                          {c.title}
                        </div>
                        <div className="text-xs text-gray-600">
                          {c.quoteDate ?? "日付不明"} ／ {c.client || "宛先なし"} ／ 税抜 {yen(c.subtotal)}
                        </div>
                      </div>
                      <div className="flex gap-2 flex-wrap">
                        <button
                          type="button"
                          className="bg-green-600 text-white px-3 py-1.5 rounded text-sm hover:bg-green-700 disabled:opacity-50 whitespace-nowrap"
                          disabled={!index || loadingCaseId !== null}
                          title="品目と数量をコピーして、単価を単価表の最新に入れ直した新しい見積りを作ります"
                          onClick={() => loadCase(c)}
                        >
                          {loadingCaseId === `base:${c.id}` ? "読み込み中..." : isBase ? "もう一度読み込む" : "この見積りを元にする"}
                        </button>
                        <button
                          type="button"
                          className="border border-green-600 text-green-700 bg-white px-3 py-1.5 rounded text-sm hover:bg-green-50 disabled:opacity-50 whitespace-nowrap"
                          disabled={loadingCaseId !== null}
                          title="保存した時の内容・単価のまま開いて直します（上書き保存もできます）"
                          onClick={() => c.id && openCase(c.id)}
                        >
                          {loadingCaseId === `open:${c.id}` ? "開いています..." : isLinked && opened?.id === c.id ? "もう一度開く" : "このまま開いて直す"}
                        </button>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1 mt-2">
                      {hasQuery
                        ? r.reasons.map((x, i) => (
                            <span key={i} className={`rounded px-1.5 py-0.5 text-xs whitespace-nowrap ${MATCH_STYLES[x.level]}`}>
                              {x.label} {x.value}
                            </span>
                          ))
                        : conditionParts(c).map((part, i) => (
                            <span key={i} className="bg-gray-100 rounded px-1.5 py-0.5 text-xs whitespace-nowrap">{part}</span>
                          ))}
                    </div>
                    {c.note && <p className="text-xs text-gray-600 mt-1">{c.note}</p>}
                  </div>
                );
              })}
            </div>
            {caseInfos !== null && caseInfos.length > 3 && (
              <button type="button" className="text-sm text-blue-600 hover:underline mt-2" onClick={() => setShowMoreCases((v) => !v)}>
                {showMoreCases ? "上位3件だけ表示" : "もっと見る（10件まで）"}
              </button>
            )}
            {baseCase && (
              <p className="text-sm text-green-700 mt-3">「{baseCase.title}」（{baseCase.quoteDate ?? "日付不明"}）を元に下書きを作りました。下で内容を直してください。</p>
            )}
          </>
        )}
        {opened && (
          <p className="text-sm text-green-700 mt-3">
            「{opened.title}」（{opened.quoteDate ?? "日付不明"}）を、保存した時の内容のまま開きました。下で直して、「5. 見積りを保存」で上書き保存か新しく保存ができます。
          </p>
        )}
        <p className="text-xs text-gray-500 mt-3">
          {priceError ? <span className="text-red-600">{priceError}</span> : index ? `単価表 ${priceCount.toLocaleString("ja-JP")}件を読み込み済み` : "単価表を読み込み中..."}
        </p>
        {warnings.map((w, i) => (
          <p key={i} className="text-sm text-orange-700 mt-1">・{w}</p>
        ))}
      </section>

      {groups.length > 0 && (
        <>
          {/* 2. 表紙 */}
          <section id="quote-cover" className="bg-white border rounded-lg p-4 mb-4">
            <h2 className="font-bold mb-2">2. 表紙の内容</h2>
            <div className="grid md:grid-cols-2 gap-3">
              <label className="text-sm">
                宛先（〇〇 御中）
                <SuggestInput
                  className={`${input} w-full`}
                  value={cover.client}
                  options={clientOpts}
                  onChange={(v) => setCover((c) => ({ ...c, client: v }))}
                  placeholder="過去の宛先から選ぶか、入力"
                />
              </label>
              <label className="text-sm">
                件名
                <input className={`${input} w-full`} value={cover.title} onChange={(e) => setCover({ ...cover, title: e.target.value })} />
              </label>
              <label className="text-sm">
                見積日
                <input type="date" className={`${input} w-full`} value={date} onChange={(e) => setDate(e.target.value)} />
              </label>
              <div className="text-sm md:row-span-2">
                <label className="block">
                  自社情報（右上の6行：住所・社名・電話・取引銀行・口座・登録番号）
                  <textarea
                    rows={6}
                    className={`${input} w-full font-mono`}
                    value={cover.companyLines.join("\n")}
                    onChange={(e) => {
                      companyEdited.current = true;
                      setCompanyMsg(null);
                      setCover({ ...cover, companyLines: e.target.value.split("\n") });
                    }}
                  />
                </label>
                {bankMissing && (
                  <p className="text-xs text-amber-700 mt-1">
                    取引銀行・口座の行（4・5行目）が空です。入力して「この自社情報を保存」を押すと、次から自動で入ります。
                  </p>
                )}
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <button
                    type="button"
                    className="border border-gray-300 rounded px-2 py-1 text-xs hover:bg-gray-50 disabled:opacity-50"
                    onClick={saveCompany}
                    disabled={savingCompany || companyStore === "loading" || companySaved}
                  >
                    {savingCompany ? "保存中…" : companySaved ? "保存済み" : "この自社情報を保存"}
                  </button>
                  {companyMsg && <span className="text-xs text-gray-600">{companyMsg}</span>}
                </div>
              </div>
            </div>
          </section>

          {/* 3. 内訳 */}
          <section className="bg-white border rounded-lg p-4 mb-4">
            <h2 className="font-bold mb-2">3. 内訳を確認・編集</h2>
            <div className="flex flex-wrap gap-2 text-sm mb-3">
              <span className={missingCount > 0 ? "text-red-700 font-bold" : "text-gray-600"}>単価なし {missingCount}件</span>
              <span className={staleCount > 0 ? "text-orange-700 font-bold" : "text-gray-600"}>要確認（古い単価） {staleCount}件</span>
              <span className={specMismatchCount > 0 ? "text-amber-700 font-bold" : "text-gray-600"}>規格違いで当てた単価 {specMismatchCount}件</span>
              {caseCount > 0 && <span className="text-orange-700 font-bold">単価表になく元の見積りの単価 {caseCount}件</span>}
              {savedCount > 0 && (
                <span className="text-teal-700">
                  保存した時の単価 {savedCount}件
                  {index && (
                    <button type="button" className="ml-2 text-xs text-blue-600 hover:underline" onClick={refreshSavedPrices}>
                      単価表の最新に入れ直す
                    </button>
                  )}
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mb-1">
              区分・名称・規格・単位・数量・単価を直接直せます。名称と規格は、入力すると過去に使ったものから似た候補が出ます（候補にないものもそのまま入力できます）。
              単価を空にすると単価表（雑材料消耗品・返納整備費は自動計算）に戻ります。単価表にない品目は「候補」から似た品目の単価を選べます。
            </p>
            <p className="text-xs text-gray-500 mb-1">
              材料を入れると、過去の見積りで一緒に入っていた労務（例：電線→電源ケーブル配線）を「自動追加」で足します。いらなければ削除してください。
              材料の数量を変えると自動追加した労務の数量も変わります（労務を手で直した後は変わりません）。
            </p>
            <p className="text-xs text-gray-500 mb-3">
              行の順番は、左の ⠿ をドラッグするか ▲▼ で、同じ区分（材料費・労務費・その他）の中で入れ替えられます。Excelの内訳もこの順番で出ます。
              工事区分の順番は、工事区分名の左の ⠿ をドラッグするか ▲▼ で入れ替えられます（番号は付け直し、見積書の行の順番も変わります）。
              いちばん下の「他の見積りから工事区分をコピー」で、保存した見積りの工事区分を中身ごと貼り付けられます。
            </p>
            <p className="text-xs text-gray-500 mb-3">
              材料費の行は、区分の下で「新品売りつけ・中古売りつけ・新品リース・中古リース」を選べます。選ぶと材料単価の同じ区分の単価（なければ区分なしの単価）を当て、保存した時は材料単価にもその区分で登録します。
            </p>
            {caseGroupsError && <p className="text-xs text-orange-700 mb-3">{caseGroupsError}</p>}
            <datalist id="quote-units">
              {UNITS.map((u) => <option key={u} value={u} />)}
            </datalist>

            {groups.map((g, gi) => {
              const calc = calcs[gi];
              return (
                <div
                  key={g.id}
                  id={`quote-group-${g.id}`}
                  className={
                    "mb-6 scroll-mt-4" +
                    (dragGroup === g.id ? " opacity-40" : "") +
                    (groupDropAt?.id === g.id && dragGroup && dragGroup !== g.id
                      ? groupDropAt.below ? " border-b-4 border-b-blue-600 pb-2" : " border-t-4 border-t-blue-600 pt-2"
                      : "")
                  }
                  onDragOver={(e) => {
                    if (!dragGroup) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    const below = dropBelow(e);
                    if (groupDropAt?.id !== g.id || groupDropAt.below !== below) setGroupDropAt({ id: g.id, below });
                  }}
                  onDrop={(e) => {
                    if (!dragGroup) return;
                    e.preventDefault();
                    const below = dropBelow(e);
                    setGroups((gs) => moveGroup(gs, dragGroup, g.id, below));
                    setDragGroup(null);
                    setGroupDropAt(null);
                  }}
                >
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <span
                      draggable
                      title="ドラッグして工事区分の順番を入れ替え"
                      className="cursor-grab active:cursor-grabbing select-none px-1 text-gray-400 hover:text-gray-700"
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", g.id);
                        const box = e.currentTarget.closest(`#quote-group-${g.id}`);
                        if (box) e.dataTransfer.setDragImage(box, 10, 10);
                        setDragGroup(g.id);
                      }}
                      onDragEnd={() => {
                        setDragGroup(null);
                        setGroupDropAt(null);
                      }}
                    >
                      ⠿
                    </span>
                    <button
                      type="button"
                      className="px-1 text-xs border rounded text-gray-600 hover:text-blue-700 disabled:text-gray-200"
                      title="工事区分を1つ上へ"
                      disabled={gi === 0}
                      onClick={() => setGroups((gs) => stepGroup(gs, g.id, -1))}
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      className="px-1 text-xs border rounded text-gray-600 hover:text-blue-700 disabled:text-gray-200"
                      title="工事区分を1つ下へ"
                      disabled={gi === groups.length - 1}
                      onClick={() => setGroups((gs) => stepGroup(gs, g.id, 1))}
                    >
                      ▼
                    </button>
                    <span className="font-bold">{g.no}.</span>
                    <input
                      className={`${input} font-bold min-w-[16rem]`}
                      value={g.name}
                      placeholder="工事区分名"
                      onChange={(e) => setGroups((gs) => gs.map((x) => (x.id === g.id ? { ...x, name: e.target.value } : x)))}
                    />
                    <span className="text-sm text-gray-600">計 {yen(calc.total)}</span>
                    <button type="button" className="text-xs text-blue-600 hover:underline ml-auto" onClick={() => duplicateGroup(g)}>
                      この工事区分を複製
                    </button>
                    <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => removeGroup(g)}>
                      この工事区分を削除
                    </button>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm border-collapse">
                      <thead>
                        <tr className="bg-gray-100 text-left">
                          <th className="p-1 border text-xs font-normal text-gray-500 whitespace-nowrap">順番</th>
                          <th className="p-1 border">区分</th>
                          <th className="p-1 border">名称</th>
                          <th className="p-1 border">規格</th>
                          <th className="p-1 border">単位</th>
                          <th className="p-1 border text-right">数量</th>
                          <th className="p-1 border text-right">単価</th>
                          <th className="p-1 border text-right">金額</th>
                          <th className="p-1 border">備考</th>
                          <th className="p-1 border">単価の出どころ</th>
                          <th className="p-1 border"></th>
                        </tr>
                      </thead>
                      <tbody>
                        {calc.items.map((item) => {
                          const amount = item.qty !== null && item.unitPrice !== null ? item.qty * item.unitPrice : null;
                          const original = g.items.find((i) => i.id === item.id)!;
                          const suggestOpen = openSuggest === item.id;
                          const blank = isBlankItem(original);
                          const peers = calc.items.filter((i) => i.section === item.section);
                          const pos = peers.indexOf(item);
                          const droppable = drag !== null && drag.gid === g.id && drag.section === item.section;
                          const marker = dropAt?.id === item.id && droppable && drag.id !== item.id
                            ? dropAt.below ? " [&>td]:border-b-[3px] [&>td]:border-b-blue-600" : " [&>td]:border-t-[3px] [&>td]:border-t-blue-600"
                            : "";
                          return (
                            <tr
                              key={item.id}
                              className={
                                (blank ? "bg-blue-50/40" : item.unitPrice === null ? "bg-red-50" : item.auto ? "bg-purple-50/40" : original.link ? "bg-sky-50/60" : "") +
                                (drag?.id === item.id ? " opacity-40" : "") +
                                marker
                              }
                              onDragOver={(e) => {
                                if (!droppable) {
                                  if (drag && dropAt) setDropAt(null);
                                  return;
                                }
                                e.preventDefault();
                                e.dataTransfer.dropEffect = "move";
                                const below = dropBelow(e);
                                if (dropAt?.id !== item.id || dropAt.below !== below) setDropAt({ id: item.id, below });
                              }}
                              onDrop={(e) => {
                                if (!droppable) return;
                                e.preventDefault();
                                const below = dropBelow(e);
                                updateGroup(g.id, (x) => moveItem(x, drag.id, item.id, below));
                                endDrag();
                              }}
                            >
                              <td className="p-0.5 border">
                                <div className="flex items-center">
                                  <span
                                    draggable
                                    title="ドラッグして移動（同じ区分の中で）"
                                    className="cursor-grab active:cursor-grabbing select-none px-1 text-gray-400 hover:text-gray-700"
                                    onDragStart={(e) => {
                                      e.dataTransfer.effectAllowed = "move";
                                      e.dataTransfer.setData("text/plain", item.id);
                                      const tr = e.currentTarget.closest("tr");
                                      if (tr) {
                                        const r = tr.getBoundingClientRect();
                                        e.dataTransfer.setDragImage(tr, e.clientX - r.left, e.clientY - r.top);
                                      }
                                      setDrag({ gid: g.id, id: item.id, section: item.section });
                                    }}
                                    onDragEnd={endDrag}
                                  >
                                    ⠿
                                  </span>
                                  <div className="flex flex-col leading-none">
                                    <button
                                      type="button"
                                      className="px-1 text-xs text-gray-600 hover:text-blue-700 disabled:text-gray-200"
                                      title="1つ上へ"
                                      disabled={pos <= 0}
                                      onClick={() => updateGroup(g.id, (x) => stepItem(x, item.id, -1))}
                                    >
                                      ▲
                                    </button>
                                    <button
                                      type="button"
                                      className="px-1 text-xs text-gray-600 hover:text-blue-700 disabled:text-gray-200"
                                      title="1つ下へ"
                                      disabled={pos === peers.length - 1}
                                      onClick={() => updateGroup(g.id, (x) => stepItem(x, item.id, 1))}
                                    >
                                      ▼
                                    </button>
                                  </div>
                                </div>
                              </td>
                              <td className="p-1 border text-xs text-gray-500 whitespace-nowrap">
                                {item.auto ? (
                                  SECTION_LABELS[item.section]
                                ) : (
                                  <>
                                    <select
                                      className="block border rounded px-0.5 py-0.5 text-xs bg-white"
                                      value={original.section}
                                      onChange={(e) => setItemSection(g.id, item.id, e.target.value as Section)}
                                    >
                                      {SECTIONS.map((s) => (
                                        <option key={s} value={s}>{SECTION_LABELS[s]}</option>
                                      ))}
                                    </select>
                                    {original.section === "material" && (
                                      <select
                                        className={`block mt-0.5 border rounded px-0.5 py-0.5 text-xs bg-white ${original.saleType ? "text-gray-900" : "text-gray-400"}`}
                                        title="新品・中古、売りつけ・リース"
                                        value={original.saleType ?? ""}
                                        onChange={(e) => setItemSaleType(g.id, item.id, e.target.value as SaleType)}
                                      >
                                        <option value="">区分なし</option>
                                        {SALE_TYPES.map((t) => (
                                          <option key={t} value={t}>{t}</option>
                                        ))}
                                      </select>
                                    )}
                                  </>
                                )}
                              </td>
                              <td className="p-1 border min-w-[11rem]">
                                {item.auto ? (
                                  item.name
                                ) : (
                                  <SuggestInput
                                    className="w-full border rounded px-1"
                                    value={original.name}
                                    options={nameOpts[original.section]}
                                    placeholder="名称"
                                    autoFocus={focusItemId === item.id}
                                    onChange={(v) => updateItem(g.id, item.id, { name: v })}
                                    onCommit={(v, o, prev) => commitText(g.id, item.id, "name", v, o, prev)}
                                  />
                                )}
                                {original.link && (
                                  <span className="inline-block mt-0.5 px-1.5 rounded bg-sky-100 text-sky-800 text-xs whitespace-nowrap">
                                    {original.link.kind === "added" ? "自動追加" : "材料に合わせて変更"}
                                  </span>
                                )}
                              </td>
                              <td className="p-1 border min-w-[11rem] text-xs">
                                {item.auto ? (
                                  item.spec
                                ) : (
                                  <SuggestInput
                                    className="w-full border rounded px-1"
                                    value={original.spec}
                                    options={() => specOptions(catalog, original.section, original.name).map((o) => ({ value: displayText(o.spec), hint: o.unit }))}
                                    placeholder="規格"
                                    onChange={(v) => updateItem(g.id, item.id, { spec: v })}
                                    onCommit={(v, o, prev) => commitText(g.id, item.id, "spec", v, o, prev)}
                                  />
                                )}
                                {original.extraSpecs.map((s, i) => (
                                  <input
                                    key={i}
                                    className="w-full border rounded px-1 mt-0.5"
                                    value={s}
                                    onChange={(e) => updateItem(g.id, item.id, { extraSpecs: original.extraSpecs.map((x, j) => (j === i ? e.target.value : x)) })}
                                    onBlur={() => {
                                      if (!s.trim()) updateItem(g.id, item.id, { extraSpecs: original.extraSpecs.filter((_, j) => j !== i) });
                                    }}
                                  />
                                ))}
                              </td>
                              <td className="p-1 border whitespace-nowrap">
                                {item.auto ? (
                                  item.unit
                                ) : (
                                  <input
                                    className="w-14 border rounded px-1"
                                    list="quote-units"
                                    value={original.unit}
                                    onChange={(e) => updateItem(g.id, item.id, { unit: e.target.value })}
                                  />
                                )}
                              </td>
                              <td className="p-1 border text-right">
                                <input
                                  className="w-20 border rounded px-1 text-right"
                                  inputMode="decimal"
                                  value={item.qty ?? ""}
                                  onChange={(e) => setItemQty(g.id, original, e.target.value)}
                                />
                              </td>
                              <td className="p-1 border text-right">
                                <input
                                  className="w-24 border rounded px-1 text-right"
                                  inputMode="numeric"
                                  value={original.source === "auto" ? "" : num(item.unitPrice)}
                                  placeholder={original.source === "auto" ? num(item.unitPrice) : ""}
                                  onChange={(e) => setItemPrice(g.id, original, e.target.value)}
                                />
                              </td>
                              <td className="p-1 border text-right whitespace-nowrap">{amount === null ? "" : num(amount)}</td>
                              <td className="p-1 border min-w-[8rem] text-xs">
                                <SuggestInput
                                  className="w-full border rounded px-1"
                                  value={original.note}
                                  options={noteOpts}
                                  placeholder="備考"
                                  onChange={(v) => updateItem(g.id, item.id, { note: v })}
                                />
                              </td>
                              <td className="p-1 border">
                                {!blank && (
                                  <div className="flex items-center gap-1 flex-wrap">
                                    <SourceBadge item={item} />
                                    {!item.auto && index && (
                                      <button
                                        type="button"
                                        className="text-xs text-blue-600 hover:underline"
                                        onClick={() => setOpenSuggest(suggestOpen ? null : item.id)}
                                      >
                                        候補
                                      </button>
                                    )}
                                  </div>
                                )}
                                {suggestOpen && index && (
                                  <div className="mt-1 border rounded bg-white shadow-sm max-h-48 overflow-y-auto">
                                    {suggestPrices(index, item).length === 0 && <p className="text-xs p-2 text-gray-500">似た品目が見つかりません</p>}
                                    {suggestPrices(index, item).map((c, i) => (
                                      <button
                                        key={i}
                                        type="button"
                                        className="block w-full text-left text-xs px-2 py-1 hover:bg-blue-50"
                                        onClick={() => pickCandidate(g.id, original, c)}
                                      >
                                        {c.name} {displayText(c.specification)} / {c.unit} <b>¥{c.unitPrice.toLocaleString("ja-JP")}</b>
                                        <span className="text-gray-500">
                                          {" "}{c.category}{c.saleType && `（${c.saleType}）`} {c.date ?? "日付不明"}{c.company && ` ${c.company}`}
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </td>
                              <td className="p-1 border text-center">
                                <button
                                  type="button"
                                  className="text-xs text-red-600 hover:underline whitespace-nowrap"
                                  title="この行を削除"
                                  onClick={() => updateGroup(g.id, (x) => removeItem(x, item.id))}
                                >
                                  削除
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                        <tr className="bg-gray-50 text-xs">
                          <td className="p-1 border" colSpan={11}>
                            <div className="flex items-center gap-2 flex-wrap">
                              {SECTIONS.map((s) => (
                                <button
                                  key={s}
                                  type="button"
                                  className="border rounded px-2 py-0.5 bg-white hover:bg-blue-50 text-blue-700"
                                  onClick={() => addRow(g.id, s)}
                                >
                                  ＋ {SECTION_LABELS[s]}の行
                                </button>
                              ))}
                              <span className="ml-auto">
                                材料費 {yen(calc.materialSubtotal)} ／ 労務費 {yen(calc.laborSubtotal)}
                                {calc.otherTotal > 0 && ` ／ その他 ${yen(calc.otherTotal)}`}
                              </span>
                            </div>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div className="mt-2 max-w-3xl">
                    <p className="text-xs text-gray-600 mb-1">
                      ※の注意書き（内訳の「{groups.length === 1 ? "合計" : `${g.no}. 計`}」の上に入ります）
                    </p>
                    <NoteLines
                      notes={g.notes}
                      placeholder="例：掘削埋戻しは別途"
                      onChange={(notes) => updateGroup(g.id, (x) => ({ ...x, notes }))}
                    />
                  </div>
                </div>
              );
            })}
            <button
              type="button"
              className="text-sm border rounded px-3 py-1 hover:bg-gray-50"
              onClick={() => setGroups((gs) => renumber([...gs, blankGroup()]))}
            >
              ＋ 工事区分を追加
            </button>
            <button
              type="button"
              className="ml-2 text-sm border rounded px-3 py-1 hover:bg-gray-50"
              onClick={() => {
                setShowCopy((v) => !v);
                setCopyMsg(null);
              }}
            >
              ＋ 他の見積りから工事区分をコピー
            </button>
            {showCopy && (
              <div className="mt-3 border rounded-lg p-3 bg-gray-50">
                <div className="flex items-center mb-2">
                  <h3 className="font-bold text-sm">他の見積りから工事区分をコピー</h3>
                  <button type="button" className="ml-auto text-xs text-gray-600 hover:underline" onClick={() => setShowCopy(false)}>
                    閉じる
                  </button>
                </div>
                {!canCases ? (
                  <p className="text-xs text-gray-600">見積り事例を見る権限がないため使えません。</p>
                ) : (
                  <>
                    <p className="text-xs text-gray-600 mb-2">
                      ① コピー元の見積りを選ぶ → ② コピーしたい工事区分にチェック → ③「貼り付け」。工事区分の中の行・※の注意書き・摘要ごとコピーします。
                    </p>
                    {casesError && <p className="text-xs text-red-600 mb-2">{casesError}</p>}
                    {caseInfos === null && !casesError && <p className="text-xs text-gray-500">見積り事例を読み込み中...</p>}
                    {caseInfos !== null && (
                      <div className="mb-3">
                        <input
                          className={`${input} w-full max-w-md mb-1`}
                          placeholder="件名・宛先・見積日で探す（例：ハウス 2026）"
                          value={copySearch}
                          onChange={(e) => setCopySearch(e.target.value)}
                        />
                        <div className="max-h-56 overflow-y-auto border rounded bg-white">
                          {copyCandidates.length === 0 && <p className="text-xs text-gray-500 p-2">見つかりません</p>}
                          {copyCandidates.map((c) => (
                            <button
                              key={c.id}
                              type="button"
                              className={`block w-full text-left px-2 py-1 text-sm border-b last:border-b-0 hover:bg-blue-50 ${copyFrom?.id === c.id ? "bg-blue-100" : ""}`}
                              onClick={() => pickCopySource(c)}
                            >
                              <span className="text-gray-500 text-xs mr-2">{c.quoteDate ?? "日付なし"}</span>
                              {c.title || "（件名なし）"}
                              {c.client && <span className="text-gray-500 text-xs ml-2">{c.client}</span>}
                              {opened?.id === c.id && <span className="text-xs text-orange-700 ml-2">（いま開いている見積り）</span>}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {copyLoading && <p className="text-xs text-gray-500">読み込み中...</p>}
                    {copyError && <p className="text-xs text-red-600">{copyError}</p>}
                    {copyFrom && copyGroups && (
                      <div>
                        <p className="text-sm font-bold mb-1">
                          「{copyFrom.title || "（件名なし）"}」の工事区分
                        </p>
                        {copyGroups.length === 0 && <p className="text-xs text-gray-500">工事区分がありません</p>}
                        <ul className="mb-2 bg-white border rounded">
                          {copyGroups.map((cg) => {
                            const c = calcGroup(cg, settings);
                            const names = cg.items.filter((i) => !i.auto && i.name.trim()).map((i) => i.name);
                            return (
                              <li key={cg.id} className="border-b last:border-b-0">
                                <label className="flex items-start gap-2 px-2 py-1 cursor-pointer hover:bg-blue-50">
                                  <input
                                    type="checkbox"
                                    className="mt-1"
                                    checked={copySel.includes(cg.id)}
                                    onChange={(e) =>
                                      setCopySel((sel) => (e.target.checked ? [...sel, cg.id] : sel.filter((x) => x !== cg.id)))
                                    }
                                  />
                                  <span className="text-sm">
                                    <span className="font-bold">
                                      {cg.no}. {cg.name || "（名称なし）"}
                                    </span>
                                    <span className="text-gray-600 ml-2">計 {yen(c.total)}</span>
                                    <span className="block text-xs text-gray-500">
                                      {names.length}行：{names.slice(0, 6).join("、")}
                                      {names.length > 6 ? " ほか" : ""}
                                    </span>
                                  </span>
                                </label>
                              </li>
                            );
                          })}
                        </ul>
                        <div className="flex items-center gap-3 flex-wrap text-sm">
                          <label className="flex items-center gap-1">
                            貼り付ける場所
                            <select className={`${input}`} value={copyAfter} onChange={(e) => setCopyAfter(e.target.value)}>
                              <option value="end">いちばん最後</option>
                              {groups.map((g) => (
                                <option key={g.id} value={g.id}>
                                  {g.no}. {g.name || "（名称なし）"} の後
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="flex items-center gap-1 text-xs">
                            <input type="checkbox" checked={copyReprice} onChange={(e) => setCopyReprice(e.target.checked)} />
                            単価は単価表の最新にする（単価表にない品目・手入力の単価はコピー元のまま）
                          </label>
                          <button
                            type="button"
                            className="bg-blue-600 text-white rounded px-3 py-1 text-sm disabled:opacity-40"
                            disabled={copySel.length === 0}
                            onClick={pasteCopyGroups}
                          >
                            選んだ工事区分を貼り付け（{copySel.length}件）
                          </button>
                        </div>
                      </div>
                    )}
                    {copyMsg && <p className="text-xs text-green-700 mt-2">{copyMsg} 順番は各工事区分の ⠿ か ▲▼ で入れ替えられます。</p>}
                  </>
                )}
              </div>
            )}
          </section>

          {/* 4. 表紙の経費 */}
          <section className="bg-white border rounded-lg p-4 mb-4">
            <h2 className="font-bold mb-2">4. 表紙の経費と合計</h2>

            <h3 className="text-sm font-bold mt-2 mb-1">運搬費などの追加行</h3>
            <div className="overflow-x-auto">
              <table className="text-sm border-collapse mb-2">
                <thead>
                  <tr className="bg-gray-100 text-left">
                    <th className="p-1 border">名称</th>
                    <th className="p-1 border">規格</th>
                    <th className="p-1 border">単位</th>
                    <th className="p-1 border">数量</th>
                    <th className="p-1 border">単価</th>
                    <th className="p-1 border">金額</th>
                    <th className="p-1 border"></th>
                  </tr>
                </thead>
                <tbody>
                  {extras.map((x) => (
                    <tr key={x.id}>
                      <td className="p-1 border"><input className="w-40 border rounded px-1" value={x.name} onChange={(e) => updateExtra(x.id, { name: e.target.value })} /></td>
                      <td className="p-1 border"><input className="w-32 border rounded px-1" value={x.spec} onChange={(e) => updateExtra(x.id, { spec: e.target.value })} /></td>
                      <td className="p-1 border"><input className="w-12 border rounded px-1" value={x.unit} onChange={(e) => updateExtra(x.id, { unit: e.target.value })} /></td>
                      <td className="p-1 border"><input className="w-16 border rounded px-1 text-right" inputMode="decimal" value={x.qty} onChange={(e) => updateExtra(x.id, { qty: Number(e.target.value) || 0 })} /></td>
                      <td className="p-1 border"><input className="w-24 border rounded px-1 text-right" inputMode="numeric" value={x.unitPrice} onChange={(e) => updateExtra(x.id, { unitPrice: Number(e.target.value.replace(/,/g, "")) || 0 })} /></td>
                      <td className="p-1 border text-right whitespace-nowrap">{num(x.qty * x.unitPrice)}</td>
                      <td className="p-1 border">
                        <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => setExtras((xs) => xs.filter((y) => y.id !== x.id))}>
                          削除
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap gap-2 mb-4">
              {EXTRA_PRESETS.map((p, i) => (
                <button
                  key={i}
                  type="button"
                  className="text-xs border rounded px-2 py-1 hover:bg-gray-50"
                  onClick={() => setExtras((xs) => [...xs, { id: newId("x"), ...p }])}
                >
                  ＋ {p.name}{p.spec && `（${p.spec}）`} ¥{p.unitPrice.toLocaleString("ja-JP")}/{p.unit}
                </button>
              ))}
              <button
                type="button"
                className="text-xs border rounded px-2 py-1 hover:bg-gray-50"
                onClick={() => setExtras((xs) => [...xs, { id: newId("x"), name: "", spec: "", unit: "式", qty: 1, unitPrice: 0 }])}
              >
                ＋ 空の行
              </button>
            </div>

            <h3 className="text-sm font-bold mt-2 mb-1">見積書の行と摘要</h3>
            <p className="text-xs text-gray-600 mb-1">
              撤去労務費・諸経費・法定福利費は、金額を入れるとその金額になります（空にすると自動の計算に戻ります）。「削除」で見積書から外せます。
            </p>
            <div className="overflow-x-auto">
              <table className="text-sm mb-3">
                <thead>
                  <tr className="text-left text-xs text-gray-500">
                    <th className="pr-6 font-normal"></th>
                    <th className="text-right font-normal">金額</th>
                    <th className="pl-4 font-normal">摘要（見積書の右端の欄）</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {groups.map((g, i) => (
                    <tr key={g.id}>
                      <td className="pr-6 py-0.5">{g.no}. {g.name}</td>
                      <td className="text-right whitespace-nowrap">{yen(coverCalc.groupTotals[i])}</td>
                      <td className="pl-4 py-0.5">
                        <input className={`${input} w-56`} value={g.remark ?? ""} onChange={(e) => updateGroup(g.id, (x) => ({ ...x, remark: e.target.value }))} />
                      </td>
                      <td></td>
                    </tr>
                  ))}
                  {fixedRow("removal", "撤去労務費", `（労務費 ${yen(coverCalc.labor)} × ${Math.round(settings.removalRate * 100)}%）`)}
                  {extras.map((x) => (
                    <tr key={x.id}>
                      <td className="pr-6 py-0.5">{x.name}</td>
                      <td className="text-right whitespace-nowrap">{yen(x.qty * x.unitPrice)}</td>
                      <td className="pl-4 py-0.5">
                        <input className={`${input} w-56`} value={x.remark ?? ""} onChange={(e) => updateExtra(x.id, { remark: e.target.value })} />
                      </td>
                      <td className="pl-2">
                        <button type="button" className="text-xs text-red-600 hover:underline" onClick={() => setExtras((xs) => xs.filter((y) => y.id !== x.id))}>
                          削除
                        </button>
                      </td>
                    </tr>
                  ))}
                  {fixedRow(
                    "overhead",
                    "諸経費",
                    `（約${Math.round(settings.overheadRate * 100)}%、税抜小計を${coverCalc.roundUnit.toLocaleString("ja-JP")}円単位にそろえる）`,
                  )}
                  {fixedRow("welfare", "法定福利費", `（労務費総額 ${yen(coverCalc.welfareLabor)} × ${(settings.welfareRate * 100).toFixed(2)}%）`)}
                  <tr>
                    <td colSpan={4} className="py-2">
                      <p className="text-xs text-gray-600 mb-1">※の注意書き（見積書の「10％対象 税抜小計」の上に入ります）</p>
                      <div className="max-w-3xl">
                        <NoteLines notes={coverNotes} placeholder="例：解体工事の見積りは別途" onChange={setCoverNotes} />
                      </div>
                    </td>
                  </tr>
                  <tr className="border-t">
                    <td className="pr-6 py-0.5 font-bold">税抜小計</td>
                    <td className="text-right font-bold whitespace-nowrap">{yen(coverCalc.subtotal)}</td>
                    <td></td>
                  </tr>
                  <tr>
                    <td className="pr-6 py-0.5">消費税</td>
                    <td className="text-right whitespace-nowrap">{yen(coverCalc.tax)}</td>
                    <td></td>
                  </tr>
                  <tr>
                    <td className="pr-6 py-0.5 font-bold text-lg">合計金額</td>
                    <td className="text-right font-bold text-lg whitespace-nowrap">{yen(coverCalc.total)}</td>
                    <td></td>
                  </tr>
                </tbody>
              </table>
            </div>

            <button type="button" className="text-sm text-blue-600 hover:underline" onClick={() => setShowSettings((v) => !v)}>
              {showSettings ? "計算の設定を閉じる" : "計算の設定を変える"}
            </button>
            {showSettings && (
              <div key={settingsVersion} className="grid sm:grid-cols-2 md:grid-cols-3 gap-3 mt-3 text-sm">
                <label>雑材料消耗品（材料費の%）
                  <input className={`${input} w-full`} defaultValue={settings.miscRate * 100} onChange={(e) => setSetting("miscRate", e.target.value, true)} />
                </label>
                <label>工事区分の計をそろえる単位（円）
                  <select className={`${input} w-full`} value={settings.groupRoundUnit} onChange={(e) => setSetting("groupRoundUnit", e.target.value)}>
                    {[1, 100, 1000, 10000].map((u) => <option key={u} value={u}>{u.toLocaleString("ja-JP")}</option>)}
                  </select>
                </label>
                <label>撤去労務費（労務費の%）
                  <input className={`${input} w-full`} defaultValue={settings.removalRate * 100} onChange={(e) => setSetting("removalRate", e.target.value, true)} />
                </label>
                <label>法定福利費（%）
                  <input className={`${input} w-full`} defaultValue={settings.welfareRate * 100} onChange={(e) => setSetting("welfareRate", e.target.value, true)} />
                </label>
                <label>諸経費の目安（%）
                  <input className={`${input} w-full`} defaultValue={settings.overheadRate * 100} onChange={(e) => setSetting("overheadRate", e.target.value, true)} />
                </label>
                <label>税抜小計をそろえる単位（円）
                  <select className={`${input} w-full`} value={settings.subtotalRoundUnit} onChange={(e) => setSetting("subtotalRoundUnit", e.target.value)}>
                    <option value={0}>自動（500万円未満は1万円、以上は10万円）</option>
                    {[1000, 5000, 10000, 100000].map((u) => <option key={u} value={u}>{u.toLocaleString("ja-JP")}</option>)}
                  </select>
                </label>
                <label>この日数より古い単価は「要確認」
                  <input className={`${input} w-full`} inputMode="numeric" defaultValue={settings.staleDays} onChange={(e) => setSetting("staleDays", e.target.value)} />
                </label>
              </div>
            )}
          </section>

          {/* 5. 保存 */}
          <section className="bg-white border rounded-lg p-4 mb-4">
            <h2 className="font-bold mb-2">5. 見積りを保存</h2>
            <p className="text-sm text-gray-600 mb-3">
              保存した見積りは「見積り事例」に入り、あとで「似た見積りから作る」の一覧の「このまま開いて直す」から、保存した時の内容のまま開いて直せます。
              似た見積りを探す時の候補にもなります。
            </p>
            {!canSave ? (
              <p className="text-sm text-gray-600">保存するには「見積り事例」の「操作」以上の権限が必要です。</p>
            ) : (
              <>
                <div className="text-sm mb-3">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-gray-600">似た見積りを探す時の条件：</span>
                    {conditionParts(saveCond).length > 0 ? (
                      conditionParts(saveCond).map((part, i) => (
                        <span key={i} className="bg-gray-100 rounded px-1.5 py-0.5 text-xs whitespace-nowrap">{part}</span>
                      ))
                    ) : (
                      <span className="text-xs text-gray-500">未入力（保存する時に、件名と品目から推測して入れます）</span>
                    )}
                    {saveNote && <span className="text-xs text-gray-600">メモ：{saveNote}</span>}
                    <button type="button" className="text-xs text-blue-600 hover:underline" onClick={() => setShowSaveCond((v) => !v)}>
                      {showSaveCond ? "閉じる" : "条件とメモを直す"}
                    </button>
                  </div>
                  {showSaveCond && (
                    <div className="border rounded p-3 mt-2 bg-gray-50/60 space-y-3">
                      <QuoteConditionsForm value={saveCond} onChange={setSaveCond} />
                      <label className="text-sm block">
                        メモ（この見積りの特徴など。例：発電機から、ハウス移設あり）
                        <input className={`${input} w-full`} value={saveNote} onChange={(e) => setSaveNote(e.target.value)} />
                      </label>
                    </div>
                  )}
                </div>

                {canRegister ? (
                  <div className="text-sm mb-3">
                    <label className="flex items-start gap-2">
                      <input type="checkbox" className="mt-1" checked={registerPrices} onChange={(e) => setRegisterPrices(e.target.checked)} />
                      <span>
                        保存する時に、単価表にない品目・変えた単価を「材料単価」にも登録する（会社名「{cover.client.trim() || "宛先なし"}」。単価が空の品目は単価なしで登録）
                        <span className="block text-xs text-gray-600">
                          新しく保存：{regSummary(regNew)}
                          {linked && ` ／ 上書き保存：${regSummary(regOverwrite)}（この見積りから前に登録した単価と入れ替え）`}
                          {regList.length > 0 && (
                            <button type="button" className="ml-2 text-blue-600 hover:underline" onClick={() => setShowRegList((v) => !v)}>
                              {showRegList ? "閉じる" : "登録する単価を見る"}
                            </button>
                          )}
                        </span>
                      </span>
                    </label>
                    {showRegList && regList.length > 0 && (
                      <div className="overflow-x-auto mt-2 ml-6">
                        <table className="text-xs border-collapse">
                          <thead>
                            <tr className="bg-gray-100 text-left">
                              <th className="p-1 border">一覧</th>
                              <th className="p-1 border">名称</th>
                              <th className="p-1 border">規格</th>
                              <th className="p-1 border">単位</th>
                              <th className="p-1 border text-right">単価</th>
                              <th className="p-1 border">区分</th>
                            </tr>
                          </thead>
                          <tbody>
                            {regList.map((r, i) => (
                              <tr key={i}>
                                <td className="p-1 border whitespace-nowrap">{r.category}</td>
                                <td className="p-1 border">{r.name}</td>
                                <td className="p-1 border">{displayText(r.specification)}</td>
                                <td className="p-1 border">{r.unit}</td>
                                <td className="p-1 border text-right whitespace-nowrap">{r.unit_price > 0 ? yen(r.unit_price) : <span className="text-orange-700">単価なし</span>}</td>
                                <td className="p-1 border whitespace-nowrap">{r.sale_type}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-gray-500 mb-3">材料単価にも登録するには「材料単価」の「操作」以上の権限が必要です（見積りの保存はできます）。</p>
                )}

                <p className="text-sm mb-2">
                  {linked ? (
                    <>
                      上書き保存する先：<b>「{linked.title}」</b>
                      <span className="text-gray-600">（見積日 {linked.quoteDate ?? "日付不明"} ／ 税抜 {yen(linked.subtotal)}）</span>
                    </>
                  ) : (
                    <span className="text-gray-600">まだ保存していない見積りです。「新しく保存」で保存してください。</span>
                  )}
                </p>
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    className="bg-blue-600 text-white px-5 py-2 rounded hover:bg-blue-700 disabled:opacity-50"
                    disabled={saving}
                    onClick={() => saveQuote(false)}
                  >
                    {saving && !confirmOverwrite ? "保存中..." : "新しく保存"}
                  </button>
                  <button
                    type="button"
                    className="border border-red-500 text-red-700 bg-white px-5 py-2 rounded hover:bg-red-50 disabled:opacity-40"
                    disabled={saving || !linked?.id}
                    title={linked ? `「${linked.title}」を上書きします` : "保存した見積りを開いた時・保存した後に使えます"}
                    onClick={() => {
                      setSaveMsgs([]);
                      setConfirmOverwrite(true);
                    }}
                  >
                    上書き保存
                  </button>
                  <span className="text-xs text-gray-500">新しく保存すると、元の見積りはそのまま残ります。</span>
                </div>

                {confirmOverwrite && linked && (
                  <div className="border-2 border-red-300 bg-red-50 rounded-lg p-3 mt-3 text-sm">
                    <p className="font-bold text-red-800 mb-1">上書きの確認</p>
                    <p>
                      見積り事例の<b>「{linked.title}」</b>（見積日 {linked.quoteDate ?? "日付不明"} ／ 税抜 {yen(linked.subtotal)}）を、
                      いまの内容（件名「{cover.title || "（件名なし）"}」／ 見積日 {date || "なし"} ／ 税抜 {yen(coverCalc.subtotal)}）で置き換えます。
                      上書きすると、元の内容には戻せません。
                    </p>
                    {registerPrices && canRegister && (
                      <p className="mt-1">
                        {canReplace
                          ? `材料単価の、この見積りから前に登録した単価も、いまの内容（${regSummary(regOverwrite)}）に入れ替えます。`
                          : `材料単価には、単価表にない品目・変えた単価（${regSummary(regNew)}）を足します。`}
                      </p>
                    )}
                    {linked.sourceFile && (
                      <p className="text-red-700 mt-1">
                        これはExcelから登録した過去の見積り（{linked.sourceFile}）です。上書きすると、登録した時の内訳がいまの内容に変わります。
                        残しておきたい時は「やめる」を押して「新しく保存」してください。
                      </p>
                    )}
                    <div className="flex items-center gap-2 mt-2 flex-wrap">
                      <button
                        type="button"
                        className="bg-red-600 text-white px-4 py-1.5 rounded hover:bg-red-700 disabled:opacity-50"
                        disabled={saving}
                        onClick={() => saveQuote(true)}
                      >
                        {saving ? "上書き中..." : "上書きする"}
                      </button>
                      <button type="button" className="text-sm text-gray-700 hover:underline" disabled={saving} onClick={() => setConfirmOverwrite(false)}>
                        やめる
                      </button>
                      <span className="text-xs text-gray-600">「上書きする」を押すと、もう一度確認が出ます。</span>
                    </div>
                  </div>
                )}
                {saveMsgs.map((m, i) => (
                  <p key={i} className={`text-sm mt-2 ${m.ok ? "text-green-700" : "text-red-600"}`}>{m.text}</p>
                ))}
              </>
            )}
          </section>

          <div className="flex items-center gap-3 mb-10">
            <button
              type="button"
              className="bg-green-600 text-white px-6 py-3 rounded hover:bg-green-700 disabled:opacity-50"
              disabled={downloading}
              onClick={handleDownload}
            >
              {downloading ? "作成中..." : "見積書Excelをダウンロード"}
            </button>
            <span className="text-sm text-gray-600">表紙「見積書」と「内訳」の2シートで作ります。</span>
          </div>
        </>
      )}
    </div>
  );
}
