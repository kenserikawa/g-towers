-- =============================================================
-- HOTFIX: Fix "Database error saving new user" on signup
-- Run in: Supabase Dashboard → SQL Editor → New query
--
-- Root cause: create_profile_on_signup() lacks search_path,
-- so SECURITY DEFINER can't resolve the profiles table.
-- =============================================================

-- Step 1: Verify the profiles table exists
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'profiles'
  ) THEN
    RAISE EXCEPTION 'profiles table does not exist — run supabase-annotations-migrate.sql first';
  END IF;
END $$;

-- Step 2: Recreate the trigger function with explicit search_path
CREATE OR REPLACE FUNCTION public.create_profile_on_signup()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name)
  VALUES (NEW.id, COALESCE(SPLIT_PART(NEW.email, '@', 1), 'ANONYMOUS'))
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Step 3: Recreate the trigger (safe to re-run)
DROP TRIGGER IF EXISTS trg_create_profile ON auth.users;
CREATE TRIGGER trg_create_profile
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.create_profile_on_signup();

-- Step 4: Backfill any users that signed up while trigger was broken
INSERT INTO public.profiles (id, display_name)
SELECT id, COALESCE(SPLIT_PART(email, '@', 1), 'ANONYMOUS')
FROM auth.users
WHERE id NOT IN (SELECT id FROM public.profiles)
ON CONFLICT (id) DO NOTHING;
