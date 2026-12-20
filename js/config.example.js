// Copy this file to config.js and fill in your Supabase credentials
export const SUPABASE_URL = 'https://your-project.supabase.co';
export const SUPABASE_ANON_KEY = 'your-anon-key-here';

export const MAX_PHOTO_WIDTH = 800;
export const PHOTO_QUALITY = 0.7;

export const PIN_STATUSES = [
  { value: 'Active',            cssClass: 'status-active',            label: 'Active' },
  { value: 'Damaged',           cssClass: 'status-damaged',           label: 'Damaged' },
  { value: 'Under Maintenance', cssClass: 'status-under-maintenance', label: 'Under Maintenance' },
  { value: 'Unknown',           cssClass: 'status-unknown',           label: 'Unknown' },
];

export const DEFAULT_STATUS = 'Unknown';
export const DEFAULT_CENTER = [40.4168, -3.7038];
export const DEFAULT_ZOOM = 13;
export const GEOLOCATED_ZOOM = 15;
