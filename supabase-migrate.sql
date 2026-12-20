-- =============================================================
-- Migration: Run this if you already have the old tables
-- (upgrades from the open MVP schema to the hardened schema)
-- =============================================================

-- 1. Add created_by column to pins (if missing)
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_name = 'pins' and column_name = 'created_by'
  ) then
    alter table pins add column created_by uuid references auth.users(id) default auth.uid();
  end if;
end $$;

-- 2. Add created_by column to pin_photos (if missing)
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_name = 'pin_photos' and column_name = 'created_by'
  ) then
    alter table pin_photos add column created_by uuid references auth.users(id) default auth.uid();
  end if;
end $$;

-- 3. Add CHECK constraints (if missing)
do $$ begin alter table pins add constraint chk_name_length check (char_length(name) between 1 and 255); exception when duplicate_object then null; end $$;
do $$ begin alter table pins add constraint chk_status check (status in ('Active', 'Damaged', 'Under Maintenance', 'Unknown')); exception when duplicate_object then null; end $$;
do $$ begin alter table pins add constraint chk_notes_length check (char_length(notes) <= 2000); exception when duplicate_object then null; end $$;
do $$ begin alter table pins add constraint chk_lat check (lat between -90 and 90); exception when duplicate_object then null; end $$;
do $$ begin alter table pins add constraint chk_lng check (lng between -180 and 180); exception when duplicate_object then null; end $$;

-- 4. Drop old RLS policies, then create new ones
-- (drop with IF EXISTS so it's safe to re-run)

-- Pins: drop old open policies
drop policy if exists "Public read pins" on pins;
drop policy if exists "Public insert pins" on pins;
drop policy if exists "Public update pins" on pins;
drop policy if exists "Public delete pins" on pins;
-- Pins: drop new-style policies too (in case this migration is re-run)
drop policy if exists "Authenticated read pins" on pins;
drop policy if exists "Owner insert pins" on pins;
drop policy if exists "Owner update pins" on pins;
drop policy if exists "Owner delete pins" on pins;

-- Pins: create new restricted policies
create policy "Authenticated read pins" on pins for select using (auth.uid() is not null);
create policy "Owner insert pins" on pins for insert with check (auth.uid() is not null);
create policy "Owner update pins" on pins for update using (auth.uid() = created_by);
create policy "Owner delete pins" on pins for delete using (auth.uid() = created_by);

-- Pin photos: drop old open policies
drop policy if exists "Public read pin_photos" on pin_photos;
drop policy if exists "Public insert pin_photos" on pin_photos;
drop policy if exists "Public delete pin_photos" on pin_photos;
-- Pin photos: drop new-style policies too
drop policy if exists "Authenticated read pin_photos" on pin_photos;
drop policy if exists "Authenticated insert pin_photos" on pin_photos;
drop policy if exists "Owner insert pin_photos" on pin_photos;
drop policy if exists "Pin owner insert pin_photos" on pin_photos;
drop policy if exists "Owner delete pin_photos" on pin_photos;

-- Pin photos: create new restricted policies
create policy "Authenticated read pin_photos" on pin_photos for select using (auth.uid() is not null);
-- Only the pin owner can add, with a file already in the pin's folder (see supabase-photo-upload-policy.sql)
create policy "Pin owner insert pin_photos" on pin_photos for insert to authenticated with check (
  created_by = (select auth.uid())
  and exists (select 1 from pins p where p.id = pin_photos.pin_id and p.created_by = (select auth.uid()))
  and pin_photos.storage_path like pin_photos.pin_id::text || '/%'
  and exists (select 1 from storage.objects o where o.bucket_id = 'pin-photos' and o.name = pin_photos.storage_path)
);
-- Uploader or pin owner can delete (see supabase-photo-delete-policy.sql)
create policy "Owner delete pin_photos" on pin_photos for delete to authenticated using (
  created_by = (select auth.uid())
  or exists (select 1 from pins p where p.id = pin_photos.pin_id and p.created_by = (select auth.uid()))
);

-- 5. Storage bucket — ensure it exists
insert into storage.buckets (id, name, public)
values ('pin-photos', 'pin-photos', true)
on conflict (id) do nothing;

-- Try to set limits (may not exist on older Supabase versions)
do $$
begin
  update storage.buckets
  set file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp']
  where id = 'pin-photos';
exception when undefined_column then null;
end $$;

-- 6. Storage policies — drop old, create new
drop policy if exists "Public upload pin photos" on storage.objects;
drop policy if exists "Public read pin photos" on storage.objects;
drop policy if exists "Public delete pin photos" on storage.objects;
drop policy if exists "Authenticated upload pin photos" on storage.objects;
drop policy if exists "Pin owner upload pin photos" on storage.objects;
drop policy if exists "Authenticated delete pin photos" on storage.objects;
drop policy if exists "Owner delete pin photos" on storage.objects;

create policy "Public read pin photos" on storage.objects for select using (bucket_id = 'pin-photos');
-- Photo policies below: objects.name, not name, because inside the pins subquery a bare "name" is pins.name (the tower name)
-- Only the pin owner can upload, into '<pin_id>/...' (see supabase-photo-upload-policy.sql)
create policy "Pin owner upload pin photos" on storage.objects for insert to authenticated with check (
  bucket_id = 'pin-photos'
  and exists (select 1 from public.pins p where p.id::text = (storage.foldername(objects.name))[1] and p.created_by = (select auth.uid()))
);
-- Uploader or pin owner can delete; files live at '<pin_id>/...' (see supabase-photo-delete-policy.sql)
create policy "Owner delete pin photos" on storage.objects for delete to authenticated using (
  bucket_id = 'pin-photos'
  and (
    owner_id = (select auth.uid())::text
    or exists (select 1 from public.pins p where p.id::text = (storage.foldername(objects.name))[1] and p.created_by = (select auth.uid()))
  )
);

-- 7. Enable realtime (safe to re-run — will error silently if already added)
do $$ begin alter publication supabase_realtime add table pins; exception when duplicate_object then null; end $$;
do $$ begin alter publication supabase_realtime add table pin_photos; exception when duplicate_object then null; end $$;
