-- ============================================================
-- Pins & profiles: who can change what
-- ============================================================
-- Found on the live database (2026-12-21):
--   * "Authenticated verify and dispute pins" lets ANY signed-in user update
--     ANY column of ANY pin, including created_by. Anyone could take over a
--     pin, and then delete it, its photos, or upload to it.
--   * "Owner insert pins" accepts any created_by, so pins (and the
--     leaderboard points they give) can be attributed to someone else.
--   * "Update own profile" has no column limit, so any user can set
--     role = 'admin' on their own profile.
--
-- RLS cannot limit columns, so BEFORE triggers enforce the rules the app
-- already follows (js/map.js, js/modal.js, js/db.js):
--   pins
--     * created_by is the creator on insert and never changes
--     * content fields (name, location, signal data...): only the owner
--     * verify (verified, verified_by, verified_at): admins only, as themselves
--     * open a dispute: any signed-in user except the owner, as themselves
--     * resolve a dispute: the owner or an admin
--     * new pins always start unverified and undisputed
--   profiles
--     * users can change their display_name, never their role or id
--     * profiles created by users are always 'contributor'
-- Requests without a signed-in user (SQL Editor, service role, signup
-- triggers) are not restricted, so admins are still managed from SQL.
--
-- Run it after supabase-annotations-migrate.sql and supabase-leaderboard.sql
-- (it relies on their columns and policies). Re-running those older scripts
-- later does not undo this: the triggers keep enforcing the rules.
-- Safe to run more than once. Run it in the Supabase SQL Editor.

begin;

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

commit;

-- 3. Check: every policy on pins and profiles. Send this to whoever
--    reviews it: any policy not created by the repo scripts should be
--    looked at, because permissive policies are OR-ed together.
select tablename, policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'public' and tablename in ('pins', 'profiles')
order by tablename, cmd, policyname;
