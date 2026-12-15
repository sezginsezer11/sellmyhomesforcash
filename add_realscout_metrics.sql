-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
--
-- RealScout's own screens sort contacts by Email Receives, Email Opens,
-- Email Clicks, Homes Viewed, Homes Interested, Home Value Alert Views and
-- Market Activity Alert Views. None of it was being kept: when this table was
-- written the counts were left out on the grounds that they are relative to a
-- look-back window and would be stale the moment they were written.
--
-- True, and beside the point. Stale counts that can be re-synced beat no
-- counts at all, because the one thing RealScout cannot do is filter by home
-- address -- so the list that is both active AND mailable can only be built
-- here, and it cannot be built out of fields we refused to store.
--
-- Kept as jsonb rather than a column each, because the field names belong to
-- RealScout and we do not control them. The sync writes every number it is
-- sent and the admin builds its filters from whatever keys turn up, so a
-- count RealScout renames or adds still arrives without a migration.

alter table public.realscout_contacts
  add column if not exists metrics           jsonb not null default '{}'::jsonb,
  -- When the counts were last read, and over which window if RealScout says
  -- so. A count with no window on it is RealScout's default, whatever that is
  -- -- recorded as unknown rather than guessed at.
  add column if not exists metrics_synced_at timestamptz,
  add column if not exists metrics_window    text;

-- The admin filters on "this count is at least N", which in jsonb means
-- reading the key out of every row. Worth an index only once there is
-- something in there to read.
create index if not exists realscout_contacts_metrics_idx
  on public.realscout_contacts using gin (metrics);

-- NOTE: v_realscout_contacts selects c.*, which does NOT follow the table --
-- Postgres expands the * when the view is created and stores the column list
-- it found then. The view has to be written again before it can see these
-- columns: fix_realscout_view.sql does that.

-- Check: all three columns present, and nothing populated yet.
select
  count(*)                                             as contacts,
  count(*) filter (where metrics <> '{}'::jsonb)       as with_metrics,
  count(*) filter (where metrics_synced_at is not null) as metrics_read
from public.realscout_contacts;
