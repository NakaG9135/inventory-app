-- 040 日報ログの編集
-- ・日報ログ「編集」：どの日報も、内容（会社名・現場名・月日・時間・車両・作業員・作業内容・使用部材）を全部修正できる
-- ・日報ログ「操作」：自分が登録した日報だけ、登録してから3日（72時間）以内なら修正できる
-- ・修正すると「いつ・誰が」を記録する
--     操作の人が修正した記録 → 日報ログを「閲覧」以上で見られる全員に表示
--     編集の人が修正した記録 → 日報ログ「編集」の人だけに表示
-- ・使用部材の数量が変わったら、在庫数も差分だけ動かす（盛替の行は今までどおり在庫を動かさない）。
--     増えた分：その現場の材料確保から先に引き、足りない分を在庫から引く（登録時と同じ順）
--     減った分：在庫に戻す
--   個数ロック中の商品は、ロックのトリガーで在庫数が変わらない（日報の修正自体は保存される）
-- DROP 文は使わない（policy は ALTER で絞る）。関数の中には DELETE（材料の入れ替え・確保の使い切り）がある

-- ========== 登録日時（3日の起点） ==========
-- 一時保存してから後で登録した日報は created_at が一時保存の日時なので、登録した日時を別に持つ
alter table public.daily_reports
  add column if not exists confirmed_at timestamptz;

-- 既存の日報：一時保存→登録した記録が操作ログにあればその日時、なければ作成日時
update public.daily_reports r
set confirmed_at = coalesce((
    select min(l.created_at) from public.operation_logs l
    where l.table_name = 'daily_reports'
      and l.record_id = r.id::text
      and l.action = 'update'
      and l.old_data->>'status' = 'draft'
      and l.new_data->>'status' = 'confirmed'
  ), r.created_at, now())
where r.status = 'confirmed' and r.confirmed_at is null;

create or replace function public.daily_reports_set_confirmed_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.status = 'confirmed'
     and (tg_op = 'INSERT' or old.status is distinct from 'confirmed') then
    new.confirmed_at := now();
  elsif tg_op = 'UPDATE' then
    -- 登録日時は書き換えさせない
    new.confirmed_at := old.confirmed_at;
  end if;
  return new;
end;
$$;

create or replace trigger daily_reports_set_confirmed_at
  before insert or update on public.daily_reports
  for each row execute function public.daily_reports_set_confirmed_at();

-- ========== 直接の書き換えを一時保存だけに絞る ==========
-- 登録済みの日報は下の edit_daily_report を通してだけ修正できる（3日の制限を抜けられないように）
alter policy "perm_update_daily_reports" on public.daily_reports
  using (user_id = auth.uid() and status = 'draft' and (select public.page_level('report')) >= 2)
  with check (user_id = auth.uid());

-- 日報の材料の追加・削除は、自分の日報に対してだけ（登録・一時保存の画面で使う）
alter policy "perm_insert_daily_report_materials" on public.daily_report_materials
  with check (
    (select public.page_level('report')) >= 2
    and exists (select 1 from public.daily_reports r where r.id = report_id and r.user_id = auth.uid())
  );
alter policy "perm_delete_daily_report_materials" on public.daily_report_materials
  using (
    (select public.page_level('report')) >= 2
    and exists (select 1 from public.daily_reports r where r.id = report_id and r.user_id = auth.uid())
  );

-- ========== 修正の記録 ==========
create table if not exists public.daily_report_edits (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references public.daily_reports(id) on delete cascade,
  editor_id uuid references auth.users(id) on delete set null,
  editor_name text not null default '',
  editor_level smallint not null,       -- 修正したときの日報ログの権限（2=操作 / 3=編集）
  changes text not null default '',     -- 何を直したか（例：作業内容、使用部材）
  edited_at timestamptz not null default now()
);

create index if not exists daily_report_edits_report_idx on public.daily_report_edits (report_id, edited_at);

alter table public.daily_report_edits enable row level security;

-- 操作の人の修正は閲覧以上の全員、編集の人の修正は編集の人だけ
create policy "select_daily_report_edits" on public.daily_report_edits
  for select to authenticated
  using (
    (editor_level < 3 and (select public.page_level('report_logs')) >= 1)
    or (select public.page_level('report_logs')) >= 3
  );
-- 追加は edit_daily_report（security definer）からだけ。直接の追加・変更・削除の policy は作らない

-- ========== 修正できるか（画面の「修正」ボタン用にも使う） ==========
create or replace function public.can_edit_daily_report(p_report_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select case
      when public.page_level('report_logs') >= 3 then true
      when public.page_level('report_logs') >= 2
           and r.user_id = auth.uid()
           and coalesce(r.confirmed_at, r.created_at) > now() - interval '3 days' then true
      else false
    end
    from public.daily_reports r
    where r.id = p_report_id and r.status = 'confirmed'
  ), false);
$$;

-- ========== 修正 ==========
-- p_report: {company_name, site_name, work_date, work_time, vehicles[], workers[], work_description, material_group_labels[]}
-- p_materials: [{item_id, quantity, group_index, note}]
create or replace function public.edit_daily_report(p_report_id uuid, p_report jsonb, p_materials jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_level smallint := public.page_level('report_logs');
  v_old public.daily_reports%rowtype;
  v_new_site text := coalesce(trim(p_report->>'site_name'), '');
  v_new_company text := coalesce(trim(p_report->>'company_name'), '');
  v_old_mats jsonb;
  v_new_mats jsonb;
  v_changes text[] := '{}';
  v_reserve_site uuid;
  v_name text;
  d record;
  ri record;
  v_left integer;
  v_take integer;
  v_morikae text[] := array['盛替', '盛替え', '盛変え', '盛変', '盛換え', '盛換'];
begin
  if v_uid is null then
    raise exception 'ログインしてください' using errcode = '42501';
  end if;

  select * into v_old from public.daily_reports where id = p_report_id for update;
  if not found or v_old.status <> 'confirmed' then
    raise exception '日報が見つかりません';
  end if;

  if v_level >= 3 then
    null;
  elsif v_level >= 2 and v_old.user_id = v_uid then
    if coalesce(v_old.confirmed_at, v_old.created_at) <= now() - interval '3 days' then
      raise exception '登録から3日を過ぎたため修正できません' using errcode = '42501';
    end if;
  else
    raise exception '権限がありません' using errcode = '42501';
  end if;

  if v_new_site = '' then
    raise exception '現場名が空です';
  end if;
  if coalesce(p_report->>'work_date', '') = '' then
    raise exception '月日が空です';
  end if;

  -- 部材（数量0や商品未選択の行は除く）
  select coalesce(jsonb_agg(jsonb_build_object(
           'item_id', m->>'item_id',
           'quantity', (m->>'quantity')::integer,
           'group_index', coalesce((m->>'group_index')::integer, 0),
           'note', coalesce(m->>'note', ''))
         order by coalesce((m->>'group_index')::integer, 0)), '[]'::jsonb)
    into v_new_mats
    from jsonb_array_elements(coalesce(p_materials, '[]'::jsonb)) m
   where coalesce(m->>'item_id', '') <> '' and coalesce((m->>'quantity')::integer, 0) > 0;

  select coalesce(jsonb_agg(jsonb_build_object(
           'item_id', item_id::text, 'quantity', quantity, 'group_index', coalesce(group_index, 0), 'note', coalesce(note, ''))
         order by coalesce(group_index, 0)), '[]'::jsonb)
    into v_old_mats
    from public.daily_report_materials where report_id = p_report_id;

  -- 何を直したか
  if v_old.company_name is distinct from v_new_company then v_changes := array_append(v_changes, '会社名'::text); end if;
  if v_old.site_name is distinct from v_new_site then v_changes := array_append(v_changes, '現場名'::text); end if;
  if v_old.work_date::text is distinct from (p_report->>'work_date') then v_changes := array_append(v_changes, '月日'::text); end if;
  if coalesce(v_old.work_time, '') is distinct from coalesce(p_report->>'work_time', '') then v_changes := array_append(v_changes, '時間'::text); end if;
  if coalesce(v_old.vehicles, '{}') is distinct from coalesce(array(select jsonb_array_elements_text(p_report->'vehicles')), '{}') then v_changes := array_append(v_changes, '使用車両'::text); end if;
  if coalesce(v_old.workers, '{}') is distinct from coalesce(array(select jsonb_array_elements_text(p_report->'workers')), '{}') then v_changes := array_append(v_changes, '作業員'::text); end if;
  if coalesce(v_old.work_description, '') is distinct from coalesce(trim(p_report->>'work_description'), '') then v_changes := array_append(v_changes, '作業内容'::text); end if;
  if coalesce(v_old.material_group_labels, '{}') is distinct from coalesce(array(select jsonb_array_elements_text(p_report->'material_group_labels')), '{}')
     or not (v_old_mats @> v_new_mats and v_new_mats @> v_old_mats)
     or jsonb_array_length(v_old_mats) <> jsonb_array_length(v_new_mats) then
    v_changes := array_append(v_changes, '使用部材'::text);
  end if;

  if array_length(v_changes, 1) is null then
    return; -- 変更なし
  end if;

  -- 日報本体
  update public.daily_reports set
    company_name = v_new_company,
    site_name = v_new_site,
    work_date = (p_report->>'work_date')::date,
    work_time = nullif(p_report->>'work_time', ''),
    vehicles = coalesce(array(select jsonb_array_elements_text(p_report->'vehicles')), '{}'),
    workers = coalesce(array(select jsonb_array_elements_text(p_report->'workers')), '{}'),
    work_description = nullif(trim(coalesce(p_report->>'work_description', '')), ''),
    material_group_labels = coalesce(array(select jsonb_array_elements_text(p_report->'material_group_labels')), '{}')
  where id = p_report_id;

  -- 部材が変わったときだけ、入れ替えて在庫を差分だけ動かす
  if '使用部材' = any(v_changes) then
    select id into v_reserve_site from public.material_reserve_sites where site_name = v_new_site limit 1;
    select coalesce(name, '') into v_name from public.users_profile where id = v_uid;

    -- 在庫を動かす数量（盛替の行は除く）を商品ごとに比べる
    for d in
      with olds as (
        select (m->>'item_id')::uuid as item_id, sum((m->>'quantity')::integer) as qty
          from jsonb_array_elements(v_old_mats) m
         where not exists (select 1 from unnest(v_morikae) k where (m->>'note') like '%' || k || '%')
         group by 1
      ), news as (
        select (m->>'item_id')::uuid as item_id, sum((m->>'quantity')::integer) as qty
          from jsonb_array_elements(v_new_mats) m
         where not exists (select 1 from unnest(v_morikae) k where (m->>'note') like '%' || k || '%')
         group by 1
      )
      select coalesce(n.item_id, o.item_id) as item_id,
             coalesce(n.qty, 0) - coalesce(o.qty, 0) as delta
        from news n full join olds o on o.item_id = n.item_id
    loop
      continue when d.delta = 0;

      if d.delta > 0 then
        -- 増えた分：材料確保から先に引く
        v_left := d.delta;
        if v_reserve_site is not null then
          for ri in
            select id, quantity from public.material_reserve_items
             where site_id = v_reserve_site and item_id = d.item_id
             order by planned_date, created_at
             for update
          loop
            exit when v_left <= 0;
            v_take := least(ri.quantity, v_left);
            if ri.quantity - v_take <= 0 then
              delete from public.material_reserve_items where id = ri.id;
            else
              update public.material_reserve_items
                 set quantity = ri.quantity - v_take, updated_at = now()
               where id = ri.id;
            end if;
            v_left := v_left - v_take;
          end loop;
        end if;
        if v_left > 0 then
          update public.inventory set quantity = quantity - v_left where id = d.item_id;
        end if;
        insert into public.inventory_logs (item_id, change_type, quantity, user_id, company_name, site_name)
        values (d.item_id, 'out', d.delta, v_uid, v_new_company, v_new_site);
      else
        -- 減った分：在庫に戻す
        update public.inventory set quantity = quantity + (-d.delta) where id = d.item_id;
        insert into public.inventory_logs (item_id, change_type, quantity, user_id, company_name, site_name)
        values (d.item_id, 'in', -d.delta, v_uid, v_new_company, v_new_site);
      end if;
    end loop;

    delete from public.daily_report_materials where report_id = p_report_id;
    insert into public.daily_report_materials (report_id, item_id, quantity, group_index, note)
    select p_report_id, (m->>'item_id')::uuid, (m->>'quantity')::integer, (m->>'group_index')::integer, m->>'note'
      from jsonb_array_elements(v_new_mats) m;
  end if;

  select coalesce(name, '') into v_name from public.users_profile where id = v_uid;
  insert into public.daily_report_edits (report_id, editor_id, editor_name, editor_level, changes)
  values (p_report_id, v_uid, coalesce(v_name, ''), case when v_level >= 3 then 3 else 2 end, array_to_string(v_changes, '、'));
end;
$$;

-- ログインしていない呼び出しは関数の中で断る（auth.uid() が空）
grant execute on function public.can_edit_daily_report(uuid) to authenticated;
grant execute on function public.edit_daily_report(uuid, jsonb, jsonb) to authenticated;
grant select on public.daily_report_edits to authenticated;

notify pgrst, 'reload schema';
