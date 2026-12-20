// Copy this file to js/env.js and fill in your credentials (js/env.js is git-ignored).
// In production, GitHub Actions generates js/env.js from repository settings:
//   Settings → Secrets and variables → Actions
//     Variables: SUPABASE_URL, SUPABASE_ANON_KEY (publishable key)
//     Secrets:   OPENCELLID_API_KEY
// Everything here ends up in the browser: never put a service_role / secret key in it.
window.G_TOWERS_ENV = {
  SUPABASE_URL: 'https://your-project.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_your-key-here',
  OPENCELLID_API_KEY: '',
};
