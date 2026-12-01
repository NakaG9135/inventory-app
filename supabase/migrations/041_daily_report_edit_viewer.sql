-- 041 日報ログ「閲覧」の人も、自分が登録した日報を登録から3日以内なら修正できるようにする
-- （040 では「操作」以上だけだった）。条件・在庫の扱い・修正履歴は「操作」の人と同じ：
--   自分の日報だけ・登録から3日（72時間）以内・履歴は日報ログを閲覧以上で見られる全員に表示
-- 修正の記録 editor_level には修正したときの実際の権限（1=閲覧 / 2=操作 / 3=編集）を入れる
-- 関数を作り直すだけ（表・policy は 040 のまま）。関数の中に DELETE がある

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
      when public.page_level('report_logs') >= 1
           and r.user_id = auth.uid()
           and coalesce(r.confirmed_at, r.created_at) > now() - interval '3 days' then true
      else false
    end
    from public.daily_reports r
    where r.id = p_report_id and r.status = 'confirmed'
  ), false);
$$;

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
  elsif v_level >= 1 and v_old.user_id = v_uid then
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
  values (p_report_id, v_uid, coalesce(v_name, ''), least(v_level, 3), array_to_string(v_changes, '、'));
end;
$$;

notify pgrst, 'reload schema';
