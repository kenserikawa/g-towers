-- =============================================================
-- Collaborative Annotations Migration
-- Comments, Disputes, Verified Badges, Profiles
-- Run in: Dashboard → SQL Editor → New query
-- =============================================================

-- 1. Profiles table
CREATE TABLE IF NOT EXISTS profiles (
  id           UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT 'ANONYMOUS',
  role         TEXT NOT NULL DEFAULT 'contributor'
    CHECK (role IN ('viewer', 'contributor', 'admin'))
);

ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read profiles" ON profiles;
CREATE POLICY "Public read profiles" ON profiles FOR SELECT USING (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "Insert own profile" ON profiles;
CREATE POLICY "Insert own profile" ON profiles FOR INSERT WITH CHECK (id = auth.uid());

DROP POLICY IF EXISTS "Update own profile" ON profiles;
CREATE POLICY "Update own profile" ON profiles FOR UPDATE USING (id = auth.uid());

-- Auto-create profile on signup via trigger
CREATE OR REPLACE FUNCTION public.create_profile_on_signup()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.profiles (id, display_name)
  VALUES (NEW.id, COALESCE(SPLIT_PART(NEW.email, '@', 1), 'ANONYMOUS'))
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP TRIGGER IF EXISTS trg_create_profile ON auth.users;
CREATE TRIGGER trg_create_profile
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION create_profile_on_signup();

-- Backfill profiles for existing users
INSERT INTO profiles (id, display_name)
SELECT id, COALESCE(SPLIT_PART(email, '@', 1), 'ANONYMOUS')
FROM auth.users
ON CONFLICT (id) DO NOTHING;

-- 2. Comments table
CREATE TABLE IF NOT EXISTS pin_comments (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pin_id     UUID NOT NULL REFERENCES pins(id) ON DELETE CASCADE,
  owner_id   UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  body       TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  CONSTRAINT body_not_empty CHECK (char_length(trim(body)) > 0),
  CONSTRAINT body_max_length CHECK (char_length(body) <= 600)
);

ALTER TABLE pin_comments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Read comments" ON pin_comments;
CREATE POLICY "Read comments" ON pin_comments FOR SELECT USING (auth.uid() IS NOT NULL);

DROP POLICY IF EXISTS "Insert own comments" ON pin_comments;
CREATE POLICY "Insert own comments" ON pin_comments FOR INSERT WITH CHECK (owner_id = auth.uid());

DROP POLICY IF EXISTS "Delete own comments" ON pin_comments;
CREATE POLICY "Delete own comments" ON pin_comments FOR DELETE USING (
  owner_id = auth.uid() OR
  EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND role = 'admin')
);

CREATE INDEX IF NOT EXISTS idx_comments_pin_id ON pin_comments(pin_id);

-- 3. Dispute + Verified columns on pins
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='dispute_flag') THEN
    ALTER TABLE pins ADD COLUMN dispute_flag boolean DEFAULT false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='dispute_reason') THEN
    ALTER TABLE pins ADD COLUMN dispute_reason text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='disputed_by') THEN
    ALTER TABLE pins ADD COLUMN disputed_by uuid REFERENCES auth.users(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='disputed_at') THEN
    ALTER TABLE pins ADD COLUMN disputed_at timestamptz;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='verified') THEN
    ALTER TABLE pins ADD COLUMN verified boolean DEFAULT false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='verified_by') THEN
    ALTER TABLE pins ADD COLUMN verified_by uuid REFERENCES auth.users(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='pins' AND column_name='verified_at') THEN
    ALTER TABLE pins ADD COLUMN verified_at timestamptz;
  END IF;
END $$;

-- 4. Realtime for comments
DO $$ BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE pin_comments;
  EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
