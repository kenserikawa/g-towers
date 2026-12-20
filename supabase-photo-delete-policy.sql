-- ============================================================
-- Photo deletion: only the uploader or the pin's owner
-- ============================================================
-- Before: any signed-in user could delete ANY file in the pin-photos bucket
-- ("Authenticated delete pin photos").
--
-- After, both the storage file and its pin_photos row can be deleted by:
--   * whoever uploaded it, or
--   * the owner of the pin it belongs to, so deleting a pin, or removing
--     photos while editing it, cleans up everything on that pin.
-- File and row follow the same rule, so they can always be removed together.
--
-- Files are stored as '<pin_id>/<timestamp>_<n>.jpg' (see uploadPhoto in js/db.js).
-- Safe to run more than once. Run it in the Supabase SQL Editor.

begin;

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

commit;

-- 3. Check: for photos, only the two "Owner delete ..." policies should appear.
--    Any other policy listed here that covers the pin-photos bucket or
--    pin_photos would still let more people delete photos, because
--    permissive policies are OR-ed together.
select schemaname, tablename, policyname, cmd, roles
from pg_policies
where cmd in ('DELETE', 'ALL')
  and (
    (schemaname = 'storage' and tablename = 'objects')
    or (schemaname = 'public' and tablename = 'pin_photos')
  )
order by tablename, policyname;
