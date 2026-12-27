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

## How it updates

- Every 2 minutes: the newest ads on each site.
- Every 60 minutes: a full read. An ad is removed only after two full reads in a row do not
  find it, so one missed page never makes a listing vanish and come back. A restart within the
  hour does not read everything again.
- Every 3 hours: the frontline map. Every 6 hours: exchange rates.
- The page asks the server for changes every 20 seconds and updates without a reload.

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
- `data/`: saved state and the saved copy of the frontline map.

- `.github/workflows/refresh.yml`: the timer that rebuilds the public page.

## Build the page as plain files

```bash
node server.mjs --once
```

This refreshes once, writes `public/data/*.json` and exits. The `public` folder can then be put
on any static host. Run on a timer, it does the full read about once an hour and only looks for
new ads in between. It exits with an error if a source or the frontline map could not be read,
so a copy with a gap in it is never published over a good one.

## The public page

Not switched on yet. Tested on 27 December 2026: GitHub's servers can read the frontline map,
the exchange rates and DOM.RIA, but LUN answers them with a bot check (HTTP 403). A build there
would carry DOM.RIA only, so `--once` stops without publishing. Until that is decided, the
workflow in `.github/workflows/refresh.yml` runs by hand only and publishes nothing.

The plan it was written for: GitHub runs the workflow every 15 minutes (its timer can run late),
builds the data with `--once` and publishes the `public` folder with GitHub Pages. The listings
saved between runs live in the workflow's cache, not in the repository.

- If a run fails, the last good copy stays up and the page shows how old it is.
- The page asks search engines not to list it (`noindex` in `public/index.html`).
- GitHub switches a timer off after 60 days without a change to the repository. It sends an
  email first; "Enable workflow" on the Actions tab turns it back on.
- To pause: Actions tab, "Refresh listings", "Disable workflow". To take the page down:
  Settings, Pages, "Unpublish site".
