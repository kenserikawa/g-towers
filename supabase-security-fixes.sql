-- ============================================================
-- Security fixes, all in one (December 2026)
-- ============================================================
-- Bundles, in this order, the bodies of:
--   1. supabase-photo-delete-policy.sql    only the uploader or the pin owner deletes photos
--   2. supabase-photo-upload-policy.sql    only the pin owner adds photos
--   3. supabase-pins-profiles-guard.sql    only the owner edits a pin; nobody makes themselves admin
--   4. supabase-leaderboard-once-per-pin.sql  each kind of point once per pin
-- See each file for the details. This file is generated from them: if one
-- changes, regenerate this one (or run the four files instead).
--
-- Everything runs in ONE transaction: if any step fails, nothing changes.
-- Safe to run more than once. Paste it whole into the Supabase SQL Editor.
-- The last result is a table with one row per check: "ok" should be true
-- (and "Admins" should list only people who really are admins).

begin;

-- ############################################################
-- supabase-photo-delete-policy.sql
-- ############################################################

-- 1. Storage files
drop policy if exists "Authenticated delete pin photos" on storage.objects;
drop policy if exists "Public delete pin photos" on storage.objects;
drop policy if exists "Owner delete pin photos" on storage.objects;

create policy "Owner delete pin photos"
  on storage.objects for delete
  to authenticated
  using (
    bucket_id = 'pin-photos'
    and (
      owner_id = (select auth.uid())::text
      or exists (
        -- objects.name, not name: inside this subquery a bare "name" is pins.name (the tower name)
        select 1 from public.pins p
        where p.id::text = (storage.foldername(objects.name))[1]
          and p.created_by = (select auth.uid())
      )
    )
  );

-- 2. pin_photos rows
drop policy if exists "Owner delete pin_photos" on public.pin_photos;

create policy "Owner delete pin_photos"
  on public.pin_photos for delete
  to authenticated
  using (
    created_by = (select auth.uid())
    or exists (
      select 1 from public.pins p
      where p.id = pin_photos.pin_id
        and p.created_by = (select auth.uid())
    )
  );


-- ############################################################
-- supabase-photo-upload-policy.sql
-- ############################################################

-- 1. Storage files
drop policy if exists "Public upload pin photos" on storage.objects;
drop policy if exists "Authenticated upload pin photos" on storage.objects;
drop policy if exists "Pin owner upload pin photos" on storage.objects;

create policy "Pin owner upload pin photos"
  on storage.objects for insert
  to authenticated
  with check (
    bucket_id = 'pin-photos'
    and exists (
      -- objects.name, not name: inside this subquery a bare "name" is pins.name (the tower name)
      select 1 from public.pins p
      where p.id::text = (storage.foldername(objects.name))[1]
        and p.created_by = (select auth.uid())
    )
  );

-- 2. pin_photos rows
drop policy if exists "Public insert pin_photos" on public.pin_photos;
drop policy if exists "Authenticated insert pin_photos" on public.pin_photos;
-- Found on the live DB but not in any script of this repo (role public):
-- it would OR in and keep inserts open, so it goes too.
drop policy if exists "Owner insert pin_photos" on public.pin_photos;
drop policy if exists "Pin owner insert pin_photos" on public.pin_photos;

create policy "Pin owner insert pin_photos"
  on public.pin_photos for insert
  to authenticated
  with check (
    created_by = (select auth.uid())
    and exists (
      select 1 from public.pins p
      where p.id = pin_photos.pin_id
        and p.created_by = (select auth.uid())
    )
    and pin_photos.storage_path like pin_photos.pin_id::text || '/%'
    and exists (
      select 1 from storage.objects o
      where o.bucket_id = 'pin-photos'
        and o.name = pin_photos.storage_path
    )
  );


-- ############################################################
-- supabase-pins-profiles-guard.sql
-- ############################################################

-- 1. Pins ------------------------------------------------------

create or replace function public.guard_pin_write()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  uid uuid := auth.uid();
  is_owner boolean;
  is_admin boolean;
  -- Everything that is not "content": ownership, bookkeeping,
  -- verification and dispute fields (each has its own rule below)
  meta_cols text[] := array[
    'created_by', 'created_at', 'updated_at',
    'verified', 'verified_by', 'verified_at',
    'dispute_flag', 'dispute_reason', 'disputed_by', 'disputed_at'
  ];
begin
  if uid is null then
    return new;  -- SQL Editor / service role
  end if;

  if tg_op = 'INSERT' then
    new.created_by := uid;
    new.verified := false;
    new.verified_by := null;
    new.verified_at := null;
    new.dispute_flag := false;
    new.dispute_reason := null;
    new.disputed_by := null;
    new.disputed_at := null;
    return new;
  end if;

  if new.created_by is distinct from old.created_by then
    raise exception 'The owner of a pin cannot be changed' using errcode = '42501';
  end if;

  is_owner := uid = old.created_by;
  is_admin := exists (select 1 from profiles where id = uid and role = 'admin');

  -- Content: owner only
  if not is_owner and (to_jsonb(new) - meta_cols) is distinct from (to_jsonb(old) - meta_cols) then
    raise exception 'Only the owner can edit this pin' using errcode = '42501';
  end if;

  -- Verification: admins only, as themselves
  if (new.verified, new.verified_by, new.verified_at)
     is distinct from (old.verified, old.verified_by, old.verified_at) then
    if not is_admin then
      raise exception 'Only admins can verify pins' using errcode = '42501';
    end if;
    if new.verified is true and new.verified_by is distinct from uid then
      raise exception 'verified_by must be the admin verifying the pin' using errcode = '42501';
    end if;
  end if;

  -- Disputes: opened by others, resolved by the owner or an admin
  if (new.dispute_flag, new.dispute_reason, new.disputed_by, new.disputed_at)
     is distinct from (old.dispute_flag, old.dispute_reason, old.disputed_by, old.disputed_at) then
    if old.dispute_flag is not true and new.dispute_flag is true then
      if is_owner then
        raise exception 'You cannot dispute your own pin' using errcode = '42501';
      end if;
      if new.disputed_by is distinct from uid then
        raise exception 'disputed_by must be the user opening the dispute' using errcode = '42501';
      end if;
    elsif old.dispute_flag is true and new.dispute_flag is not true then
      if not (is_owner or is_admin) then
        raise exception 'Only the owner or an admin can resolve a dispute' using errcode = '42501';
      end if;
    else
      raise exception 'Dispute details can only change when opening or resolving it' using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_pins_guard on public.pins;
create trigger trg_pins_guard
  before insert or update on public.pins
  for each row execute function public.guard_pin_write();

-- The trigger already forces created_by; the policy states it too
drop policy if exists "Owner insert pins" on public.pins;
create policy "Owner insert pins"
  on public.pins for insert
  to authenticated
  with check (created_by = (select auth.uid()));

-- 2. Profiles --------------------------------------------------

create or replace function public.guard_profile_write()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if auth.uid() is null then
    return new;  -- SQL Editor / service role / signup trigger
  end if;

  if tg_op = 'INSERT' then
    new.role := 'contributor';
    return new;
  end if;

  if new.id is distinct from old.id then
    raise exception 'A profile id cannot be changed' using errcode = '42501';
  end if;
  if new.role is distinct from old.role then
    raise exception 'Roles can only be changed by an administrator from the SQL Editor' using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_profiles_guard on public.profiles;
create trigger trg_profiles_guard
  before insert or update on public.profiles
  for each row execute function public.guard_profile_write();


-- ############################################################
-- supabase-leaderboard-once-per-pin.sql
-- ############################################################

-- 0. Refuse to overwrite functions that differ from this repo -------------
do $$
declare
  f record;
begin
  for f in
    select * from (values
      -- name, md5(prosrc) of supabase-leaderboard.sql version, of this file's version
      ('on_pin_update',   'c359b46c9cb2200ff07381f52de49527', 'a25b16866293acb1de56fc541e9920a3'),
      ('on_photo_insert', 'fb9ca5f77e7a243a6aed24607a418b17', '395421ce4ab74b6517a660f82649332b')
    ) as t(name, repo_md5, new_md5)
  loop
    if not exists (
      select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.proname = f.name
        and md5(p.prosrc) in (f.repo_md5, f.new_md5)
    ) then
      raise exception 'public.%() is not the version from supabase-leaderboard.sql, so nothing was changed. Send its definition: select pg_get_functiondef(''public.%()''::regprocedure);', f.name, f.name;
    end if;
  end loop;
end $$;

-- 1. Pin updates: each event once per pin ---------------------------------
create or replace function public.on_pin_update()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  v_points int := 0;
  v_meta jsonb;
  v_event record;
  v_state_changed boolean;
begin
  v_meta := jsonb_build_object('lat', new.lat, 'lng', new.lng);

  insert into user_stats (user_id) values (new.created_by)
  on conflict (user_id) do nothing;

  -- Points: only the first time each event happens on this pin
  for v_event in
    select e.event_type, e.points
    from (values
      ('has_frequency',          20, old.frequency_ghz is null and new.frequency_ghz is not null),
      ('has_power_dbm',          15, old.power_dbm is null and new.power_dbm is not null),
      ('has_cell_id',            20, old.cell_id is null and new.cell_id is not null),
      ('has_measurement_device', 10, old.measurement_device is null and new.measurement_device is not null),
      ('has_radius',             10, old.radius_m is null and new.radius_m is not null),
      ('pin_verified',           50, old.verified is not true and new.verified is true),
      ('pin_disputed',          -20, old.dispute_flag is not true and new.dispute_flag is true),
      ('dispute_resolved',       30, old.dispute_flag is true and new.dispute_flag is not true)
    ) as e(event_type, points, happened)
    where e.happened
  loop
    if not exists (
      select 1 from score_events
      where pin_id = new.id and event_type = v_event.event_type
    ) then
      insert into score_events (user_id, event_type, points, pin_id, metadata)
      values (new.created_by, v_event.event_type, v_event.points, new.id, v_meta);
      v_points := v_points + v_event.points;
    end if;
  end loop;

  -- Counters follow the pin's current state (they give no points)
  v_state_changed := (old.verified is true) is distinct from (new.verified is true)
                  or (old.dispute_flag is true) is distinct from (new.dispute_flag is true);

  if old.verified is not true and new.verified is true then
    update user_stats set verified_pins = verified_pins + 1 where user_id = new.created_by;
  elsif old.verified is true and new.verified is not true then
    update user_stats set verified_pins = greatest(verified_pins - 1, 0) where user_id = new.created_by;
  end if;

  if old.dispute_flag is not true and new.dispute_flag is true then
    update user_stats set disputed_pins = disputed_pins + 1 where user_id = new.created_by;
  elsif old.dispute_flag is true and new.dispute_flag is not true then
    update user_stats set disputed_pins = greatest(disputed_pins - 1, 0) where user_id = new.created_by;
  end if;

  if v_points != 0 then
    update user_stats
    set total_score = total_score + v_points, updated_at = now()
    where user_id = new.created_by;
  end if;

  if v_points != 0 or v_state_changed then
    perform recalc_rank(new.created_by);
  end if;

  return new;
end;
$$;

-- 2. Photos: at most 3 photo events per pin, ever ------------------------
create or replace function public.on_photo_insert()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  v_awarded int;
begin
  insert into user_stats (user_id) values (new.created_by)
  on conflict (user_id) do nothing;

  -- Serialise photo inserts on the same pin so the count below is exact
  perform 1 from pins where id = new.pin_id for update;

  select count(*) into v_awarded
  from score_events
  where pin_id = new.pin_id and event_type = 'has_photo';

  if v_awarded < 3 then
    insert into score_events (user_id, event_type, points, pin_id)
    values (new.created_by, 'has_photo', 15, new.pin_id);

    update user_stats
    set total_score = total_score + 15,
        total_photos = total_photos + 1,
        updated_at = now()
    where user_id = new.created_by;

    perform recalc_rank(new.created_by);
  end if;

  return new;
end;
$$;

-- 3. Deleting a pin takes its points and counters back --------------------
create or replace function public.on_pin_delete()
returns trigger
language plpgsql
security definer set search_path = public
as $$
declare
  r record;
begin
  for r in
    select user_id,
           sum(points)::int as points,
           (count(*) filter (where event_type = 'has_photo'))::int as photos
    from score_events
    where pin_id = old.id
    group by user_id
  loop
    update user_stats
    set total_score = total_score - r.points,
        total_photos = greatest(total_photos - r.photos, 0),
        updated_at = now()
    where user_id = r.user_id;

    if r.user_id is distinct from old.created_by then
      perform recalc_rank(r.user_id);
    end if;
  end loop;

  delete from score_events where pin_id = old.id;

  update user_stats
  set total_pins = greatest(total_pins - 1, 0),
      verified_pins = greatest(verified_pins - (old.verified is true)::int, 0),
      disputed_pins = greatest(disputed_pins - (old.dispute_flag is true)::int, 0),
      updated_at = now()
  where user_id = old.created_by;

  perform recalc_rank(old.created_by);
  return old;
end;
$$;

drop trigger if exists trigger_pin_delete on public.pins;
create trigger trigger_pin_delete
  before delete on public.pins
  for each row execute function public.on_pin_delete();


commit;

-- ============================================================
-- Result: one row per check
-- ============================================================
with pol as (
  select tablename, policyname, cmd
  from pg_policies
  where (schemaname = 'storage' and tablename = 'objects')
     or (schemaname = 'public' and tablename in ('pin_photos', 'pins', 'profiles'))
), numbered as (
  select event_type, points,
         row_number() over (partition by pin_id, event_type order by created_at, id) as n
  from public.score_events
  where pin_id is not null
), duplicated as (
  select * from numbered
  where (event_type = 'has_photo' and n > 3) or (event_type <> 'has_photo' and n > 1)
), checks (check_name, result, expected) as (
  values
    ('1. Borrar fotos (storage)',
     (select string_agg(policyname, ', ' order by policyname) from pol
       where tablename = 'objects' and cmd in ('DELETE', 'ALL')),
     'Owner delete pin photos'),
    ('1. Borrar fotos (pin_photos)',
     (select string_agg(policyname, ', ' order by policyname) from pol
       where tablename = 'pin_photos' and cmd in ('DELETE', 'ALL')),
     'Owner delete pin_photos'),
    ('2. Subir fotos (storage)',
     (select string_agg(policyname, ', ' order by policyname) from pol
       where tablename = 'objects' and cmd in ('INSERT', 'ALL')),
     'Pin owner upload pin photos'),
    ('2. Subir fotos (pin_photos)',
     (select string_agg(policyname, ', ' order by policyname) from pol
       where tablename = 'pin_photos' and cmd in ('INSERT', 'ALL')),
     'Pin owner insert pin_photos'),
    ('1+2. Fotos: carpeta sacada de la ruta del fichero',
     (select string_agg(policyname, ', ' order by policyname) from pg_policies
       where schemaname = 'storage' and tablename = 'objects'
         and coalesce(qual, '') || coalesce(with_check, '') like '%foldername(objects.name)%'),
     'Owner delete pin photos, Pin owner upload pin photos'),
    ('3. Políticas de pins',
     (select string_agg(policyname || ' (' || cmd || ')', ', ' order by policyname) from pol
       where tablename = 'pins'),
     'Authenticated read pins (SELECT), Authenticated verify and dispute pins (UPDATE), '
       || 'Owner delete pins (DELETE), Owner insert pins (INSERT), Owner update pins (UPDATE), '
       || 'anon_read_shared_pins (SELECT)'),
    ('3. Políticas de profiles',
     (select string_agg(policyname || ' (' || cmd || ')', ', ' order by policyname) from pol
       where tablename = 'profiles'),
     'Insert own profile (INSERT), Public read profiles (SELECT), Update own profile (UPDATE)'),
    ('3+4. Triggers de protección',
     (select string_agg(tgname, ', ' order by tgname) from pg_trigger
       where not tgisinternal
         and tgname in ('trg_pins_guard', 'trg_profiles_guard', 'trigger_pin_delete')),
     'trg_pins_guard, trg_profiles_guard, trigger_pin_delete'),
    ('4. Puntos inflados de antes',
     format('%s eventos duplicados (%s pts), %s eventos de pines borrados (%s pts)',
       (select count(*) from duplicated),
       (select coalesce(sum(points), 0) from duplicated),
       (select count(*) from public.score_events where pin_id is null),
       (select coalesce(sum(points), 0) from public.score_events where pin_id is null)),
     '0 eventos duplicados (0 pts), 0 eventos de pines borrados (0 pts)'),
    ('Admins (revisar a mano)',
     coalesce((select string_agg(display_name, ', ' order by display_name)
               from public.profiles where role = 'admin'), '(ninguno)'),
     null)
)
select check_name,
       result,
       case when expected is null then null else result is not distinct from expected end as ok,
       expected
from checks;
