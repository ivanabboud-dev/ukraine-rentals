# Ukraine rentals

A live list of 2-room and 3-room flats and houses for long-term rent in Ukraine, with prices and
locations. Places near the front line are left out. The page is in English and Russian.

## Start it on your own computer

In this folder:

```bash
node server.mjs
```

Then open http://localhost:4820. A phone on the same Wi-Fi can open the address the server prints
at start. Stop it with Ctrl+C. Needs Node 20 or newer, nothing to install.

The first start reads every listing (about 10 minutes). After that the list is saved in
`data/state.json`, so a restart shows listings at once.

Only one copy can run on a port. A second one stops at once and says the port is in use.

## How it updates

- Every 2 minutes: the newest ads on each site.
- Every 60 minutes: a full read. An ad is removed only after two full reads in a row do not
  find it, so one missed page never makes a listing vanish and come back. A restart within the
  hour does not read everything again.
- Every 3 hours: the frontline map. Every 6 hours: exchange rates.
- At start, and before each full read, map refresh and rates refresh, the dashboard checks that
  the network is up. If it is not (right after a login or a wake-up), it waits: up to 3 minutes
  at start, up to 10 minutes before the others. A read started with no network would fail, and
  the next one is an hour or more later.
- The page asks the server for changes every 20 seconds and updates without a reload. The
  public page gets a new copy every 5 minutes and checks for one every minute.

## Where the data comes from

| Source | How |
| --- | --- |
| DOM.RIA | read directly |
| LUN (Flatfy) | read directly; it also carries OLX and Rieltor ads |
| OLX, Rieltor | through LUN (both block direct reading) |
| DeepState map | occupied land and the grey zone |
| Natural Earth | the Russian border |
| National Bank of Ukraine | USD and EUR rates |

The two listing sites are read through the same web addresses their own pages use. If a site
changes those, that source stops and the page says so in "Where the listings come from".

## The frontline rule

Each listing is measured to the nearest occupied land, grey zone or stretch of Russian border.

- Under 50 km: never published. This is set in `server.mjs` (`CFG.floorKm`).
- The page hides anything under 100 km by default (`CFG.defaultKm`). The slider moves this from
  50 to 300 km.
- A listing with no map position is left out, because its distance cannot be checked.
- If the frontline map cannot be loaded and there is no saved copy, nothing is published.
- A map that could not be refreshed for 48 hours is no longer trusted, and nothing is published
  until a fresh one loads. The page applies the same limit to a copy that stopped updating.

## Languages

The switch is in the top bar. The choice is kept on the device. A link copied while the page is
in Russian carries `#lang=ru` and opens in Russian. A link without it opens in the visitor's last
choice, or in their browser language on a first visit. All page text lives in
`public/i18n.js`: one block per language, same keys in both. To add a language, copy the `en`
block, translate it, add the code to `LANGS` and `LOCALE` in `public/app.js` and a button in
`public/index.html`.

Place names: English shows Latin spelling. Russian shows the Russian name for regions and the
larger cities (the lists at the bottom of `i18n.js`) and the ad's own Ukrainian spelling for
smaller towns, districts and streets. Search takes a place typed in Latin, Ukrainian or Russian
letters. Counts can differ a little between spellings, because street names match too.

## Files

- `server.mjs`: reads the sources, applies the rule, serves the page.
- `lib/`: one file per source, plus distance maths and Ukrainian to Latin spelling.
- `public/`: the page (`index.html`, `styles.css`, `app.js`, and its text in `i18n.js`).
- `public/data/`: the published files the page reads. Rebuilt by the server.
- `data/`: saved state and the saved copy of the frontline map. `data/publish/` holds the last
  archive packed for the public page.
- `.github/workflows/publish.yml`: puts the page files and the packed data online.
- `login-item.example.plist`: a macOS login item that keeps the dashboard running.

## Build the page as plain files

```bash
node server.mjs --once
```

This refreshes once, writes `public/data/*.json` and exits. The `public` folder can then be put
on any static host. Run on a timer, it does the full read about once an hour and only looks for
new ads in between. It exits with an error if a source or the frontline map could not be read,
so a copy with a gap in it is never published over a good one.

## The public page

https://ivanabboud-dev.github.io/ukraine-rentals/ shows the same list to anyone who has the
link. It is fed by the computer that runs the dashboard. Start the dashboard like this:

```bash
node server.mjs --publish
```

Every 5 minutes the dashboard packs its data into one archive, replaces the archive kept on
this repository's `page-data` release and starts the "Publish page" workflow. The workflow adds
the page files and puts both online with GitHub Pages. It needs the GitHub command line tool
(`gh`), signed in to an account that can write to this repository.

A copy was online about 30 seconds after it was sent (measured on 27 December 2026), and an
open page looks for a new copy every minute. So the public page is at most about 7 minutes
behind the dashboard, and usually less.

GitHub's own servers never read the listing sites. That was tried on 27 December 2026: LUN
answers them with a bot check (HTTP 403), and LUN carries about three in four listings.

- The public page follows the computer. When the dashboard stops, or runs without `--publish`,
  the page keeps its last copy and shows how old it is. After 20 minutes it says the feed is
  behind. Once the frontline map in that copy is 48 hours old, the listings are hidden.
- A copy goes out only with a usable frontline map and a complete full read in the last
  3 hours. The workflow checks the copy again before it publishes. A send that fails is tried
  again 2 minutes later.
- The data sits in one release file that is replaced each time. It is not in the history of the
  repository, so the repository does not grow.
- The page asks search engines not to list it (`noindex` in `public/index.html`).
- To pause: start the dashboard without `--publish` (stop the login item first if you use it,
  see below). To take the page down: Settings, Pages, "Unpublish site".
- To test without sending anything: `PUBLISH_DRY_RUN=1 node server.mjs --publish` packs the
  archive into `data/publish/` and sends nothing.
- `REBUILD_EVERY_MIN=15 node server.mjs --publish` slows the pace to every 15 minutes (5 minutes
  is the fastest).

## Keep it running on a Mac

`login-item.example.plist` is a macOS login item (a LaunchAgent). It starts the dashboard with
`--publish` when you log in and starts it again within a minute if it stops. The public page
then gets its copies with no terminal window open.

Install it (two commands):

```bash
sed "s|/Users/YOU|$HOME|g" login-item.example.plist > ~/Library/LaunchAgents/local.ukraine-rentals.dashboard.plist
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/local.ukraine-rentals.dashboard.plist
```

It expects the project in `~/Documents/Ukraine-Rentals` and Node at `/opt/homebrew/bin/node`.
Edit the file if yours are somewhere else.

- The log is `~/Library/Logs/ukraine-rentals.log`. It grows by about 50 KB a day.
- Is it running? This shows `state = running`:

  ```bash
  launchctl print gui/$(id -u)/local.ukraine-rentals.dashboard | grep state
  ```

- Restart it, for example after a change to the code:

  ```bash
  launchctl kickstart -k gui/$(id -u)/local.ukraine-rentals.dashboard
  ```

- Stop it until the next login (stopping the process with `kill` is not enough, it starts again):

  ```bash
  launchctl bootout gui/$(id -u)/local.ukraine-rentals.dashboard
  ```

- Remove it for good: stop it, then delete
  `~/Library/LaunchAgents/local.ukraine-rentals.dashboard.plist`.
- While it runs it holds port 4820. A second `node server.mjs` stops at once with "port 4820 is
  in use". To run the dashboard by hand, stop the login item first.
- To change the pace, add `REBUILD_EVERY_MIN` to `EnvironmentVariables` in the installed file,
  then stop it and load it again with the `bootstrap` command above.
- The dashboard answers other devices on whatever Wi-Fi the Mac has joined, at every login. It
  only serves this read-only list. To answer on the Mac only, add `HOST` with the value
  `127.0.0.1` to `EnvironmentVariables` the same way.
- macOS lists it in System Settings, General, Login Items, under "Allow in the Background",
  most likely as "node". Switching it off there disables it.
- It keeps the Mac from sleeping while it is plugged in (`caffeinate -s`). The screen can still
  turn off. On battery the Mac sleeps as usual, and with the lid closed it may sleep too. A Mac
  that sleeps or is switched off sends nothing, and the public page shows how old its copy is.
- To let the Mac sleep again, remove the lines `/usr/bin/caffeinate` and `-s` from
  `ProgramArguments` in the installed file, then stop it and load it again.
