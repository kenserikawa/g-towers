-- ============================================================
-- Photo upload: only the pin's owner can add photos to a pin
-- ============================================================
-- Before: any signed-in user could
--   * upload files into any pin's folder in the pin-photos bucket, and
--   * insert pin_photos rows on any pin, with no file behind them and even
--     with somebody else as created_by. Every row fires on_photo_insert()
--     (supabase-leaderboard.sql), which gives created_by 15 leaderboard
--     points (first 3 photos per pin), so this could be used to farm points.
--
-- After (matches the app, where only the pin owner can open the edit modal):
--   * storage: upload only into '<pin_id>/...' of a pin you own
--   * pin_photos: only on a pin you own, created_by must be you,
--     storage_path must be inside that pin's folder, and the file must
--     already exist (the app uploads the file first, then inserts the row;
--     see uploadPhoto in js/db.js)
--
-- Safe to run more than once. Run it in the Supabase SQL Editor.

begin;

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

commit;

-- 3. Check: for photos, only the two "Pin owner ..." policies should appear.
--    Any other policy listed here that covers the pin-photos bucket or
--    pin_photos would still let more people add photos, because
--    permissive policies are OR-ed together.
select schemaname, tablename, policyname, cmd, roles
from pg_policies
where cmd in ('INSERT', 'ALL')
  and (
    (schemaname = 'storage' and tablename = 'objects')
    or (schemaname = 'public' and tablename = 'pin_photos')
  )
order by tablename, policyname;
