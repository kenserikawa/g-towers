// Edge Function: scan-viewport
// Scans a map viewport for 5G/cellular antennas using Street View + GPT-4o Vision.
//
// Required env vars (set in Supabase Dashboard → Edge Functions → Secrets):
//   GOOGLE_STREETVIEW_KEY  — Google Street View Static API key
//   OPENAI_API_KEY         — OpenAI API key with GPT-4o access
//
// Deploy: supabase functions deploy scan-viewport

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const STREETVIEW_KEY = () => Deno.env.get('GOOGLE_STREETVIEW_KEY') ?? ''
const OPENAI_KEY = () => Deno.env.get('OPENAI_API_KEY') ?? ''

// Max images per scan to control costs
const MAX_IMAGES_PER_SCAN = 200
const CONFIDENCE_THRESHOLD = 0.75
const GRID_STEP_METERS = 80

interface ScanRequest {
  south: number
  north: number
  west: number
  east: number
}

interface Detection {
  lat: number
  lng: number
  heading: number
  detected: boolean
  confidence: number
  type: string
  position: string
  notes: string
}

// Generate coordinate grid from bounds
function generateGrid(bounds: ScanRequest, stepM: number): Array<{lat: number, lng: number}> {
  const points: Array<{lat: number, lng: number}> = []
  const latStep = stepM / 111320
  const centerLat = (bounds.south + bounds.north) / 2
  const lngStep = stepM / (111320 * Math.cos(centerLat * Math.PI / 180))

  for (let lat = bounds.south; lat <= bounds.north; lat += latStep) {
    for (let lng = bounds.west; lng <= bounds.east; lng += lngStep) {
      points.push({ lat: Math.round(lat * 1e6) / 1e6, lng: Math.round(lng * 1e6) / 1e6 })
    }
  }
  return points
}

// Check if Street View coverage exists at a coordinate
async function hasStreetView(lat: number, lng: number): Promise<boolean> {
  const url = `https://maps.googleapis.com/maps/api/streetview/metadata?location=${lat},${lng}&key=${STREETVIEW_KEY()}`
  try {
    const res = await fetch(url)
    const data = await res.json()
    return data.status === 'OK'
  } catch {
    return false
  }
}

// Build Street View image URL
function streetViewUrl(lat: number, lng: number, heading: number): string {
  const params = new URLSearchParams({
    size: '640x640',
    location: `${lat},${lng}`,
    heading: String(heading),
    pitch: '10',
    fov: '90',
    key: STREETVIEW_KEY(),
  })
  return `https://maps.googleapis.com/maps/api/streetview?${params}`
}

// Analyze image with GPT-4o Vision
async function analyzeImage(imageUrl: string): Promise<{
  detected: boolean, confidence: number, type: string, position: string, notes: string
}> {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENAI_KEY()}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'gpt-4o',
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageUrl, detail: 'low' } },
          {
            type: 'text',
            text: `Analyze this street view image. Detect any cellular antennas, 5G towers, telecom masts, or antenna arrays mounted on buildings, poles, or standalone structures. Respond in JSON only, no markdown:
{"detected":true/false,"confidence":0.0-1.0,"type":"macro_tower|rooftop_antenna|small_cell|unknown","position":"rooftop|pole|building_facade|ground","notes":"brief description"}`
          }
        ]
      }],
      max_tokens: 150,
      temperature: 0.1,
    }),
  })

  const data = await res.json()
  const content = data.choices?.[0]?.message?.content ?? ''

  try {
    // Extract JSON from response (handle potential markdown wrapping)
    const jsonStr = content.replace(/```json?\n?/g, '').replace(/```/g, '').trim()
    return JSON.parse(jsonStr)
  } catch {
    return { detected: false, confidence: 0, type: 'unknown', position: 'unknown', notes: 'Parse error' }
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: corsHeaders })
  }

  try {
    const bounds: ScanRequest = await req.json()

    // Validate bounds
    if (!bounds.south || !bounds.north || !bounds.west || !bounds.east) {
      return new Response(
        JSON.stringify({ error: 'Missing bounds (south, north, west, east)' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Generate grid
    const grid = generateGrid(bounds, GRID_STEP_METERS)
    console.log(`[scan] Grid: ${grid.length} points from viewport`)

    // Cap total images
    const headings = [0, 90, 180, 270]
    const maxPoints = Math.floor(MAX_IMAGES_PER_SCAN / headings.length)
    const sampledGrid = grid.slice(0, maxPoints)

    // Phase 1: Check Street View coverage (parallel, batched)
    const coverageChecks = await Promise.all(
      sampledGrid.map(async (pt) => ({
        ...pt,
        hasCoverage: await hasStreetView(pt.lat, pt.lng),
      }))
    )
    const validPoints = coverageChecks.filter(p => p.hasCoverage)
    console.log(`[scan] ${validPoints.length}/${sampledGrid.length} points have Street View coverage`)

    // Phase 2: Analyze each valid point (4 headings per point)
    const detections: Detection[] = []

    for (const pt of validPoints) {
      for (const heading of headings) {
        const url = streetViewUrl(pt.lat, pt.lng, heading)
        const result = await analyzeImage(url)

        if (result.detected && result.confidence >= CONFIDENCE_THRESHOLD) {
          detections.push({
            lat: pt.lat,
            lng: pt.lng,
            heading,
            ...result,
          })
          // If detected at this point, skip remaining headings
          break
        }
      }
    }

    console.log(`[scan] ${detections.length} antennas detected`)

    // Deduplicate: merge detections within 20m of each other
    const deduped: Detection[] = []
    for (const d of detections) {
      const nearby = deduped.find(existing => {
        const dlat = (existing.lat - d.lat) * 111320
        const dlng = (existing.lng - d.lng) * 111320 * Math.cos(d.lat * Math.PI / 180)
        return Math.sqrt(dlat * dlat + dlng * dlng) < 20
      })
      if (!nearby) {
        deduped.push(d)
      } else if (d.confidence > nearby.confidence) {
        // Replace with higher-confidence detection
        Object.assign(nearby, d)
      }
    }

    return new Response(
      JSON.stringify({
        scanned_points: validPoints.length,
        total_images: validPoints.length * headings.length,
        detections: deduped,
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )

  } catch (err) {
    console.error('[scan] Error:', err)
    return new Response(
      JSON.stringify({ error: 'Scan failed', message: String(err) }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
