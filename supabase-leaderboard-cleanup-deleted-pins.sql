-- ============================================================
-- Leaderboard: take back the points of pins deleted before the fix
-- ============================================================
-- Run once, after supabase-leaderboard-once-per-pin.sql (or
-- supabase-security-fixes.sql). Since that fix, deleting a pin takes its
-- points back. Pins deleted before it left their score events behind with
-- pin_id = NULL, and their points and counters still count.
--
-- For each user this subtracts what those events had added:
--   total_score    the points of the events
--   total_pins     1 per 'pin_created'
--   verified_pins  1 per 'pin_verified' (the old trigger never took it back)
--   disputed_pins  disputes minus resolutions
--   total_photos   1 per 'has_photo'
-- then recalculates the rank and moves the events to
-- public.score_events_removed (a copy the app cannot read), so the
-- weekly leaderboard stops counting them too.
--
-- One transaction. Safe to run more than once: a second run finds nothing.
-- The result lists every user: "ok" says the score equals the sum of the
-- user's score events.

begin;

-- 1. Copy of what is removed (RLS on, no policies, no grants: not readable from the app)
create table if not exists public.score_events_removed (
  like public.score_events,
  removed_at     timestamptz not null default now(),
  removed_reason text
);
alter table public.score_events_removed enable row level security;
revoke all on public.score_events_removed from anon, authenticated;

-- 2. Take each user's points and counters back
with removed as (
  select user_id,
         sum(points)::int                                                 as points,
         (count(*) filter (where event_type = 'pin_created'))::int        as pins,
         (count(*) filter (where event_type = 'pin_verified'))::int       as verified,
         greatest(count(*) filter (where event_type = 'pin_disputed')
                - count(*) filter (where event_type = 'dispute_resolved'), 0)::int as disputed,
         (count(*) filter (where event_type = 'has_photo'))::int          as photos
  from public.score_events
  where pin_id is null
  group by user_id
)
update public.user_stats us
set total_score   = us.total_score - r.points,
    total_pins    = greatest(us.total_pins - r.pins, 0),
    verified_pins = greatest(us.verified_pins - r.verified, 0),
    disputed_pins = greatest(us.disputed_pins - r.disputed, 0),
    total_photos  = greatest(us.total_photos - r.photos, 0),
    updated_at    = now()
from removed r
where us.user_id = r.user_id;

-- 3. Recalculate their rank
do $$
declare
  r record;
begin
  for r in select distinct user_id from public.score_events where pin_id is null loop
    perform public.recalc_rank(r.user_id);
  end loop;
end $$;

-- 4. Move the events to the copy
with moved as (
  delete from public.score_events where pin_id is null returning *
)
insert into public.score_events_removed
select moved.*, now(), 'pin deleted before supabase-leaderboard-once-per-pin.sql'
from moved;

commit;

-- 5. Result: one row per user
select coalesce(p.display_name, us.user_id::text)  as usuario,
       coalesce(r.events, 0)                       as eventos_quitados,
       coalesce(r.points, 0)                       as puntos_quitados,
       us.total_score                              as puntos,
       coalesce(e.points, 0)                       as suma_eventos,
       us.total_score = coalesce(e.points, 0)      as ok,
       us.total_pins                               as pines,
       us.verified_pins                            as verificados,
       us.disputed_pins                            as disputados,
       us.total_photos                             as fotos,
       us.rank_label                               as rango
from public.user_stats us
left join public.profiles p on p.id = us.user_id
left join (select user_id, count(*) as events, sum(points)::int as points
           from public.score_events_removed group by user_id) r on r.user_id = us.user_id
left join (select user_id, sum(points)::int as points
           from public.score_events group by user_id) e on e.user_id = us.user_id
order by us.total_score desc;
