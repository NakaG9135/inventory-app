-- 039 在庫の個数ロックを権限管理の項目「在庫の個数ロック」(inventory_lock) にする
-- 操作以上＝個数ロックの切り替えができる。初期値は全員「見えない」（＝社長だけ）なので、今できる人は変わらない。
-- 他の人に許可できるのは社長だけ（権限管理・操作ログと同じ扱い）。
-- 🔒 の表示と、ロック中の数量保護（038 のトリガー）は誰にでも効く。

create or replace function public.permission_page_keys()
returns text[]
language sql
immutable
set search_path = public
as $$
  select array[
    'inventory', 'reserves', 'lending', 'sites', 'report', 'report_logs',
    'material_prices', 'quotes', 'quote_cases', 'logs', 'master', 'vehicles', 'workers', 'settings',
    'permissions', 'operation_logs', 'inventory_lock'
  ]::text[];
$$;

create or replace function public.default_page_level(p_role text, p_page text)
returns smallint
language sql
immutable
set search_path = public
as $$
  select case
    when p_page in ('permissions', 'operation_logs', 'employees', 'inventory_lock') then 0
    when p_role = 'admin' then
      case when p_page in ('material_prices', 'quotes', 'quote_cases') then 1 else 3 end
    else
      case p_page
        when 'inventory' then 2
        when 'reserves' then 2
        when 'lending' then 2
        when 'sites' then 2
        when 'report' then 2
        when 'report_logs' then 1
        else 0
      end
  end::smallint;
$$;

create or replace function public.op_page_label(p_key text)
returns text
language sql
immutable
set search_path = public
as $$
  select case p_key
    when 'inventory' then '在庫一覧'
    when 'reserves' then '材料確保'
    when 'lending' then '貸出管理'
    when 'sites' then '現場リスト'
    when 'report' then '日報'
    when 'report_logs' then '日報ログ'
    when 'material_prices' then '材料単価'
    when 'quotes' then '見積り作成'
    when 'quote_cases' then '見積り事例'
    when 'logs' then '入出庫ログ'
    when 'master' then '商品マスタ'
    when 'vehicles' then '車両管理'
    when 'workers' then '作業員名簿'
    when 'settings' then 'システム設定'
    when 'permissions' then '権限管理'
    when 'operation_logs' then '操作ログ'
    when 'employees' then '従業員名簿'
    when 'inventory_lock' then '在庫の個数ロック'
    else coalesce(p_key, '')
  end;
$$;

create or replace function public.is_protected_permission_page(p_page text)
returns boolean
language sql
immutable
set search_path = public
as $$
  select p_page in ('permissions', 'operation_logs', 'inventory_lock');
$$;

-- すべてのプリセットに「見えない」で行を作る
insert into public.permission_preset_levels (preset_key, page_key, level, updated_at)
select ps.key, 'inventory_lock', 0, now()
from public.permission_presets ps
on conflict (preset_key, page_key) do nothing;

-- ロックの切り替え：社長だけ → 「在庫の個数ロック」が操作以上の人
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
    if new.quantity_locked and auth.uid() is not null and public.page_level('inventory_lock') < 2 then
      raise exception '個数ロックを設定する権限がありません。' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.quantity_locked is distinct from old.quantity_locked
     and auth.uid() is not null and public.page_level('inventory_lock') < 2 then
    raise exception '個数ロックを切り替える権限がありません。' using errcode = '42501';
  end if;

  -- ロック中のまま（解除と同時でない）なら、数量の変更だけを取り消す
  if old.quantity_locked and new.quantity_locked then
    new.quantity := old.quantity;
  end if;
  return new;
end;
$$;

notify pgrst, 'reload schema';
