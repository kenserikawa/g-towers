-- ============================================================
-- Leaderboard: each kind of point once per pin, and deleted pins
-- take their points with them
-- ============================================================
-- Before (supabase-leaderboard.sql):
--   * on_pin_update gave points every time a field went from empty to
--     filled (frequency +20, power +15, cell id +20, device +10, radius +10),
--     so emptying and refilling a field farmed points. The same with
--     verify (+50), dispute (-20) and resolve (+30), and verified_pins
--     went up on every re-verify.
--   * on_photo_insert counted the photos the pin has now, so deleting and
--     re-uploading photos gave +15 each time again.
--   * Deleting a pin kept all its points, so create -> delete -> create
--     farmed points without limit.
--
-- After (point values unchanged):
--   * Each event type is awarded at most once per pin; photos at most
--     3 times per pin, as before.
--   * verified_pins / disputed_pins follow each pin's current state.
--   * Deleting a pin removes its score events and takes its points and
--     counters back from user_stats.
--
-- The functions are only replaced if the live ones are exactly the
-- versions from supabase-leaderboard.sql (or from this file, on a re-run).
-- Otherwise nothing changes and the error says which function differs.
-- Safe to run more than once. Run it in the Supabase SQL Editor.

begin;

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

-- 4. Check: points already farmed before this fix (read-only).
--    All zeros means nothing to clean up. Otherwise the leaderboard still
--    counts those points; they can be removed separately.
with numbered as (
  select event_type, points,
         row_number() over (partition by pin_id, event_type order by created_at, id) as n
  from score_events
  where pin_id is not null
), duplicated as (
  select * from numbered
  where (event_type = 'has_photo' and n > 3) or (event_type <> 'has_photo' and n > 1)
)
select
  (select count(*) from duplicated)                                 as duplicated_events,
  (select coalesce(sum(points), 0) from duplicated)                 as duplicated_points,
  (select count(*) from score_events where pin_id is null)          as events_of_deleted_pins,
  (select coalesce(sum(points), 0) from score_events where pin_id is null) as points_of_deleted_pins;
