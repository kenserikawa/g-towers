import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || SUPABASE_URL.includes('your-project')) {
  throw new Error('Missing Supabase credentials: copy js/env.example.js to js/env.js and fill it in.');
}

// Supabase client (anon key is safe when RLS is properly scoped)
export const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// --- Auth ---
export async function getSession() {
  const { data } = await sb.auth.getSession();
  if (data.session?.user?.id) {
    currentUserId = data.session.user.id;
  }
  return data.session;
}

export async function signUp(email, password) {
  // The confirmation link comes back to this page, also under a subpath (GitHub Pages)
  const { data, error } = await sb.auth.signUp({
    email,
    password,
    options: { emailRedirectTo: new URL('./', window.location.href).href },
  });
  if (error) throw error;
  return data;
}

export async function signIn(email, password) {
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return data;
}

export async function signOut() {
  const { error } = await sb.auth.signOut();
  if (error) throw error;
}

export async function resetPasswordForEmail(email) {
  const { error } = await sb.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + window.location.pathname,
  });
  if (error) throw error;
}

export async function updateUserPassword(newPassword) {
  const { error } = await sb.auth.updateUser({ password: newPassword });
  if (error) throw error;
}

let currentUserId = null;

export function onAuthStateChange(callback) {
  return sb.auth.onAuthStateChange(function (event, session) {
    currentUserId = session?.user?.id || null;
    callback(event, session);
  });
}

export function getCurrentUserId() {
  return currentUserId;
}

// --- Photo URL via SDK (not string concatenation) ---
export function photoPublicUrl(storagePath) {
  const { data } = sb.storage.from('pin-photos').getPublicUrl(storagePath);
  return data.publicUrl;
}

// --- Row → Pin object ---
export function rowToPin(row) {
  const photos = (row.pin_photos || []).map(function (p) {
    return { id: p.id, path: p.storage_path, url: photoPublicUrl(p.storage_path) };
  });
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    notes: row.notes || '',
    lat: row.lat,
    lng: row.lng,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at || row.created_at,
    frequency_ghz: row.frequency_ghz ?? null,
    power_dbm: row.power_dbm ?? null,
    radius_m: row.radius_m || null,
    cell_type: row.cell_type || null,
    cell_id: row.cell_id || null,
    measured_rssi_dbm: row.measured_rssi_dbm ?? null,
    measurement_device: row.measurement_device || null,
    data_quality_score: row.data_quality_score || 0,
    detection_source: row.detection_source || 'manual',
    detection_confidence: row.detection_confidence ?? null,
    detection_model: row.detection_model || null,
    confirmed_by_user: row.confirmed_by_user !== false,
    dispute_flag: row.dispute_flag || false,
    dispute_reason: row.dispute_reason || null,
    verified: row.verified || false,
    share_enabled: row.share_enabled !== false,
    photos: photos,
  };
}

// --- CRUD ---
export async function fetchAllPins() {
  const { data, error } = await sb.from('pins').select('*, pin_photos(id, storage_path)');
  if (error) throw error;
  return (data || []).map(rowToPin);
}

export async function fetchPinsSince(since) {
  const { data, error } = await sb.from('pins')
    .select('*, pin_photos(id, storage_path)')
    .gte('updated_at', since);
  if (error) throw error;
  return (data || []).map(rowToPin);
}

export async function fetchPinsInBounds(minLat, maxLat, minLng, maxLng) {
  const { data, error } = await sb.from('pins')
    .select('*, pin_photos(id, storage_path)')
    .gte('lat', minLat)
    .lte('lat', maxLat)
    .gte('lng', minLng)
    .lte('lng', maxLng);
  if (error) throw error;
  return (data || []).map(rowToPin);
}

export async function fetchAllPinIds() {
  const { data, error } = await sb.from('pins').select('id');
  if (error) throw error;
  return (data || []).map(function (r) { return r.id; });
}

export async function createPin(pinData) {
  const { data, error } = await sb.from('pins').insert(pinData).select().single();
  if (error) throw error;
  return data.id;
}

export async function updatePin(id, pinData) {
  const { error } = await sb.from('pins').update(pinData).eq('id', id);
  if (error) throw error;
}

export async function deletePin(id) {
  const { error } = await sb.from('pins').delete().eq('id', id);
  if (error) throw error;
}

export async function refreshPin(id) {
  const { data, error } = await sb.from('pins')
    .select('*, pin_photos(id, storage_path)')
    .eq('id', id)
    .single();
  if (error) throw error;
  return rowToPin(data);
}

// --- Photo upload with orphan cleanup ---
// Returns { path, dbId } on success
export async function uploadPhoto(pinId, blob, index) {
  // All photos are compressed to JPEG by canvas.toBlob, regardless of input format
  const fileName = pinId + '/' + Date.now() + '_' + index + '.jpg';
  console.log('[upload] starting:', fileName, 'blob type:', blob.type, 'size:', blob.size);

  // Step 1: Upload file to storage bucket
  const { data: uploadData, error: uploadErr } = await sb.storage.from('pin-photos').upload(fileName, blob, {
    contentType: blob.type || 'image/jpeg',
  });
  if (uploadErr) {
    console.error('[upload] Storage upload failed:', uploadErr);
    throw new Error('Photo upload failed: ' + uploadErr.message);
  }
  console.log('[upload] Storage OK:', uploadData);

  // Step 2: Create pin_photos DB row — if this fails, clean up the orphaned storage object
  const { data, error: dbErr } = await sb.from('pin_photos')
    .insert({ pin_id: pinId, storage_path: fileName })
    .select()
    .single();
  if (dbErr) {
    console.error('[upload] pin_photos insert failed:', dbErr);
    await sb.storage.from('pin-photos').remove([fileName]).catch(function () {});
    throw new Error('Photo record failed: ' + dbErr.message);
  }
  console.log('[upload] pin_photos row OK:', data);

  return { path: fileName, dbId: data.id };
}

// --- Photo deletion (partial failures collected, not thrown) ---
export async function deletePhotos(photos) {
  const errors = [];
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    const { error: storageErr } = await sb.storage.from('pin-photos').remove([p.path]);
    if (storageErr) errors.push(storageErr);

    const { error: dbErr } = await sb.from('pin_photos').delete().eq('id', p.id);
    if (dbErr) errors.push(dbErr);
  }
  return errors;
}

// --- Bulk delete photos by paths (for pin deletion) ---
export async function deletePhotoFiles(paths) {
  if (!paths.length) return;
  await sb.storage.from('pin-photos').remove(paths);
}

// --- Comments ---
export async function fetchComments(pinId) {
  const { data, error } = await sb
    .from('pin_comments')
    .select('id, body, created_at, owner_id')
    .eq('pin_id', pinId)
    .order('created_at', { ascending: true });
  if (error) throw error;

  // Fetch display names for comment authors
  const comments = data || [];
  if (comments.length) {
    const ownerIds = [...new Set(comments.map(function (c) { return c.owner_id; }))];
    const { data: profiles } = await sb
      .from('profiles')
      .select('id, display_name, role')
      .in('id', ownerIds);
    const profileMap = {};
    (profiles || []).forEach(function (p) { profileMap[p.id] = p; });
    comments.forEach(function (c) {
      c.profiles = profileMap[c.owner_id] || { display_name: 'Anonymous', role: 'contributor' };
    });
  }
  return comments;
}

export async function postComment(pinId, body) {
  const uid = getCurrentUserId();
  if (!uid) throw new Error('Not authenticated');
  const { data, error } = await sb
    .from('pin_comments')
    .insert({ pin_id: pinId, owner_id: uid, body: body.trim() })
    .select('id, body, created_at, owner_id')
    .single();
  if (error) throw error;
  // Attach profile
  const { data: profile } = await sb.from('profiles').select('display_name, role').eq('id', uid).single();
  data.profiles = profile || { display_name: 'Anonymous', role: 'contributor' };
  return data;
}

export async function deleteComment(commentId) {
  const { error } = await sb.from('pin_comments').delete().eq('id', commentId);
  if (error) throw error;
}

// --- Dispute ---
export async function flagDispute(pinId, reason) {
  const uid = getCurrentUserId();
  if (!uid) throw new Error('Not authenticated');
  const { error } = await sb.from('pins').update({
    dispute_flag: true,
    dispute_reason: reason.trim(),
    disputed_by: uid,
    disputed_at: new Date().toISOString(),
  }).eq('id', pinId);
  if (error) throw error;
}

export async function resolveDispute(pinId) {
  const { error } = await sb.from('pins').update({
    dispute_flag: false,
    dispute_reason: null,
    disputed_by: null,
    disputed_at: null,
  }).eq('id', pinId);
  if (error) throw error;
}

// --- Verified ---
export async function verifyPin(pinId) {
  const uid = getCurrentUserId();
  if (!uid) throw new Error('Not authenticated');
  const { error } = await sb.from('pins').update({
    verified: true,
    verified_by: uid,
    verified_at: new Date().toISOString(),
  }).eq('id', pinId);
  if (error) throw error;
}

// --- User profile ---
export async function getMyProfile() {
  const uid = getCurrentUserId();
  if (!uid) return null;
  const { data } = await sb.from('profiles').select('display_name, role').eq('id', uid).single();
  return data;
}

let cachedProfile = null;
export async function getCachedProfile() {
  if (!cachedProfile) cachedProfile = await getMyProfile();
  return cachedProfile;
}

export async function updateDisplayName(newName) {
  var uid = getCurrentUserId();
  if (!uid) throw new Error('Not authenticated');
  var { error } = await sb.from('profiles').update({ display_name: newName }).eq('id', uid);
  if (error) throw error;
  cachedProfile = null;
}

export async function getViewCount(pinId) {
  var { data, error } = await sb.rpc('get_pin_view_count', { p_pin_id: pinId });
  if (error) return 0;
  return data || 0;
}

export function clearCachedProfile() { cachedProfile = null; }
