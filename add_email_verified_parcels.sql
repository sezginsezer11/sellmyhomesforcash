-- The email verdicts, on the Parcels tab.
--
-- Run after add_email_verifications.sql and a verification run.
--
-- Three facts per home, not one state: a home with two owners can hold one
-- good address and one dead one, and 270 homes do. Folding that into a single
-- "email status" would have to pick one of them to tell you about.
--
-- Read live, like the do-not-add blocks and for the same reason: a verdict
-- that lands today should bite today, not after the next flag rebuild.
create or replace view public.email_verified_parcels
with (security_invoker = true) as
select
  oc.apn,
  bool_or(ev.result = 'valid')                                as has_verified_email,
  bool_or(ev.result = 'invalid')                              as has_invalid_email,
  bool_or(ev.result in ('catchall', 'unknown', 'disposable')) as has_doubtful_email
from farm.owner_contacts oc
join public.email_verifications ev
  on ev.email = lower(btrim(oc.value))
where oc.kind = 'email' and oc.apn is not null
group by oc.apn;

grant select on public.email_verified_parcels to service_role;
grant select on public.email_verifications to service_role;

-- Appended to mls_parcels_mapped from its LIVE definition rather than retyped.
-- create or replace keeps the view's grants -- the 22 December outage came
-- from a rebuild that dropped them -- and reading the current text means the
-- 69 columns already there cannot drift. A missing anchor raises and changes
-- nothing, rather than leaving a half-built view behind.
do $$
declare d text; nd text;
begin
  d := pg_get_viewdef('public.mls_parcels_mapped'::regclass, true);
  d := regexp_replace(d, ';\s*$', '');
  nd := replace(d,
'COALESCE(bb.mc_bounced, false) AS mc_bounced
   FROM mls_parcel_universe u',
'COALESCE(bb.mc_bounced, false) AS mc_bounced,
    COALESCE(ev.has_verified_email, false) AS has_verified_email,
    COALESCE(ev.has_invalid_email, false) AS has_invalid_email,
    COALESCE(ev.has_doubtful_email, false) AS has_doubtful_email
   FROM mls_parcel_universe u');
  if nd = d then raise exception 'column anchor not found in mls_parcels_mapped'; end if;
  d := nd;
  nd := replace(d,
'LEFT JOIN mailchimp_bounced_parcels bb ON bb.apn = u.resolved_apn',
'LEFT JOIN mailchimp_bounced_parcels bb ON bb.apn = u.resolved_apn
     LEFT JOIN email_verified_parcels ev ON ev.apn = u.resolved_apn');
  if nd = d then raise exception 'join anchor not found in mls_parcels_mapped'; end if;
  execute 'create or replace view public.mls_parcels_mapped with (security_invoker = true) as ' || nd;
end $$;

grant select on public.mls_parcels_mapped to service_role;

notify pgrst, 'reload schema';
