-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- ===== parcel_flags: the per-parcel yes/no facts, worked out once =====
--
-- Every flag the Parcels tab filters on, stored per parcel instead of derived
-- on each search. Safe to re-run.
--
-- WHY THIS EXISTS. These were all live joins inside mls_parcels_mapped, and
-- the searches were timing out. The plan for a two-filter search that matched
-- 154 homes, measured on 21 December:
--
--   Seq Scan on owner_contacts  98,197 rows   1,214 ms
--     -> Sort 98,197 rows, external merge to DISK, 3,096 kB
--   Seq Scan on mls_listings    32,495 rows   1,187 ms
--   -------------------------------------------------
--   Execution                                 2,877 ms   warm
--
-- Both scans ran in FULL no matter how few homes matched, because a filter on
-- a derived column cannot be pushed down into the aggregate that derives it.
-- Warm that was just under three seconds; cold, with the same work coming off
-- disk, it went past the API's 8 s statement timeout and Sez got "canceling
-- statement due to statement timeout" on screen, with a row count already
-- showing next to it. The same search against this table is 17 ms.
--
-- WHAT IS NOT HERE, and why. Three things stay live in the view:
--   * flagged / starred / tag -- a star has to show the moment it is clicked.
--   * the map community -- Sez re-tests the mapping and expects to see it.
--   * seller_score -- a primary-key lookup on 2,964 rows costs nothing, and a
--     scoring run rewrites it without touching anything else.
-- Nothing is stored here to save a join that was already cheap. It is stored
-- because it scanned a whole table on every keystroke.
--
-- THE COST, stated plainly: each flag now has a moment where it is stale.
-- Every import that feeds one calls public.refresh_parcel_flags(), wired up
-- in lib/parcel-universe.js and called from the MLS upload, the homeowner
-- import, lead matching, the RealScout and Real Geeks syncs, and both
-- Mailchimp loaders. A new source of a flag needs its refresh added too, or
-- the page will quietly show yesterday's answer.

drop materialized view if exists public.parcel_flags;

create materialized view public.parcel_flags as
select
  -- Keyed by group_key, the universe's own key and unique across its 31,911
  -- rows, so the view joins it by unique index. NOT by APN: two group_keys
  -- can share a resolved_apn, and joining on that would multiply rows.
  u.group_key,

  (rs.apn is not null) as has_realscout,
  (rg.apn is not null) as has_realgeeks,
  (fp.apn is not null) as in_homeowner_db,
  (po.apn is not null) as has_owner,

  coalesce(oc.has_phone, false)          as has_phone,
  coalesce(oc.has_email, false)          as has_email,
  coalesce(oc.has_callable_phone, false) as has_callable_phone,
  -- The styles of the email addresses on file, as public.email_domain_styles
  -- names them. An unlisted domain counts as a company domain; the fix for a
  -- missing ISP is a row in that table, not a change here.
  oc.email_kinds,

  -- All three statuses count as being in the audience: having been on the
  -- list is a fact about the household either way.
  (mc.apn is not null)  as has_mailchimp,
  (op.apn is not null)  as has_mailchimp_open,
  (sub.apn is not null) as has_mailchimp_subscribed,

  -- A listing that failed AFTER the current owner bought. NOT
  -- times_listed_without_selling, which counts failures under previous owners
  -- too: on this data that would wrongly include 1,051 parcels.
  (ep.last_failed is not null
     and (ep.bought_on is null or ep.last_failed > ep.bought_on)) as failed_to_sell,

  (vi.apn is not null) as has_value_interest,

  -- A Real Geeks lead this home can still be emailed. Three tests, and what
  -- each one is for:
  --   opted_out_email = false    they have not asked you to stop. The column
  --                              asked for, and it is never null here, so no
  --                              coalesce is needed.
  --   bad_email is not true      the address has not bounced. Usually NULL,
  --                              which means "not marked bad", so this has to
  --                              be `is not true` and not `= false`: 899 of
  --                              the 991 Blank-status leads would fail a
  --                              plain equality test.
  --   email <> ''                there is an address at all. 341 leads have
  --                              none, and a lead with no address is not
  --                              subscribed to anything.
  --
  -- status is deliberately NOT one of them, and there is no "archived" status
  -- in this data -- the values are Blank, Dead, Future, Prospecting, Active,
  -- New, Past Client, Attempted Contact, Appointment Set and Nurture. Those
  -- are SALES stages, not email permission: "Dead" means the deal died, not
  -- that consent was withdrawn, and a dead lead who still accepts email is
  -- exactly who a re-engagement goes to. Excluding Dead would drop 11 homes
  -- that Sez would want in the list. If he ever wants it the other way it is
  -- a separate flag, not a change to this one.
  --
  -- What the tests cost, in parcels: 390 have a Real Geeks lead, 338 have one
  -- who has not opted out, 327 survive bad_email, 191 survive the missing
  -- address.
  (rgs.apn is not null) as has_realgeeks_subscribed,

  -- Owner occupied, or not. THREE states, and the null is the whole point.
  --
  -- The rule is copied from farm.v_mail_recipients.owner_lives_elsewhere, the
  -- one behind the "lives elsewhere" label on the owner panel, so the filter
  -- and the label can never disagree on screen: take the earliest-filed
  -- CURRENT owner who has a mailing address, strip the address down to
  -- letters and digits, and compare it to the property's own address_key.
  --
  --   true   mails somewhere else            non owner occupied   3,476
  --   false  mails to the property itself    owner occupied      11,683
  --   null   no owner on file at all         not known           16,752
  --
  -- The null is NOT coalesced to false anywhere. More than half the farm has
  -- no owner record, and folding those into "owner occupied" would assert
  -- something about 16,752 homes that nothing in the data supports.
  --
  -- Two inherited quirks, both kept deliberately so this matches the label:
  --   * 5 parcels have an owner on file with no mailing address. The view's
  --     `mailing_address_line is not null AND ...` makes those false rather
  --     than null, which is three-valued logic rather than a decision. Kept,
  --     because a filter that disagreed with the label on screen is worse
  --     than 5 parcels sitting in the better-populated bucket.
  --   * The 17 parcels holding the Airoso owner pileup all read as non owner
  --     occupied, because the owner that wins the created_at ordering there
  --     is one of two dozen strangers. They will keep reading that way until
  --     the APN-resolution fix is decided; see the 21 December investigation.
  --
  -- distinct on, not a lateral per parcel: one pass instead of 31,911 index
  -- lookups. Verified against the view's lateral form on all 15,084 parcels
  -- it covers, ties included -- 0 disagreements.
  case
    when fpk.apn is null then null
    else (mail.mailing_address_line is not null
          and regexp_replace(upper(mail.mailing_address_line), '[^A-Z0-9]', '', 'g')
              <> fpk.address_key)
  end as owner_lives_elsewhere

from public.mls_parcel_universe u
left join (
  select distinct apn from public.lead_parcel_matches where source = 'realscout'
) rs on rs.apn = u.resolved_apn
left join (
  select distinct apn from public.lead_parcel_matches where source = 'realgeeks'
) rg on rg.apn = u.resolved_apn
left join (select apn from farm.properties) fp on fp.apn = u.resolved_apn
left join (select distinct apn from farm.property_owners) po on po.apn = u.resolved_apn
-- The property row itself, for its address_key: the thing a mailing address is
-- compared against, and the test for "is there an owner record at all".
left join farm.properties fpk on fpk.apn = u.resolved_apn
left join (
  select distinct on (po2.apn) po2.apn, o.mailing_address_line
  from farm.property_owners po2
  join farm.owners o on o.id = po2.owner_id
  where po2.is_current and o.mailing_address_line is not null
  order by po2.apn, o.created_at, o.id
) mail on mail.apn = u.resolved_apn
left join (
  select
    apn,
    bool_or(kind = 'phone')             as has_phone,
    bool_or(kind = 'email')             as has_email,
    bool_or(kind = 'phone' and not dnc) as has_callable_phone,
    array_agg(distinct style) filter (where style is not null) as email_kinds
  from (
    -- Which provider runs each address. A join against the domain list rather
    -- than a function holding it: as a function this was 2.9 s per search,
    -- because the 150-domain CASE ran once for every contact row. Same answer
    -- -- verified identical on all 34,129 addresses -- in 297 ms.
    --
    -- The patterns are here rather than in the table because they are rules,
    -- not names: a yahoo.ca nobody has seen yet should still read as Yahoo.
    -- Everything unmatched is a company domain, which is the only way to
    -- answer "a work address" without a list of every employer; a consumer
    -- provider that is missing from the table lands there too, so a domain
    -- that is plainly an ISP is a row in email_domain_styles, not a change
    -- here.
    select
      c.apn, c.kind, c.dnc,
      case
        when c.kind <> 'email' then null
        when d.dom is null then null
        when d.dom like '%.edu' or d.dom like '%.edu.%' then 'edu'
        when ds.style is not null then ds.style
        when d.dom like 'yahoo.%' then 'yahoo'
        when d.dom like 'hotmail.%' then 'hotmail'
        when d.dom like 'outlook.%' or d.dom like 'live.%' then 'microsoft'
        when d.dom like 'cox.%' then 'cox'
        when d.dom like '%.rr.com' then 'spectrum'
        else 'company'
      end as style
    from farm.owner_contacts c
    left join lateral (
      select lower(nullif(split_part(c.value, '@', 2), '')) as dom
    ) d on true
    left join public.email_domain_styles ds on ds.domain = d.dom
    where c.apn is not null
  ) classified
  group by apn
) oc on oc.apn = u.resolved_apn
left join (
  select distinct apn from public.parcel_mailchimp_members
) mc on mc.apn = u.resolved_apn
-- One grouped pass over every episode, not two. Written first as two
-- subqueries -- the last purchase, and the failed exits -- it scanned
-- mls_listings twice and hash-joined the results, and that pair was by far
-- the largest node in the plan. Folded into one aggregate with FILTER it
-- returns the identical 2,161 parcels (checked against the two-subquery
-- version row for row) from a single scan. Steady-state searches measure
-- 400-900 ms either way; this is the version that does not scan the sold
-- episodes a second time, against a database that gives up at eight seconds.
left join (
  select distinct m.apn
  from public.parcel_mailchimp_members m
  join public.mailchimp_opener_members o on o.member_leid = m.member_leid
) op on op.apn = u.resolved_apn
left join (
  select distinct apn
  from public.parcel_mailchimp_members
  where status = 'subscribed'
) sub on sub.apn = u.resolved_apn
left join (
  select
    parcel_key,
    max(close_date) filter (where status_normalized = 'sold') as bought_on,
    max(off_market_date) filter (
      where status_normalized in ('expired','canceled','withdrawn')
    ) as last_failed
  from public.mls_listings_keyed
  group by parcel_key
) ep on ep.parcel_key = u.group_key
-- Joined on the home's key rather than the APN, because a listing episode is
-- keyed by the home, not by the parcel record. The county half of the universe
-- keys on its APN and matches nothing here, which is the right answer: a home
-- the MLS has never seen has never failed to sell on it either.
--
-- mls_listings_keyed, not mls_listings: grouping the raw table by its stored
-- group_key split a home whose exports disagreed about its APN into two, and
-- the two halves answered this question differently -- 63 of the 109 affected
-- homes were both "a listing that didn't sell" and not. See the note at the
-- top of add_mls_parcels_view.sql.
left join (
  select distinct m.apn
  from public.lead_parcel_matches m
  join public.realscout_activity a on a.contact_id = m.lead_id
  where m.source = 'realscout' and a.action = 'home_report_view'
  union
  select distinct m.apn
  from public.lead_parcel_matches m
  join public.realgeeks_leads g on g.id = m.lead_id
  where m.source = 'realgeeks' and g.last_valuation_at is not null
) vi on vi.apn = u.resolved_apn
left join (
  select distinct m.apn
  from public.lead_parcel_matches m
  join public.realgeeks_leads g on g.id = m.lead_id
  where m.source = 'realgeeks'
    and g.opted_out_email = false
    and g.bad_email is not true
    and coalesce(g.email, '') <> ''
) rgs on rgs.apn = u.resolved_apn;

-- Unique on the join key: it makes the view's join an index lookup, and it is
-- what REFRESH MATERIALIZED VIEW CONCURRENTLY would need if this is ever run
-- by hand while people are searching.
create unique index parcel_flags_group_key on public.parcel_flags (group_key);
-- email_kinds is filtered with &&, which is what GIN is for. It takes the
-- "company domain" search from a full scan to a 0.4 ms bitmap scan.
create index parcel_flags_email_kinds on public.parcel_flags using gin (email_kinds);
-- Three-way split with a large null bucket, so a plain btree serves all three
-- of the filter's choices, `is null` included.
create index parcel_flags_occupancy on public.parcel_flags (owner_lives_elsewhere);

-- Autovacuum does not touch materialized views, so without this the planner
-- has no statistics at all -- not stale ones, none. Same reason as the
-- universe; see add_mls_parcels_mapped_view.sql.
analyze public.parcel_flags;

-- "Automatically expose new tables" is off, so a new object arrives with no
-- grants and the API answers 42501, which reads on screen as "no data".
grant select on public.parcel_flags to service_role;

-- Check: these must equal what mls_parcels_mapped reports, and the three
-- invariants must all be 0.
select
  count(*)                                   as parcels,
  count(*) filter (where has_phone)           as with_a_phone,
  count(*) filter (where has_email)           as with_an_email,
  count(*) filter (where has_realscout)       as with_a_realscout_contact,
  count(*) filter (where has_realgeeks)       as with_a_realgeeks_lead,
  count(*) filter (where has_mailchimp)       as in_mailchimp,
  count(*) filter (where has_mailchimp_subscribed) as still_subscribed,
  count(*) filter (where has_mailchimp_open)  as opened_an_email,
  count(*) filter (where failed_to_sell)      as failed_to_sell,
  count(*) filter (where has_value_interest)  as asked_what_it_is_worth,
  count(*) filter (where has_realgeeks_subscribed) as realgeeks_email_ok,
  -- email_kinds is filled exactly when has_email is true.
  count(*) filter (where has_email <> (email_kinds is not null)) as email_style_disagrees,
  -- An opener, and a subscriber, are always members of the audience.
  count(*) filter (where has_mailchimp_open and not has_mailchimp) as opener_but_not_member,
  count(*) filter (where has_mailchimp_subscribed and not has_mailchimp) as subscribed_but_not_member,
  -- An emailable Real Geeks lead is always a Real Geeks lead.
  count(*) filter (where has_realgeeks_subscribed and not has_realgeeks) as rg_email_ok_but_no_lead,
  count(*) filter (where owner_lives_elsewhere is true)  as non_owner_occupied,
  count(*) filter (where owner_lives_elsewhere is false) as owner_occupied,
  count(*) filter (where owner_lives_elsewhere is null)  as occupancy_not_known,
  -- Every parcel is in exactly one of the three: this must equal the total.
  count(*) filter (where owner_lives_elsewhere is true)
    + count(*) filter (where owner_lives_elsewhere is false)
    + count(*) filter (where owner_lives_elsewhere is null) as three_buckets_sum
from public.parcel_flags;
