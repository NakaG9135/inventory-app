"use client";

import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabaseClient";

// 日報ログから登録済みの日報を修正する画面（全項目）。
// 保存は DB の edit_daily_report で行い、権限（編集=全日報 / 操作=自分の日報で登録から3日以内）・
// 在庫数の差分・修正の記録（いつ・誰が）はすべて DB 側で処理する。

interface InventoryItem {
  id: string;
  type: string;
  maker: string;
  detail: string;
  unit: string;
  quantity: number;
  quantity_locked?: boolean;
}

export interface EditableReport {
  id: string;
  company_name: string;
  site_name: string;
  work_date: string;
  work_time: string | null;
  vehicles: string[];
  workers: string[];
  work_description: string | null;
  material_group_labels: string[] | null;
  daily_report_materials: {
    item_id: string | null;
    quantity: number;
    group_index: number | null;
    note: string;
  }[];
}

interface MatRow {
  key: number;
  item: InventoryItem | null;
  quantity: number;
  note: string;
  search: string;
  showDropdown: boolean;
}

interface Group {
  key: number;
  label: string;
  rows: MatRow[];
}

let keySeq = 1;
const nextKey = () => keySeq++;
const itemLabel = (i: InventoryItem) => `${i.type}　${i.maker}　${i.detail}`;
const emptyRow = (): MatRow => ({ key: nextKey(), item: null, quantity: 0, note: "", search: "", showDropdown: false });

export default function EditReportModal({
  report,
  companies,
  siteNames,
  onClose,
  onSaved,
}: {
  report: EditableReport;
  companies: string[];
  siteNames: string[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [inventory, setInventory] = useState<InventoryItem[]>([]);
  const [registeredVehicles, setRegisteredVehicles] = useState<string[]>([]);
  const [rosterWorkers, setRosterWorkers] = useState<string[]>([]);
  const [loaded, setLoaded] = useState(false);

  const [companyName, setCompanyName] = useState(report.company_name || "");
  const [siteName, setSiteName] = useState(report.site_name || "");
  const [showSiteSuggest, setShowSiteSuggest] = useState(false);
  const [workDate, setWorkDate] = useState(report.work_date);
  const timeParts = (report.work_time || "").split("～");
  const [timeStart, setTimeStart] = useState(timeParts[0] || "");
  const [timeEnd, setTimeEnd] = useState(timeParts[1] || "");
  const [vehicles, setVehicles] = useState<string[]>((report.vehicles || []).filter(Boolean));
  const [customVehicle, setCustomVehicle] = useState("");
  const [workers, setWorkers] = useState<string[]>((report.workers || []).filter(Boolean));
  const [customWorker, setCustomWorker] = useState("");
  const [description, setDescription] = useState(report.work_description || "");
  const [groups, setGroups] = useState<Group[]>([]);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const load = async () => {
      const [inv, veh, wk] = await Promise.all([
        supabase.from("inventory").select("id, type, maker, detail, unit, quantity, quantity_locked").order("type"),
        supabase.from("vehicles").select("number").order("created_at"),
        supabase.from("users_profile").select("name").eq("role", "user").order("name"),
      ]);
      const items = (inv.data || []) as InventoryItem[];
      setInventory(items);
      setRegisteredVehicles((veh.data || []).map((v: any) => v.number));
      setRosterWorkers((wk.data || []).map((w: any) => w.name));

      // 今の部材をグループごとに並べる
      const byId = new Map(items.map((i) => [i.id, i]));
      const labels = report.material_group_labels || [];
      const mats = report.daily_report_materials || [];
      const maxIdx = Math.max(labels.length - 1, ...mats.map((m) => m.group_index ?? 0), 0);
      const g: Group[] = [];
      for (let gi = 0; gi <= maxIdx; gi++) {
        const rows: MatRow[] = mats
          .filter((m) => (m.group_index ?? 0) === gi)
          .map((m) => {
            const item = (m.item_id && byId.get(m.item_id)) || null;
            return { key: nextKey(), item, quantity: m.quantity, note: m.note || "", search: item ? itemLabel(item) : "", showDropdown: false };
          });
        g.push({ key: nextKey(), label: labels[gi] || "", rows: rows.length ? rows : [emptyRow()] });
      }
      setGroups(g);
      setLoaded(true);
    };
    load();
  }, [report]);

  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const updateRow = (gk: number, rk: number, patch: Partial<MatRow>) =>
    setGroups((gs) => gs.map((g) => g.key !== gk ? g : { ...g, rows: g.rows.map((r) => r.key === rk ? { ...r, ...patch } : r) }));

  const search = (q: string) => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    return inventory.filter((i) =>
      i.type?.toLowerCase().includes(s) || i.maker?.toLowerCase().includes(s) || i.detail?.toLowerCase().includes(s),
    ).slice(0, 50);
  };

  const handleSave = async () => {
    const errors: string[] = [];
    if (!siteName.trim()) errors.push("現場名");
    if (!workDate) errors.push("月日");
    if (errors.length) { alert(`以下の項目を入力してください:\n・${errors.join("\n・")}`); return; }
    if (groups.some((g) => g.rows.some((r) => r.search.trim() && !r.item))) {
      alert("商品が選ばれていない部材の行があります。候補から選ぶか、行を削除してください。");
      return;
    }

    const materials = groups.flatMap((g, gi) =>
      g.rows.filter((r) => r.item && r.quantity > 0).map((r) => ({
        item_id: r.item!.id, quantity: r.quantity, group_index: gi, note: r.note || "",
      })),
    );
    const payload = {
      company_name: companyName.trim(),
      site_name: siteName.trim(),
      work_date: workDate,
      work_time: timeStart || timeEnd ? `${timeStart}～${timeEnd}` : "",
      vehicles: vehicles.filter((v) => v.trim()),
      workers: workers.filter((w) => w.trim()),
      work_description: description.trim(),
      material_group_labels: groups.map((g) => g.label.trim()),
    };

    setSaving(true);
    const { error } = await supabase.rpc("edit_daily_report", {
      p_report_id: report.id, p_report: payload, p_materials: materials,
    });
    setSaving(false);
    if (error) { alert(`保存に失敗しました: ${error.message}`); return; }
    onSaved();
  };

  const siteSuggestions = siteName.trim()
    ? siteNames.filter((s) => s.toLowerCase().includes(siteName.trim().toLowerCase()) && s !== siteName).slice(0, 20)
    : [];

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center overflow-y-auto p-2 sm:p-6">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl my-4">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h2 className="font-bold">日報を修正</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
        </div>

        {!loaded ? (
          <p className="p-6 text-sm text-gray-400">読み込み中...</p>
        ) : (
          <div className="p-4 space-y-4 text-sm">
            {/* 基本情報 */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="text-xs text-gray-500 block mb-1">会社名</label>
                <input list="edit-report-companies" value={companyName} onChange={(e) => setCompanyName(e.target.value)}
                  className="border rounded p-2 w-full" />
                <datalist id="edit-report-companies">
                  {companies.map((c) => <option key={c} value={c} />)}
                </datalist>
              </div>
              <div className="relative">
                <label className="text-xs text-gray-500 block mb-1">現場名 *</label>
                <input value={siteName} autoComplete="off"
                  onChange={(e) => { setSiteName(e.target.value); setShowSiteSuggest(true); }}
                  onFocus={() => setShowSiteSuggest(true)}
                  onBlur={() => setTimeout(() => setShowSiteSuggest(false), 150)}
                  className="border rounded p-2 w-full" />
                {showSiteSuggest && siteSuggestions.length > 0 && (
                  <ul className="absolute z-10 bg-white border rounded shadow-lg w-full max-h-40 overflow-y-auto mt-1">
                    {siteSuggestions.map((s) => (
                      <li key={s}>
                        <button onMouseDown={() => { setSiteName(s); setShowSiteSuggest(false); }}
                          className="w-full text-left px-3 py-1.5 hover:bg-blue-50">{s}</button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-1">月日 *</label>
                <input type="date" value={workDate} onChange={(e) => setWorkDate(e.target.value)} className="border rounded p-2 w-full" />
              </div>
              <div>
                <label className="text-xs text-gray-500 block mb-1">時間</label>
                <div className="flex items-center gap-2">
                  <input type="time" value={timeStart} onChange={(e) => setTimeStart(e.target.value)} className="border rounded p-2 flex-1 min-w-0" />
                  <span className="text-gray-500 shrink-0">～</span>
                  <input type="time" value={timeEnd} onChange={(e) => setTimeEnd(e.target.value)} className="border rounded p-2 flex-1 min-w-0" />
                </div>
              </div>
            </div>

            {/* 使用車両 */}
            <div>
              <label className="text-xs text-gray-500 block mb-1">使用車両</label>
              <div className="flex flex-wrap gap-2">
                {[...new Set([...registeredVehicles, ...vehicles])].map((v) => (
                  <label key={v} className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input type="checkbox" checked={vehicles.includes(v)} onChange={() => setVehicles(toggle(vehicles, v))} className="accent-blue-500" />
                    <span>{v}</span>
                  </label>
                ))}
              </div>
              <div className="flex gap-2 mt-2">
                <input value={customVehicle} onChange={(e) => setCustomVehicle(e.target.value)} placeholder="リース車両等を直接入力"
                  className="border rounded p-2 flex-1 min-w-0" />
                <button disabled={!customVehicle.trim()}
                  onClick={() => { const v = customVehicle.trim(); if (!vehicles.includes(v)) setVehicles([...vehicles, v]); setCustomVehicle(""); }}
                  className="text-xs bg-gray-100 hover:bg-gray-200 px-3 rounded disabled:opacity-40 shrink-0">追加</button>
              </div>
            </div>

            {/* 作業員 */}
            <div>
              <label className="text-xs text-gray-500 block mb-1">作業員</label>
              <div className="flex flex-wrap gap-2">
                {[...new Set([...rosterWorkers, ...workers])].map((w) => (
                  <label key={w} className="flex items-center gap-1.5 cursor-pointer select-none">
                    <input type="checkbox" checked={workers.includes(w)} onChange={() => setWorkers(toggle(workers, w))} className="accent-blue-500" />
                    <span>{w}</span>
                  </label>
                ))}
              </div>
              <div className="flex gap-2 mt-2">
                <input value={customWorker} onChange={(e) => setCustomWorker(e.target.value)} placeholder="名簿にない場合は直接入力"
                  className="border rounded p-2 flex-1 min-w-0" />
                <button disabled={!customWorker.trim()}
                  onClick={() => { const w = customWorker.trim(); if (!workers.includes(w)) setWorkers([...workers, w]); setCustomWorker(""); }}
                  className="text-xs bg-gray-100 hover:bg-gray-200 px-3 rounded disabled:opacity-40 shrink-0">追加</button>
              </div>
            </div>

            {/* 作業内容 */}
            <div>
              <label className="text-xs text-gray-500 block mb-1">作業内容</label>
              <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={4}
                className="border rounded p-2 w-full" />
            </div>

            {/* 使用部材 */}
            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-xs text-gray-500">使用部材</label>
                <button onClick={() => setGroups([...groups, { key: nextKey(), label: "", rows: [emptyRow()] }])}
                  className="text-xs bg-blue-50 hover:bg-blue-100 text-blue-600 border border-blue-200 px-3 py-1 rounded font-semibold">
                  ＋ 項目を追加
                </button>
              </div>
              <div className="space-y-3">
                {groups.map((g, gi) => (
                  <div key={g.key} className="border rounded-lg p-3 bg-gray-50">
                    <div className="flex items-center gap-2 mb-2">
                      <span className="font-bold text-blue-600 w-5 shrink-0">{String.fromCharCode(0x2460 + gi)}</span>
                      <input value={g.label} placeholder="工区・場所名"
                        onChange={(e) => setGroups(groups.map((x) => x.key === g.key ? { ...x, label: e.target.value } : x))}
                        className="border rounded p-2 flex-1 min-w-0 bg-white" />
                      {groups.length > 1 && (
                        <button onClick={() => setGroups(groups.filter((x) => x.key !== g.key))}
                          className="text-gray-300 hover:text-red-500 text-lg leading-none px-1">×</button>
                      )}
                    </div>
                    <div className="space-y-2">
                      {g.rows.map((r) => (
                        <div key={r.key} className="border rounded p-2 bg-white">
                          <div className="relative flex gap-2">
                            <input value={r.search} placeholder="商品を検索（種類・メーカー・詳細）" autoComplete="off"
                              onChange={(e) => updateRow(g.key, r.key, { search: e.target.value, item: null, showDropdown: true })}
                              onFocus={() => updateRow(g.key, r.key, { showDropdown: true })}
                              onBlur={() => setTimeout(() => updateRow(g.key, r.key, { showDropdown: false }), 150)}
                              className="border rounded p-2 flex-1 min-w-0" />
                            <button onClick={() => setGroups(groups.map((x) => x.key !== g.key ? x : {
                              ...x, rows: x.rows.length > 1 ? x.rows.filter((y) => y.key !== r.key) : [emptyRow()],
                            }))} className="text-gray-300 hover:text-red-500 text-lg leading-none px-1 shrink-0">×</button>
                            {r.showDropdown && !r.item && r.search.trim() && (() => {
                              const results = search(r.search);
                              return (
                                <ul className="absolute top-full left-0 z-10 bg-white border rounded shadow-lg w-full max-h-40 overflow-y-auto mt-1">
                                  {results.map((item) => (
                                    <li key={item.id}>
                                      <button onMouseDown={() => updateRow(g.key, r.key, { item, search: itemLabel(item), showDropdown: false })}
                                        className="w-full text-left px-3 py-2 hover:bg-blue-50">
                                        <span className="font-medium">{item.detail}</span>
                                        <span className="text-xs text-gray-400 ml-2">（{item.type} / {item.maker}）</span>
                                        <span className="text-xs text-gray-400 ml-1">在庫: {item.quantity}{item.unit}{item.quantity_locked && " 🔒"}</span>
                                      </button>
                                    </li>
                                  ))}
                                  {results.length === 0 && (
                                    <li className="px-3 py-2 text-xs text-gray-400">見つかりません（新しい商品は日報の入力画面か商品マスタで登録してください）</li>
                                  )}
                                </ul>
                              );
                            })()}
                          </div>
                          {r.item && (
                            <div className="flex items-center gap-2 mt-2 flex-wrap">
                              <input type="number" min="1" value={r.quantity || ""} placeholder="数量"
                                onChange={(e) => updateRow(g.key, r.key, { quantity: Math.max(0, Number(e.target.value)) })}
                                className="border rounded p-2 w-24 text-center" />
                              <span className="text-xs text-gray-500">{r.item.unit}</span>
                              <input value={r.note} placeholder="備考（盛替など）"
                                onChange={(e) => updateRow(g.key, r.key, { note: e.target.value })}
                                className="border rounded p-2 flex-1 min-w-0" />
                            </div>
                          )}
                        </div>
                      ))}
                      <button onClick={() => setGroups(groups.map((x) => x.key === g.key ? { ...x, rows: [...x.rows, emptyRow()] } : x))}
                        className="text-xs text-blue-500 hover:text-blue-700">＋ 部材を追加</button>
                    </div>
                  </div>
                ))}
              </div>
              <p className="text-xs text-gray-400 mt-2">
                部材の数量を変えると、差の分だけ在庫数も動きます（増えた分は材料確保→在庫の順に引き、減った分は在庫に戻します）。
                備考に「盛替」とある行と、個数ロック中（🔒）の商品は在庫数が変わりません。
              </p>
            </div>
          </div>
        )}

        <div className="flex justify-end gap-2 border-t px-4 py-3">
          <button onClick={onClose} className="px-4 py-2 rounded text-sm bg-gray-100 hover:bg-gray-200">キャンセル</button>
          <button onClick={handleSave} disabled={!loaded || saving}
            className="px-4 py-2 rounded text-sm bg-blue-500 hover:bg-blue-600 text-white font-bold disabled:opacity-50">
            {saving ? "保存中..." : "保存"}
          </button>
        </div>
      </div>
    </div>
  );
}
