-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Then re-run add_mls_parcels_mapped_view.sql, which is where the
-- email_kinds column on the parcel list comes from. Safe to re-run.
--
-- ===== what sort of email address the owner uses =====
--
-- The parcel list can filter by the style of an owner's email: Gmail, Yahoo,
-- AOL, a work domain, a .edu. Not for its own sake -- an address someone has
-- kept since Hotmail was Hotmail, or one that goes to an employer, says
-- something about who you are writing to that "has an email address" does not.
--
-- This table is the part that changes: which domain belongs to which provider.
-- 165 rows covering the providers that actually appear in the owner file. The
-- open-ended rules live in the view, because they are patterns rather than
-- names: anything ending .edu, any *.rr.com, and the yahoo.*, hotmail.*,
-- outlook.*, live.* and cox.* families.
--
-- The rule that matters most is the one for everything else: a domain that is
-- NOT in this table and does NOT end .edu counts as a company domain. That is
-- what makes "company domain" answerable at all -- there is no list of every
-- employer -- but it means a small provider nobody has listed yet is called a
-- company. Four dozen such domains were found and added while this was built
-- (Mediacom, RCN, WOW, EV1, Gateway's ISP, Naver, Hanmail); the remaining
-- stragglers are mostly alumni and professional-society forwarders, which are
-- left under company because an @ieee.org is not a consumer mailbox either.
--
-- So: if the company list starts filling up with something that is plainly an
-- ISP, the fix is a row here, not a change to the view.
--
--   insert into public.email_domain_styles (domain, style)
--   values ('newisp.net', 'other_personal')
--   on conflict (domain) do update set style = excluded.style;
--
-- Classification is a hash join against this table, not a function. It was a
-- function first -- a CASE with the whole domain list inside it -- and that
-- cost 2.9 seconds per search, because Postgres ran those 150 comparisons for
-- every one of the 98,197 contact rows. The same answer, verified identical on
-- all 34,129 email addresses, takes 297 ms as a join. Keep the list here.

create table if not exists public.email_domain_styles (
  domain text primary key check (domain = lower(domain)),
  style  text not null check (style in (
    'gmail','yahoo','hotmail','microsoft','aol','apple','comcast','att',
    'spectrum','cox','verizon','other_personal'
  ))
);

-- Server only, like everything else here.
alter table public.email_domain_styles enable row level security;
grant select on public.email_domain_styles to service_role;

comment on table public.email_domain_styles is
  'Which consumer mail provider a domain belongs to, for the email-style filter on the parcel list. A domain NOT listed here and not ending .edu counts as a company domain, so adding a provider here is how you stop its customers being called companies. Patterns (yahoo.*, hotmail.*, outlook.*, live.*, cox.*, *.rr.com, *.edu) are handled in the view, not here.';

insert into public.email_domain_styles (domain, style) values
  -- Google
  ('gmail.com','gmail'),('googlemail.com','gmail'),
  -- Yahoo's other names (yahoo.* itself is a pattern in the view)
  ('ymail.com','yahoo'),('rocketmail.com','yahoo'),
  -- Microsoft, minus hotmail.* / outlook.* / live.*, which are patterns
  ('msn.com','microsoft'),('passport.com','microsoft'),('windowslive.com','microsoft'),
  -- AOL, and everything AOL ran
  ('aol.com','aol'),('aol.co.uk','aol'),('aim.com','aol'),('cs.com','aol'),
  ('netscape.net','aol'),('netscape.com','aol'),('wmconnect.com','aol'),
  ('compuserve.com','aol'),('love.com','aol'),('games.com','aol'),
  -- Apple
  ('icloud.com','apple'),('me.com','apple'),('mac.com','apple'),
  -- Comcast (attbi.com was AT&T Broadband, which became Comcast; attb1.com is
  -- a typo of it that 9 parcels actually carry)
  ('comcast.net','comcast'),('comcast.com','comcast'),('attbi.com','comcast'),
  ('attb1.com','comcast'),
  -- AT&T and the Bell names it absorbed
  ('att.net','att'),('att.com','att'),('sbcglobal.net','att'),('worldnet.att.net','att'),
  ('pacbell.net','att'),('bellsouth.net','att'),('ameritech.net','att'),('prodigy.net','att'),
  ('prodigy.com','att'),('swbell.net','att'),('snet.net','att'),('flash.net','att'),
  ('nvbell.net','att'),('attglobal.net','att'),('sprintpcs.com','att'),
  -- Road Runner / Spectrum (*.rr.com is a pattern in the view; san.rr.com alone
  -- is 826 parcels, the largest ISP domain in the file)
  ('rr.com','spectrum'),('roadrunner.com','spectrum'),('charter.net','spectrum'),
  ('twc.com','spectrum'),('brighthouse.com','spectrum'),('insightbb.com','spectrum'),
  ('spectrum.net','spectrum'),
  -- Verizon and the regional Bells / telcos that ended up there
  ('verizon.net','verizon'),('verizon.com','verizon'),('bellatlantic.net','verizon'),
  ('gte.net','verizon'),('frontiernet.net','verizon'),('frontier.com','verizon'),
  ('uswest.net','verizon'),('qwest.net','verizon'),('centurytel.net','verizon'),
  ('centurylink.net','verizon'),('alltel.net','verizon'),('windstream.net','verizon'),
  -- Everything else people use as a personal mailbox: the dial-up era, 1990s
  -- free webmail, regional cable and DSL, privacy mail, and the big providers
  -- outside the US.
  ('earthlink.net','other_personal'),('earthlink.com','other_personal'),
  ('mindspring.com','other_personal'),('juno.com','other_personal'),
  ('netzero.net','other_personal'),('netzero.com','other_personal'),
  ('excite.com','other_personal'),('concentric.net','other_personal'),
  ('ix.netcom.com','other_personal'),('netcom.com','other_personal'),
  ('adelphia.net','other_personal'),('usa.net','other_personal'),
  ('mail.com','other_personal'),('address.com','other_personal'),
  ('webtv.net','other_personal'),('erols.com','other_personal'),
  ('peoplepc.com','other_personal'),('collegeclub.com','other_personal'),
  ('lycos.com','other_personal'),('angelfire.com','other_personal'),
  ('blackplanet.com','other_personal'),('bigfoot.com','other_personal'),
  ('iwon.com','other_personal'),('myway.com','other_personal'),
  ('mailcity.com','other_personal'),('onebox.com','other_personal'),
  ('altavista.com','other_personal'),('email.com','other_personal'),
  ('geocities.com','other_personal'),('hotpop.com','other_personal'),
  ('eudoramail.com','other_personal'),('operamail.com','other_personal'),
  ('hushmail.com','other_personal'),('inbox.com','other_personal'),
  ('mail2world.com','other_personal'),('optonline.net','other_personal'),
  ('cableone.net','other_personal'),('epix.net','other_personal'),
  ('localnet.com','other_personal'),('bright.net','other_personal'),
  ('tds.net','other_personal'),('fuse.net','other_personal'),('gci.net','other_personal'),
  ('ptd.net','other_personal'),('adnc.com','other_personal'),('cts.com','other_personal'),
  ('dslextreme.com','other_personal'),('pacificnet.net','other_personal'),
  ('home.com','other_personal'),('covad.net','other_personal'),
  ('sprintmail.com','other_personal'),('nethere.com','other_personal'),
  ('znet.com','other_personal'),('thegrid.net','other_personal'),
  ('connectnet.com','other_personal'),('citlink.net','other_personal'),
  ('sdcoe.net','other_personal'),('pacinfo.com','other_personal'),
  ('electriciti.com','other_personal'),('abac.com','other_personal'),
  ('gateway.net','other_personal'),('mediaone.net','other_personal'),
  ('rcn.com','other_personal'),('mchsi.com','other_personal'),('ev1.net','other_personal'),
  ('wowway.com','other_personal'),('cei.net','other_personal'),
  ('protonmail.com','other_personal'),('proton.me','other_personal'),('pm.me','other_personal'),
  ('tutanota.com','other_personal'),('fastmail.com','other_personal'),
  ('fastmail.fm','other_personal'),('hey.com','other_personal'),
  ('zohomail.com','other_personal'),('zoho.com','other_personal'),
  ('gmx.com','other_personal'),('gmx.net','other_personal'),('gmx.de','other_personal'),
  ('web.de','other_personal'),('yandex.ru','other_personal'),('mail.ru','other_personal'),
  ('163.com','other_personal'),('126.com','other_personal'),('qq.com','other_personal'),
  ('sina.com','other_personal'),('rediffmail.com','other_personal'),
  ('naver.com','other_personal'),('hanmail.net','other_personal'),('daum.net','other_personal'),
  ('nate.com','other_personal'),('latinmail.com','other_personal'),('ole.com','other_personal'),
  ('go.com','other_personal'),('btinternet.com','other_personal'),('sky.com','other_personal'),
  ('virginmedia.com','other_personal'),('shaw.ca','other_personal'),
  ('sympatico.ca','other_personal'),('rogers.com','other_personal'),
  ('telus.net','other_personal'),('bigpond.com','other_personal'),('free.fr','other_personal'),
  ('orange.fr','other_personal'),('wanadoo.fr','other_personal'),('libero.it','other_personal'),
  ('t-online.de','other_personal')
on conflict (domain) do update set style = excluded.style;

-- Check: how the owner file's addresses fall out, one row per style.
select unnest(email_kinds) as style, count(*) as parcels
from public.mls_parcels_mapped
where email_kinds is not null
group by 1
order by parcels desc;
