# Privacy Policy for Sieve

**Last updated: December 22, 2026**

## The short version

**Sieve does not collect, store, sell, or transmit any personal data.**
Everything it does happens locally, on your own device. There is no account,
no sign-up, no analytics, and nothing about you is ever sent anywhere, with the
two exceptions below.

One feature deliberately keeps a record for you: **Usage Insights**, the
screen-time report, which is off until you switch it on. What it stores, and how
to limit or erase it, is spelled out [below](#usage-insights-screen-time--off-unless-you-turn-it-on).
That record lives in your browser and is yours alone — it is not telemetry, and
we never see it.

The Dark Pattern Blocker also keeps a small memory, because the only way to
prove a countdown is fake is to see it restart: for 30 days it remembers the
end time a countdown gave, a stock number, or the day a sale said it "ends
today", so it can compare them on your next visit. It is described
[below](#what-the-dark-pattern-blocker-remembers), stays on your device, and can
be erased with one button.

The first exception to "nothing is sent" is **short links**. When you click a link
from a shortener such as bit.ly, Sieve asks that shortener where it leads, a
moment before your browser would have, so the real address can be checked against
your blockers on your device. It goes to the shortener you were about to visit
and to nobody else but the sites it passes you on to. It is on by default and can
be turned off, and is described [below](#short-links).

The second is **Sieve Supporter**, the optional one-time purchase. If you buy it and type in your licence key, that key is sent to Polar,
the company that sells Sieve Supporter for us, to check that it is valid, along with a
plain name for the browser ("Sieve · Edge on Windows") so you can tell your
browsers apart on your purchases page. That happens when you enter or remove the
key, and about once a week in between, on a timer, never because of anything you
do in the browser. It is described [below](#sieve-supporter-licence-check).
Without Supporter, nothing changes.

Sieve is open source, so anyone can verify these claims:
<https://github.com/codepurse/Sieve>. The one exception is Sieve Supporter's
features (the urge screen, plans, streaks and Your progress), which are not open source.
They make no network requests and keep everything on your device, and the
licence check, the only request Supporter makes, is part of the open-source code
(`common/pro.js`), so what it sends can be checked by anyone.

---

## What data Sieve handles, and where it stays

All of the following is stored **only in your browser, on your device**
(`chrome.storage.local` and IndexedDB). None of it is ever sent to us or to any
third party.

| Data | Purpose | Stays on device? |
|------|---------|------------------|
| Your settings and toggle states | Remember which filters you turned on | Yes |
| Per-site time limits and daily counters | Enforce doomscroll limits and show stats | Yes |
| Breaks from a daily limit, **only if you take one** | Which site you snoozed, or unlocked for 15 minutes with your PIN, and when that ends | Yes |
| Custom blocked-sites and allowlist entries | Block/allow the sites you choose | Yes |
| Guardian PIN | Lock your own settings; stored as a **hash**, never in plain text | Yes |
| Wrong PINs, **only after one** | How many in a row, and when entry unlocks again, to slow guessing down; deleted by the right PIN | Yes |
| Cool-off requests, **only if you set a cool-off** | The changes you have asked for and when each unlocks — the change's name, which includes the site when you asked to allow one; each is deleted once used, called off, or lapsed | Yes |
| Cached blocklists | Match sites quickly and offline | Yes |
| Screen-time tally, **only if you turn Usage Insights on** | Show you where your time goes | Yes |
| What a page claimed, while the Dark Pattern Blocker is on | Tell a fake countdown or stock number from a real one on your next visit — see [below](#what-the-dark-pattern-blocker-remembers) | Yes |
| Free-trial reminders, **only the ones you ask for** | Remind you before a free trial starts charging — see [below](#free-trial-reminders) | Yes |
| When the block page last stopped each kind of site | One date and time per kind (gambling, dating, games, AI tools, trading, your own blocked sites) and your longest gap, for Sieve Supporter's streaks — never the site or its address | Yes |
| When the block page stopped you, for the kinds of site you block for yourself | The time and the kind (gambling, dating, games, AI tools, trading, your own blocked sites) of each stop, kept for a year, so Sieve Supporter can show when it tends to get hard and write your month — never the site or its address, and never threats such as scam or malware sites. Kept for everyone, Supporter or not | Yes |
| Monthly block totals | The Protection Dashboard keeps its daily counts for 30 days; as a day leaves, its counts are added to its month, for about two years — counts only, never a site | Yes |
| Urges waited out, **only if you press "I'm OK now"** | When, how long it took, and the kind of site, to draw Sieve Supporter's Proof it passes dial | Yes |
| A message in your own voice, **only if you record or choose one** | The recording or sound file, stored in the extension's own database in your browser, and played on the urge screen. The microphone is used only while you record | Yes |
| Plans for the hard moments, **only if you write one** | Your two lines in your own words, the kind of site and the time each is for, to show on Sieve Supporter's urge screen when that moment comes | Yes |
| What you picked to try instead, **only if you pick one** | Your list of things to try, and for each pick on the urge screen when it was, the kind of site and which one, kept for a year, so Sieve Supporter can tell you how long you tended to stay away after each | Yes |
| A heads-up before your hardest hours, **only if you turn it on** | The times to give it and the words it says, worked out from the record above, for Sieve Supporter's heads-up notification | Yes |
| Sieve Supporter licence key, **only if you enter one** | Turn on the Supporter features | Kept on your device; checked with Polar — see [below](#sieve-supporter-licence-check) |
| Seal, **only if you start one** | When it ends, and its way out: either the key your witness's authenticator app shares with Sieve (needed to check their codes) and their recovery codes as **hashes**, or the emergency key as a **hash**. A witness's app works offline; nothing is sent to them, us or anyone | Yes |
| Urge screen, **only what you fill in** | Your reason, an optional photo (shrunk to fit 800 pixels), and a contact's name and number or email address, shown on the block page | Yes |
| Streak settings, **only for what you track** | The day you stopped, what it used to cost you, and what you are saving for, to count streaks, money kept and how close the goal is | Yes |

Sieve also reads the content of web pages you visit **in the page itself** — for
example, to mask profanity, hide toxic comments, remove dark patterns, or count
how long you spend on a site you set a daily limit for. This processing is momentary and local: the
page content is **never copied or transmitted** anywhere, and it is not stored,
apart from the few numbers described next.

### What the Dark Pattern Blocker remembers

A countdown that starts again every time you reload, or an "only 3 left" that
has said 3 all week, can only be caught by remembering what the page said last
time. So while the Dark Pattern Blocker is on, Sieve keeps, on your device only:

- for a **countdown**: the time it said it would end, and when you saw it;
- for a **"low stock" message**: the number it gave, and the days you saw it;
- for a **"people are viewing this" count**: the number it gave, and when;
- for an **"ends today" sale**: the days the shop said it.

Each is filed under a **scrambled code** made from the page's address and the
claim's wording. The address includes the part after the "?", because on many
shops that is what tells one product from another; tracking tags such as
`utm_source` are left out first. Only the code is kept, never the address
itself, the page's title, or anything you did there. Entries are deleted after 30 days, the whole memory is capped at 800
entries, and **nothing seen in a private window is kept**. Settings →
Browsing → *What Sieve remembers* shows how much it holds, and *Forget it all*
erases it. It is never transmitted anywhere.

### Free-trial reminders

When a page offers a free trial that will start charging by itself, Sieve
says what it will cost and when, and offers to remind you before it does.
Nothing is kept unless you press **Remind me**. Then Sieve keeps, on your device
only:

- the **site's name** (`stream.example`), never the full address;
- the day the trial **ends**, and the day to **remind** you;
- the **price** the page gave, if it gave one ("$14.99 a month").

The reminder is shown at the top of a page you visit once it falls due — no
account, no email, and no notification permission needed. It is deleted when
you press **Done** or cancel it from the toolbar popup, and on its own a few
days after the trial ends. A reminder cannot be set from a private window. It is
never transmitted anywhere.

### Usage Insights (screen time) — off unless you turn it on

Usage Insights is the one feature that keeps a record of where you have been, so
it is worth being exact about it. It is **off by default**. While it is on, Sieve
stores, on your device only:

- the **site name** of the page in the tab you are looking at (`youtube.com`),
  never the full URL, the page title, or anything you did there;
- **how many milliseconds** you spent on it, and in which hour of which day.

It counts only the tab you are actually looking at, in a focused window, while
the screen is unlocked. The clock stops after a few minutes with no keyboard or
mouse, unless that tab is playing sound, so that a film still counts. Sieve looks
only at whether there is sound, not at what it is, and does not store it.
Extension pages, the new-tab page, local files and private windows are never
counted.

You are in control of the record: choose how long it is kept (7, 30 or 90 days
— anything older is deleted automatically), clear it at any time with **Clear
history**, and turn the feature off to stop it entirely. Turning it off keeps
what was already measured; **Clear history** is what erases it.

This data is never transmitted anywhere, is not used for any purpose other than
drawing your own report back to you, and is deleted with the extension.

### Short links

A short link (bit.ly, tinyurl and the like) hides where it goes. When you click
one from a list of known shorteners, Sieve requests that link itself first,
follows it to the page it ends on, and checks that address against the blockers
you have on. The check happens on your device; the address is not sent to us,
to a checking service or to anyone else, and it is not kept.

The request carries the link and nothing about you: no cookies and no sign-in.
The shortener, and any site it passes the request on to, see it the way they see
any visit, your IP address included, even when Sieve then blocks the page. If the
answer takes more than three seconds, Sieve gives up and lets the link open.

It is on by default. Turn it off under Settings → Advanced → *Check links behind
URL shorteners*, and no such request is made.

### Sieve Supporter licence check

Sieve Supporter is sold by Polar (polar.sh), who handle the payment, the receipt and
the licence key. Sieve itself never sees your payment details or your email
address.

When you type a licence key into Sieve's settings, Sieve sends **that key and
Sieve's own shop ID** to Polar's licence service (`api.polar.sh`) to ask whether
it is valid. A key works in a few browsers at once, so entering it also takes
one of its places for this browser, under a plain name for the browser and
operating system ("Sieve · Edge on Windows"), never anything that identifies you
or the machine. Sieve asks again about once a week, so a refunded key stops
working; that check carries the key, the shop ID and this browser's place on the
key. It runs on a timer in the background (and when you open Sieve's settings),
never from the popup or a block page, so its timing says nothing about what you
were doing. If Sieve can't get an answer from Polar for 30 days, Supporter pauses
until it can; nothing you set up is deleted, and it comes back by itself.
**Remove from this browser** gives the place back (the same three things) and
then deletes the key here.

Nothing else is sent: not your browsing, not your settings, not anything the
Supporter features keep. Polar knows which purchase the key belongs to, because they
sold it, and may see your IP address, as with any web request.

**In Firefox**, Sieve asks your permission before it sends the key, the first
time you press Activate, through Firefox's own question about data an
extension sends. If you say no, nothing is sent and Supporter stays off. Nobody who
does not activate Supporter is ever asked. If you take that permission back later,
the weekly check stops too, and after 30 days Supporter pauses until you allow it
again (Settings › Supporter › Check again).

The key is kept on your device so it can be checked again. The Supporter features
themselves (the urge screen, plans, the heads-up, streaks and Your progress) run
entirely on your device, like the rest of Sieve.

---

## What Sieve does NOT do

- It does **not** create an account or ask you to log in.
- It does **not** collect your name, email, location, or any identifier. (A Sieve
  Supporter licence key you type in is sent to Polar to check it, as described above.)
- It does **not** upload your browsing history, the URLs you visit, page
  content, keystrokes, or activity — to us or to anyone else. (A short link you
  click is looked up with its own shortener, as described above. If you switch on
  Usage Insights, a site-name-and-duration tally is kept **on your device**, as
  described above; it is still never uploaded.)
- It does **not** use analytics, telemetry, advertising, or fingerprinting.
- It does **not** sell or share any data with third parties.
- It does **not** use any data to determine creditworthiness or for lending.

---

## Network activity (full transparency)

Sieve makes outbound network requests only to **download files to your device** —
never to upload anything about you — with two exceptions: looking up a short link
you click, and the Sieve Supporter licence check. Specifically:

- **Blocklists** — publicly available lists (for example, known gambling, scam,
  malware, and phishing domains) are downloaded so protection stays current. While
  the browser is open, Sieve looks once an hour at how old its copies are, for the
  blockers you have on, and downloads a scam, malware or phishing list that is a
  day old, or a gambling list that is a week old.
- **Optional toxicity model** — if you enable smart toxic-comment detection, that
  on-device model is **downloaded once and cached** for local use.
- **Lists you subscribe to** — if you add a list to the Search Result Filter, it is
  downloaded from the address you entered when you subscribe, then checked for
  changes about once a day. Only you choose these addresses, and they are stored
  on your device with the list.
- **Announcement check** — when you open Sieve's settings page, it fetches a small
  public JSON file from the project's GitHub repository to see whether there's an
  optional in-app notice to show (for example, a new feature). It sends no
  information about you, and if the file is unreachable nothing is shown. A notice
  stays for as long as that file says it is current.
- **Short links, on unless you turn it off** — when you click a link from a known
  shortener, Sieve requests it to see where it leads. See [above](#short-links).
- **Sieve Supporter licence check, only if you enter a licence key** — the key,
  Sieve's shop ID and a plain browser name are sent to Polar's licence service
  (`api.polar.sh`) when you enter or remove it, then about once a week, on a timer
  in the background and when you open Sieve's settings. See [above](#sieve-supporter-licence-check).

Apart from those last two, these are all **downloads to your device**. They do not include your identity, your
browsing history, page content, or any personal information beyond the normal
network request needed to fetch a file. As with any web request, the host serving
a file (a blocklist provider, the model host, GitHub for the announcement, or the
host of a list you subscribed to) may observe your IP address. No user data is sent
in the other direction.

---

## Permissions

Sieve requests only the permissions needed to filter content locally:

- **storage / unlimitedStorage** — save your settings and cache large blocklists on your device.
- **declarativeNetRequest** — block requests to harmful sites by URL (it does not read page content to do this).
- **declarativeNetRequestFeedback** (Chrome and Edge only) — count how many ad requests Sieve's own rules stopped, for the Protection Dashboard. It says which rule was used, when and in which tab, not which address.
- **alarms** — look for blocklists old enough to download again, reset daily counters at midnight, add up what the ad rules stopped, and time the Supporter licence check and heads-up if you use them.
- **webNavigation** — detect navigations so a harmful page can be blocked before it loads.
- **tabs** — open the local "blocked"/settings pages and close popup/hijack tabs. It does not read your browser history. If you switch Usage Insights on, it also reads the site name of the tab you are looking at, in order to time it.
- **idle** — used only by Usage Insights, to stop the clock when you step away or lock the screen. It reports how long it has been since you touched the keyboard or mouse; it cannot see what you typed. When you have been still for a few minutes, Sieve also looks at whether the tab in front is playing sound, and keeps counting if it is; that is not stored.
- **offscreen** — run the optional toxicity model locally, off the main page.
- **notifications** (optional, never asked for at install) — asked for only if you turn on Sieve Supporter's heads-up before your hardest hours, and used only to show it. The notification's words are worked out on your device; nothing is sent.
- **scripting** — run Sieve's own filters in pages. For example, the Dark Pattern Blocker's on-page notes are added only to a page where it has found something to show, rather than to every page.
- **host access (all sites)** — required because harmful content can appear on any site; used only to run the local filters. No browsing data is collected.

---

## Chrome Web Store data disclosure

In the Chrome Web Store's terms, "collect" means transferring data off the
user's device. What Sieve transfers is a Sieve Supporter licence key, if you
enter one, to Polar to check it. (A short link you click is also requested from
its own shortener, where you were already going, and from nobody else.) Sieve declares that as **authentication
information**, used only to check the licence, never sold, and never used for
anything else. It declares that it does **not** collect any of the following:
personally identifiable information, health information, financial and payment
information, personal communications, location, web history, user activity, or
website content.

To be plain about the cases where that wording could mislead: if you switch
on Usage Insights, a tally of site names and durations is written **to your own
browser storage**; the Dark Pattern Blocker writes the numbers described
above under scrambled codes; a free-trial reminder you ask for keeps that
site's name and dates; the block page keeps when it stopped you, by kind of
site; and Sieve Supporter's streaks, urge screen and voice message keep what is
listed in the table above. You can erase any of them at any time. Nothing about
them is ever sent to us or to a third party, which is why the declaration above
is still accurate.

---

## Children

Sieve does not knowingly collect data from anyone, including children, because
nothing it records ever leaves the device.

## Changes to this policy

If this policy changes, the updated version will be posted here with a new
"Last updated" date.

## Contact

Questions about privacy? Email **sieve@monolab.dev** or open an issue at
<https://github.com/codepurse/Sieve/issues>.
