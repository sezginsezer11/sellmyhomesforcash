-- Applied as migration sold_still_mailchimp_view on 2026-12-23.
--
-- Homes whose Mailchimp contact was there BEFORE the home sold and who is
-- still subscribed: the people who sold and kept getting Sez's emails.
--
-- past_owner is set where an MLS sale (sold_on) comes after the date the
-- contact was evidenced at that address (evidence_on), so the person was at
-- the address first and the home changed hands after.
--
-- past_owner_opened is whether THAT person opened one, not whether anyone at
-- the home did. The difference is not academic: 232 of these homes have some
-- contact who opened, but on only 214 is it the past owner. Counting the
-- other 18 would be counting the new owner's opens as the seller's.
create or replace view public.parcel_sold_still_mailchimp as
select
  m.apn,
  bool_or(o.member_leid is not null) as past_owner_opened
from public.parcel_mailchimp_members m
left join public.mailchimp_opener_members o
  on o.member_leid = m.member_leid
where m.past_owner
  and m.status = 'subscribed'
group by m.apn;

revoke all on public.parcel_sold_still_mailchimp from anon, authenticated;
grant select on public.parcel_sold_still_mailchimp to service_role;
