// Edge Function: validate-pin
// Handles business logic that DB constraints can't express:
//   - Duplicate detection (no two pins within 10m)
//   - Rate limiting (max 20 pins per user per day)
//
// Deploy: supabase functions deploy validate-pin
// Call from client BEFORE inserting the pin.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  try {
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_ANON_KEY') ?? '',
      { global: { headers: { Authorization: req.headers.get('Authorization')! } } }
    )

    const pin = await req.json()

    // 1. Duplicate detection — no two pins within 10 meters
    // Uses Haversine approximation: 0.0001 degrees ≈ 11 meters at equator
    const tolerance = 0.0001
    const { data: nearby } = await supabase
      .from('pins')
      .select('id, name')
      .gte('lat', pin.lat - tolerance)
      .lte('lat', pin.lat + tolerance)
      .gte('lng', pin.lng - tolerance)
      .lte('lng', pin.lng + tolerance)

    // Exclude the pin being edited (if updating)
    const duplicates = (nearby || []).filter((p: any) => p.id !== pin.editing_id)
    if (duplicates.length > 0) {
      return new Response(
        JSON.stringify({
          layer: 'edge_function',
          code: 'DUPLICATE_PIN',
          field: null,
          message: 'A pin already exists within 10m: ' + duplicates[0].name,
        }),
        { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // 2. Rate limiting — max 20 pins per user per day
    const { data: { user } } = await supabase.auth.getUser()
    if (user && !pin.editing_id) {
      const oneDayAgo = new Date(Date.now() - 86400000).toISOString()
      const { count } = await supabase
        .from('pins')
        .select('*', { count: 'exact', head: true })
        .eq('created_by', user.id)
        .gte('created_at', oneDayAgo)

      if ((count ?? 0) >= 20) {
        return new Response(
          JSON.stringify({
            layer: 'edge_function',
            code: 'RATE_LIMIT',
            field: null,
            message: 'Max 20 pins per day reached. Try again tomorrow.',
          }),
          { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    // All checks passed
    return new Response(
      JSON.stringify({ valid: true }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )

  } catch (err) {
    return new Response(
      JSON.stringify({
        layer: 'edge_function',
        code: 'INTERNAL_ERROR',
        field: null,
        message: 'Validation service error',
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
