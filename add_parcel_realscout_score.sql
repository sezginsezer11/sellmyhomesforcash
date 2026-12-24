-- The RealScout score, per home.
--
-- This is NOT the seller score. parcel_seller_scores holds this site's own
-- 0-100 score worked out from Mailchimp contacts, 2,956 homes. The RealScout
-- score is RealScout's own, 0 to 80, on 2,250 of the 2,613 contacts. The two
-- are different numbers from different places and the map shows both, under
-- their own names, so they cannot be read as one.
--
-- A home gets the HIGHEST score among the RealScout contacts matched to it:
-- the question the map answers is "how interested is the best prospect here",
-- and an average would bury one hot contact under three cold ones.
--
-- The match is lead_parcel_matches where source = 'realscout' -- the same join
-- realscout_covered_parcels uses for has_realscout, so a home cannot have a
-- score here and fail to count as a RealScout home there.
--
-- Zero is a real score and is kept as zero. A home with no scored contact is
-- absent from this view and shows no score at all, which is a different fact.
create or replace view public.parcel_realscout_score as
select nullif(regexp_replace(lpm.apn, '[^0-9]', '', 'g'), '') as apn,
       max(rc.scout_score) as realscout_score
  from public.lead_parcel_matches lpm
  join public.realscout_contacts rc on rc.id::text = lpm.lead_id::text
 where lpm.source = 'realscout'
   and rc.scout_score is not null
 group by 1
having nullif(regexp_replace(lpm.apn, '[^0-9]', '', 'g'), '') is not null;

-- Readable by the admin API and by nothing else, the same grant
-- realscout_covered_parcels carries. anon and authenticated get NOTHING: the
-- admin pages go through the service role, and this view is keyed by APN with
-- a score against it, which is not something the public anon key should ever
-- be able to page through.
grant select on public.parcel_realscout_score to service_role;
