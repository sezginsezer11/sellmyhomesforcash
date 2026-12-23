-- ===== finding a home by the owner's or the contact's name =====
--
-- The companion to add_parcel_phones.sql, and built the same way: one lookup
-- keyed by APN, gathering every name that is attached to a home.
--
--   farm.owners via farm.property_owners      the name on title, the company
--                                             name, and the parsed first and
--                                             last where PropStream resolved
--                                             a person behind the deed
--   farm.contacts via farm.contact_properties 23,109 skip-traced people on
--                                             13,400 homes -- the second and
--                                             third person at an address, who
--                                             are on no deed
--   realscout_contacts                        by lead match AND by home value
--                                             alert address, including the
--                                             additional contact (the second
--                                             person on a RealScout record,
--                                             which is where Murat Balci was
--                                             hiding on 22 December)
--   realgeeks_leads                           by lead match, both the lead and
--                                             its second person
--
-- 37,392 names on 17,874 homes.
--
-- name_key is the matching form: lower case, anything that is not a letter or
-- a digit becomes a space, runs of spaces collapse. lib/farm/person-search.js
-- normalises a typed name exactly the same way, and the two must stay in step
-- -- if you change one, change the other, or the index stops answering.
--
-- The search matches the START of a word, not any position inside one, so
-- "lee" finds Brianna Lee and Lee Wang and leaves Gallee alone. The
-- leading-wildcard half of that ('% lee%') is why pg_trgm is installed: a
-- btree cannot answer it, and without the trigram index every name search
-- would scan all 37,392 rows.
drop materialized view if exists public.parcel_people cascade;

create materialized view public.parcel_people as
with raw as (
  select po.apn, o.owner_name as name, 'owner'::text as kind
    from farm.property_owners po
    join farm.owners o on o.id = po.owner_id
   where coalesce(o.owner_name, '') <> ''
  union all
  select po.apn, o.company_name, 'owner'
    from farm.property_owners po
    join farm.owners o on o.id = po.owner_id
   where coalesce(o.company_name, '') <> ''
  union all
  select po.apn, trim(coalesce(o.first_name, '') || ' ' || coalesce(o.last_name, '')), 'owner'
    from farm.property_owners po
    join farm.owners o on o.id = po.owner_id
   where coalesce(o.first_name, '') <> '' or coalesce(o.last_name, '') <> ''
  union all
  select cp.apn, trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), 'contact'
    from farm.contact_properties cp
    join farm.contacts c on c.id = cp.contact_id
   where coalesce(c.first_name, '') <> '' or coalesce(c.last_name, '') <> ''
  union all
  select m.apn, trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), 'realscout'
    from public.lead_parcel_matches m
    join public.realscout_contacts c on c.id = m.lead_id
   where m.source = 'realscout'
     and (coalesce(c.first_name, '') <> '' or coalesce(c.last_name, '') <> '')
  union all
  select m.apn, trim(coalesce(c.additional_first_name, '') || ' ' || coalesce(c.additional_last_name, '')), 'realscout'
    from public.lead_parcel_matches m
    join public.realscout_contacts c on c.id = m.lead_id
   where m.source = 'realscout'
     and (coalesce(c.additional_first_name, '') <> '' or coalesce(c.additional_last_name, '') <> '')
  union all
  select a.resolved_apn, trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), 'realscout'
    from public.realscout_home_value_alerts a
    join public.realscout_contacts c on c.id = a.contact_id
   where coalesce(a.resolved_apn, '') <> ''
     and (coalesce(c.first_name, '') <> '' or coalesce(c.last_name, '') <> '')
  union all
  select a.resolved_apn, trim(coalesce(c.additional_first_name, '') || ' ' || coalesce(c.additional_last_name, '')), 'realscout'
    from public.realscout_home_value_alerts a
    join public.realscout_contacts c on c.id = a.contact_id
   where coalesce(a.resolved_apn, '') <> ''
     and (coalesce(c.additional_first_name, '') <> '' or coalesce(c.additional_last_name, '') <> '')
  union all
  select m.apn, trim(coalesce(l.first_name, '') || ' ' || coalesce(l.last_name, '')), 'realgeeks'
    from public.lead_parcel_matches m
    join public.realgeeks_leads l on l.id = m.lead_id
   where m.source = 'realgeeks'
     and (coalesce(l.first_name, '') <> '' or coalesce(l.last_name, '') <> '')
  union all
  select m.apn, l.second_name, 'realgeeks'
    from public.lead_parcel_matches m
    join public.realgeeks_leads l on l.id = m.lead_id
   where m.source = 'realgeeks'
     and coalesce(l.second_name, '') <> ''
),
norm as (
  select apn,
         trim(regexp_replace(name, '\s+', ' ', 'g')) as name,
         trim(regexp_replace(lower(regexp_replace(name, '[^a-zA-Z0-9]+', ' ', 'g')), '\s+', ' ', 'g')) as name_key,
         kind
    from raw
   where coalesce(apn, '') <> ''
)
select apn,
       name_key,
       min(name) as name,
       array_agg(distinct kind order by kind) as kinds
  from norm
 where name_key <> ''
   and length(name_key) >= 2
 group by apn, name_key;

create unique index parcel_people_apn_name on public.parcel_people (apn, name_key);
-- pg_trgm lives in the `extensions` schema on Supabase and is not on the
-- search_path here, so the operator class has to be qualified.
create index parcel_people_name_trgm on public.parcel_people using gin (name_key extensions.gin_trgm_ops);
create index parcel_people_name_prefix on public.parcel_people (name_key text_pattern_ops);
create index parcel_people_apn on public.parcel_people (apn);

analyze public.parcel_people;

-- Without this the Parcels search does not slow down, it fails: see the eight
-- minutes owner_person_parcels was down on 22 December for want of exactly
-- this line.
grant select on public.parcel_people to service_role;

create or replace function public.refresh_parcel_people()
returns void
language sql
security definer
set search_path to 'public'
as $$
  refresh materialized view concurrently public.parcel_people;
$$;

revoke all on function public.refresh_parcel_people() from public;
grant execute on function public.refresh_parcel_people() to service_role;

-- Needs pg_trgm, which add_pg_trgm.sql installs:
--   create extension if not exists pg_trgm with schema extensions;

-- ===== keeping both lookups current =====
--
-- They go stale on exactly the events the flags go stale on, so they are
-- refreshed inside refresh_parcel_flags() -- every admin upload route and
-- every tool in tools/ already calls it, so there is no new call site to
-- forget. Each is wrapped so a failure cannot cost the flags their refresh.
--
-- Measured on 22 December: parcel_flags 7.81s, parcel_phones 3.14s,
-- parcel_people 4.34s. An import's refresh step goes from about 8s to 15s.
create or replace function public.refresh_parcel_flags()
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_catalog'
set statement_timeout to '300s'
as $function$
declare
  started timestamptz := clock_timestamp();
  extra text := '';
begin
  refresh materialized view public.parcel_flags;
  analyze public.parcel_flags;

  begin
    refresh materialized view public.parcel_phones;
    analyze public.parcel_phones;
  exception when others then
    extra := extra || '; parcel_phones NOT refreshed: ' || sqlerrm;
  end;

  begin
    refresh materialized view public.parcel_people;
    analyze public.parcel_people;
  exception when others then
    extra := extra || '; parcel_people NOT refreshed: ' || sqlerrm;
  end;

  return 'parcel_flags, parcel_phones and parcel_people refreshed in '
    || round(extract(epoch from clock_timestamp() - started)::numeric, 2) || 's'
    || extra;
end;
$function$;
