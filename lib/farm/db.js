import { createClient } from '@supabase/supabase-js';

// Server-side client scoped to the `farm` schema, using the service role key.
// NEVER import this into a client component — the service role key must not
// reach the browser. All farm admin routes connect through this one file, so
// moving off Supabase later means changing only this file.
//
// `farm` must be listed under Exposed schemas in the project's Data API
// settings, or every call here returns "The schema must be one of the
// following".
export function farmDb() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    {
      db: { schema: 'farm' },
      auth: { persistSession: false, autoRefreshToken: false },
    }
  );
}
