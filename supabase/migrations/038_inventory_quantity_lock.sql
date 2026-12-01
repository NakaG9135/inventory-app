-- 038 在庫の個数ロック
-- 社長（is_super_admin、現在は「中島 悠介admin」）が指定した商品だけ、在庫数を固定する。
-- ロック中は、入出庫・材料確保・日報の出庫・在庫マスタの編集など、どの画面・どの経路から更新しても
-- 在庫数はそのまま（エラーにはせず、数量の変更だけを取り消す）。ほかの項目（名前など）や
-- 入出庫・日報の記録は今までどおり保存される。
-- ロック中の商品は削除できない（先に解除する）。
-- ロックの切り替えは社長だけ。SQL Editor など、ログインユーザーのいない保守作業からは切り替えられる。

alter table public.inventory
  add column if not exists quantity_locked boolean not null default false;

create or replace function public.inventory_quantity_lock_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'DELETE' then
    if old.quantity_locked then
      raise exception '個数ロック中の商品は削除できません。先にロックを解除してください。'
        using errcode = 'P0001';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.quantity_locked and auth.uid() is not null and not public.is_super_admin() then
      raise exception '個数ロックを設定できるのは社長のアカウントだけです。' using errcode = '42501';
    end if;
    return new;
  end if;

  -- UPDATE
  if new.quantity_locked is distinct from old.quantity_locked
     and auth.uid() is not null and not public.is_super_admin() then
    raise exception '個数ロックを切り替えられるのは社長のアカウントだけです。' using errcode = '42501';
  end if;

  -- ロック中のまま（解除と同時でない）なら、数量の変更だけを取り消す
  if old.quantity_locked and new.quantity_locked then
    new.quantity := old.quantity;
  end if;
  return new;
end;
$$;

-- 名前を zz_ より前にして、操作ログ（zz_log_operation、AFTER）より先に必ず動くようにする
create or replace trigger inventory_quantity_lock_guard
  before insert or update or delete on public.inventory
  for each row execute function public.inventory_quantity_lock_guard();

-- 操作ログで「個数ロック: いいえ→はい」と表示する
create or replace function public.op_field_label(p_col text)
returns text
language sql
immutable
set search_path = public
as $$
  select case p_col
    when 'quantity' then '数量'
    when 'site_name' then '現場名'
    when 'company_name' then '会社名'
    when 'manager_name' then '担当者'
    when 'registrant_name' then '登録者'
    when 'operator_name' then '操作者'
    when 'name' then '名前'
    when 'type' then '種類'
    when 'maker' then 'メーカー'
    when 'detail' then '詳細'
    when 'unit' then '単位'
    when 'unit_price' then '単価'
    when 'specification' then '規格'
    when 'category' then '区分'
    when 'source_file' then '取込元'
    when 'planned_date' then '予定日'
    when 'status' then '状態'
    when 'returned' then '返却'
    when 'returned_at' then '返却日時'
    when 'return_type' then '返却種別'
    when 'period_start' then '貸出開始'
    when 'period_end' then '貸出終了'
    when 'level' then '権限'
    when 'preset_key' then 'プリセット'
    when 'role' then '部署'
    when 'address' then '住所'
    when 'office_location' then '事務所'
    when 'number' then 'ナンバー'
    when 'vehicle_type' then '車種'
    when 'model' then 'タイプ'
    when 'fuel_type' then '燃料'
    when 'work_date' then '作業日'
    when 'work_time' then '時間'
    when 'work_description' then '作業内容'
    when 'workers' then '作業員'
    when 'vehicles' then '使用車両'
    when 'note' then '備考'
    when 'email' then 'メール'
    when 'locked' then 'ロック'
    when 'quantity_locked' then '個数ロック'
    else p_col
  end;
$$;

notify pgrst, 'reload schema';
