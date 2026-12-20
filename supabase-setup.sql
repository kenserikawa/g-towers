-- =============================================================
-- 5G Tower Survey — Supabase Schema (Hardened)
-- Run in: Dashboard → SQL Editor → New query
--
-- IMPORTANT: If you already have the old tables, run
-- supabase-migrate.sql instead.
-- =============================================================

-- 1. Pins table with CHECK constraints and ownership
create table if not exists pins (
  id uuid default gen_random_uuid() primary key,
  name text not null constraint chk_name_length check (char_length(name) between 1 and 255),
  status text not null default 'Unknown'
    constraint chk_status check (status in ('Active', 'Damaged', 'Under Maintenance', 'Unknown')),
  notes text default '' constraint chk_notes_length check (char_length(notes) <= 2000),
  lat double precision not null constraint chk_lat check (lat between -90 and 90),
  lng double precision not null constraint chk_lng check (lng between -180 and 180),
  created_by uuid references auth.users(id) default auth.uid(),
  created_at timestamptz default now()
);

-- 2. Pin photos table
create table if not exists pin_photos (
  id uuid default gen_random_uuid() primary key,
  pin_id uuid references pins(id) on delete cascade not null,
  storage_path text not null,
  created_by uuid references auth.users(id) default auth.uid(),
  created_at timestamptz default now()
);

-- 3. Row Level Security — locked down to authenticated users
alter table pins enable row level security;
alter table pin_photos enable row level security;

-- Pins: anyone authenticated can read; only owner can write/delete
create policy "Authenticated read pins"
  on pins for select
  using (auth.uid() is not null);

create policy "Owner insert pins"
  on pins for insert
  with check (auth.uid() is not null);

create policy "Owner update pins"
  on pins for update
  using (auth.uid() = created_by);

create policy "Owner delete pins"
  on pins for delete
  using (auth.uid() = created_by);

-- Pin photos: authenticated can read; only the pin owner can add
-- (see supabase-photo-upload-policy.sql); uploader or pin owner can delete
-- (see supabase-photo-delete-policy.sql)
create policy "Authenticated read pin_photos"
  on pin_photos for select
  using (auth.uid() is not null);

create policy "Pin owner insert pin_photos"
  on pin_photos for insert
  to authenticated
  with check (
    created_by = (select auth.uid())
    and exists (
      select 1 from pins p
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

create policy "Owner delete pin_photos"
  on pin_photos for delete
  to authenticated
  using (
    created_by = (select auth.uid())
    or exists (
      select 1 from pins p
      where p.id = pin_photos.pin_id
        and p.created_by = (select auth.uid())
    )
  );

-- 4. Storage bucket — public reads, restricted uploads
-- Create bucket with basic settings (compatible with all Supabase versions)
insert into storage.buckets (id, name, public)
values ('pin-photos', 'pin-photos', true)
on conflict (id) do nothing;

-- Try to set size/mime limits (ignore error if columns don't exist)
do $$
begin
  update storage.buckets
  set file_size_limit = 5242880,
      allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp']
  where id = 'pin-photos';
exception when undefined_column then
  raise notice 'file_size_limit/allowed_mime_types not supported on this Supabase version';
end $$;

-- 5. Storage policies — public read, only the pin owner can upload,
--    uploader or pin owner can delete (files live at '<pin_id>/...')
create policy "Public read pin photos"
  on storage.objects for select
  using (bucket_id = 'pin-photos');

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

-- 6. Enable realtime (only for authenticated via RLS)
alter publication supabase_realtime add table pins;
alter publication supabase_realtime add table pin_photos;
