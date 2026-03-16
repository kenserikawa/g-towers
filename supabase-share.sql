-- =============================================================
-- SHARE LINK SYSTEM
-- Run in Supabase SQL Editor
-- =============================================================

BEGIN;

-- ---- Schema changes ----
ALTER TABLE pins ADD COLUMN IF NOT EXISTS share_enabled BOOLEAN DEFAULT true;

CREATE TABLE IF NOT EXISTS share_views (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pin_id     UUID REFERENCES pins(id) ON DELETE CASCADE,
  viewed_at  TIMESTAMPTZ DEFAULT now(),
  referrer   TEXT CHECK (char_length(referrer) <= 2048),
  user_agent TEXT CHECK (char_length(user_agent) <= 1024)
);

CREATE INDEX IF NOT EXISTS idx_share_views_pin_id ON share_views(pin_id);
CREATE INDEX IF NOT EXISTS idx_pins_share_enabled ON pins(id) WHERE share_enabled = true;

-- ---- RLS ----
ALTER TABLE share_views ENABLE ROW LEVEL SECURITY;

CREATE POLICY "owner_read_share_views" ON share_views
  FOR SELECT TO authenticated
  USING (pin_id IN (SELECT id FROM pins WHERE created_by = auth.uid()));

-- Anon read policies for share page
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'pins' AND policyname = 'anon_read_shared_pins') THEN
    CREATE POLICY "anon_read_shared_pins" ON pins
      FOR SELECT TO anon USING (share_enabled = true);
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'pin_photos' AND policyname = 'anon_read_shared_pin_photos') THEN
    CREATE POLICY "anon_read_shared_pin_photos" ON pin_photos
      FOR SELECT TO anon
      USING (pin_id IN (SELECT id FROM pins WHERE share_enabled = true));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'pin_comments' AND policyname = 'anon_read_shared_pin_comments') THEN
    CREATE POLICY "anon_read_shared_pin_comments" ON pin_comments
      FOR SELECT TO anon
      USING (pin_id IN (SELECT id FROM pins WHERE share_enabled = true));
  END IF;
END $$;

-- ---- RPC: Log share view (callable by anon) ----
CREATE OR REPLACE FUNCTION log_share_view(target_pin_id UUID, p_referrer TEXT DEFAULT NULL, p_user_agent TEXT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pins WHERE id = target_pin_id AND share_enabled = true) THEN
    INSERT INTO share_views (pin_id, referrer, user_agent)
    VALUES (target_pin_id, LEFT(p_referrer, 2048), LEFT(p_user_agent, 1024));
  END IF;
END;
$$;

-- ---- RPC: Get comment authors for shared pin (no profile leak) ----
CREATE OR REPLACE FUNCTION get_comment_authors(p_pin_id UUID)
RETURNS TABLE(owner_id UUID, display_name TEXT)
LANGUAGE sql
SECURITY DEFINER SET search_path = public
AS $$
  SELECT p.id, p.display_name
  FROM profiles p
  WHERE p.id IN (
    SELECT DISTINCT c.owner_id FROM pin_comments c WHERE c.pin_id = p_pin_id
  )
  AND EXISTS (SELECT 1 FROM pins WHERE id = p_pin_id AND share_enabled = true);
$$;

-- ---- RPC: Get view count (authenticated owner only) ----
CREATE OR REPLACE FUNCTION get_pin_view_count(p_pin_id UUID)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pins WHERE id = p_pin_id AND created_by = auth.uid()) THEN
    RETURN 0;
  END IF;
  RETURN (SELECT COUNT(*)::INT FROM share_views WHERE pin_id = p_pin_id);
END;
$$;

COMMIT;
