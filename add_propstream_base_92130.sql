-- The base property list for 92130: PropStream, MLS, or a title-company owner.
--
-- WHY
-- The county list (sangis_address_points) is every parcel the county knows,
-- which includes commercial buildings, apartment blocks, common area and
-- timeshares. Sez wants the CRM's base list to be homes.
--
-- WHAT CHANGES
-- In 92130 only, a county-sourced parcel stays in the list if it is in the
-- PropStream import, OR somebody owns it according to the title-company list.
-- Everything from the MLS stays. 92067, 92014 and 92091 are untouched, because
-- PropStream has not been exported for them yet.
--
-- Measured against the live database before this was written:
--   county-only parcels in 92130        9,833
--     of those, in PropStream           5,071
--     not in PropStream                 4,762
--       with a title-company owner      3,501   <- stay visible
--       without one                     1,261   <- hidden by this
--   homes hidden that have an owner         0
--   homes hidden outside 92130              0
--   whole list                         31,582 -> 30,321
--
-- NOTHING IS DELETED. These parcels stay in sangis_address_points and in
-- mls_parcel_universe. This changes one view, so putting them back is the
-- same view without the WHERE.
--
-- WHY THIS VIEW AND NOT THE UNIVERSE
-- mls_parcel_universe is a materialized view, and parcel_flags,
-- mls_parcels_mapped, parcel_map_points and realscout_upload_candidates are
-- built on it. Changing it means dropping and rebuilding all of them.
-- mls_parcels_mapped is a plain view, so CREATE OR REPLACE keeps its OID and
-- everything reading it follows along: the farm search at once, the map and
-- the RealScout candidates as soon as they are refreshed.
--
-- WHAT STILL COUNTS THEM: parcel_flags reads the universe directly, so its
-- rows still cover the 1,261. They are keyed by APN and only ever read by
-- joining to a row from this view, so a hidden home's flags are never
-- reached -- but a count taken straight off parcel_flags would include them.

do $$
declare
  body text;
begin
  body := pg_get_viewdef('public.mls_parcels_mapped'::regclass, true);

  -- The rule is the only thing in this view that mentions _apn10, so its
  -- presence means the view already carries it. pg_get_viewdef rebuilds the
  -- SQL from the parse tree and drops comments, so a comment marker would
  -- not survive to be found on a second run.
  if body like '%\_apn10%' then
    raise notice 'The 92130 rule is already on mls_parcels_mapped. Nothing changed.';
    return;
  end if;

  -- The body is taken from the database and put back unread. Retyping 79
  -- columns to add a WHERE is how a column quietly changes places.
  body := rtrim(btrim(body), ';');

  execute format($f$
    create or replace view public.mls_parcels_mapped as
    select * from ( %s ) z
     where z.postal_code not like '92130%%'
        or z.parcel_source <> 'county'
        or exists (select 1 from farm.import_rows r
                    where (r.data->>'_apn10') = z.resolved_apn)
        or exists (select 1 from farm.property_owners o
                    where o.apn = z.resolved_apn)
  $f$, body);

  raise notice 'mls_parcels_mapped now applies the 92130 base-list rule.';
end $$;
