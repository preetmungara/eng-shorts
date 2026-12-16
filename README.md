# Eng Shorts

Scroll through recent posts from engineering blogs, one card at a time.

Each card shows the company, title, a short excerpt, and a link to the full post. `Save` keeps a post in the `saved` list for later, and `Less like this` steers the feed away from similar posts. `search` finds posts by word, company, or topic and lists the newest 50 matches. `you` lets you follow or mute topics and companies. A filter at the top of that panel narrows the list as you type, and closing the panel clears it. The same panel clears what the feed learned. Sync to another device is a link: it packs follows, mutes, saved posts, and what the feed learned into the URL, and opening that link merges them in. Clear and sync stay on screen while the topic and company list scrolls. Read and saved posts are remembered in your browser (`localStorage`). Nothing is stored on a server.

The feed is ordered for you, not for everyone. Your reading order comes from what you open and how long you stay on a card, so two readers get different feeds and one reader gets a different feed tomorrow. Posts from before 2020 stay in the catalog and out of this feed.

**Keys:** `j` / `↓` / `PageDown` = next, `k` / `↑` / `PageUp` = previous, `Enter` = open.

## How an article gets picked

A script (`scripts/collect.ts`) runs every 6 hours and builds `public/articles.json`. For each source in `feeds.json`:

1. **Fetch the RSS feed.** (Anthropic has no feed, so its page is read directly.)
2. **Filter out non-engineering posts.**
   - Posts with obvious non-post titles (webinars, case studies, press releases, hiring, acquisitions) are always dropped.
   - Sources are split into two kinds:
     - *Dedicated engineering blogs* (e.g. Netflix): trusted, only dropped if they look like marketing.
     - *Mixed company blogs* (e.g. Stripe, Cloudflare): must have a technical title and a good score to get in.
   - The score goes up for technical words in the title (latency, Postgres, "how we built…"), code blocks in the post, long posts, and engineering categories. It goes down for marketing words (announcing, pricing, customers…), "how to / top 10" style titles, and short posts.
3. **Remove duplicates** by URL.
4. **Merge with the previous catalog.** Feeds only carry their latest posts, so posts from earlier runs are kept (CI downloads the deployed `articles.json` first). Posts dated before 2005 or in the future are dropped. Sources that fail or keep zero posts show up as warnings on the workflow run.
5. **Rank the catalog.** Posts that did well on Hacker News (20+ points) come first, then newest first. The Daily Diff is dropped. Each company keeps at most 100 of its highest-ranked posts, so one blog cannot fill a fifth of the catalog. This order is the input to the reader, not the order you see. The reader still spreads companies inside each 10-card run.
6. **Write an excerpt** from the feed. If missing, it is taken from the page's meta description. Excerpts that repeat across many posts are removed.

The filter is deliberately strict: missing a good post is cheaper than showing a marketing one.

## How your feed is ordered

`src/rank.ts` orders the catalog when the page loads, using the catalog, the taste profile in `localStorage` under the key `taste`, and your follows and mutes under `prefs`. The order stays put while you scroll, so cards do not move under you. Follow, mute, and reset are what reorder it, and each one returns you to the first card.

Each post scores as follows.

- **Hacker News points**, log-scaled, so a 1275-point post scores 0.80 and a 271-point post scores 0.65.
- **Freshness**, 1.0 for a post from today, halving every 10 days. This is why the order no longer starts with a two-month-old viral post.
- **Your taste**, up to 1.2 in each direction, from the topics and companies you have engaged with.
- **A small daily shuffle**, inside ±0.35, seeded from a random id stored on this device and the local date. That is what makes your feed differ from another reader's, and today's feed differ from tomorrow's. The same device gets the same order all day.

Taste comes from four signals. Opening or saving a post counts most. Staying on a card for five seconds or more counts next. `Less like this` counts against the post's topics and company as strongly as an open counts for them, moves to the next card, and overrides anything else that card earned. Scrolling past quickly counts for nothing. A post's weight splits across its topics and counts in full for its company. Topic weights fade with a 21-day half-life, so old interests drop out on their own. `Clear what the feed learned` under `you` clears them.

Follows and mutes are explicit and never fade. A followed topic or company scores at full taste. A muted one is removed from the feed, the count, and the `new to you` slot; saved posts stay in `saved`.

Every fifth card is a `new to you` pick from a topic you have not been scoring, so the feed does not collapse onto one subject. As your taste grows, that slot fills less often, because there are fewer untouched topics to draw from. Posts with no topic word, such as the daily digest, are never picked for it. Cards the reader has opened move to the end of the feed rather than disappearing. The count covers every post that is not muted. The feed also caps any 10-card run at 2 posts per company and 4 per topic, so one subject cannot take the top of the feed.

Two things to know when changing the vocabulary. Topics are tagged in the browser by the `TOPICS` patterns in `src/rank.ts`, matched against title, excerpt, and company. A pattern that matches ordinary English misfiles posts, so prefer the specific word.

## Technical details

- **Frontend:** Preact + Vite + TypeScript (`src/`). Static site, no backend.
- **Ranking:** `src/rank.ts` is pure. It takes the catalog, the stored taste, the read ids, the clock, the local day, and your follows and mutes, and returns the order. `src/App.tsx` owns storage, search, and the dwell timer.
- **Data:** `public/articles.json` is the index the page fetches first (id, company, title, date, excerpt, read time, Hacker News points, and topic tags). Each short is `public/shorts/<id>.json`, fetched when that card is near. A new short is an idea, three bullets, a striking number, a verdict, and a "steal this" line. Older shorts stay until a later collect rewrites them. `Explain simply` shows the plain-language version when that short has one. Until a short exists, the card shows the excerpt. The collector keeps the same shorts in `data/shorts.json` as its checkpoint. That file is not deployed. The Action cache holds it between runs, and the copy already on Pages is only a fallback until the cache is warm. The same run writes `public/feed.xml`, an Atom feed of the 50 newest posts, linked as `rss` in the header. It also writes `public/p/<id>/index.html` and a 1200×630 preview image for each post, plus `public/sitemap.xml`. Those pages are what a shared link shows. The app address updates to `?post=<id>` as you scroll.
- **Install:** `public/manifest.webmanifest` and `public/icon.svg` make the site installable from the browser. `public/sw.js` serves the app shell from cache and refreshes it in the background. `articles.json` and `shorts/<id>.json` are network-first, with the cache only if the network fails, so a return visit does not mix a new catalog with shorts from an older deploy. It is registered in production builds only. Publisher pages still need a connection. Opening the folder from disk needs `npm run build:file`, which inlines the catalog. `npm run build` is the web build and does not.
- **Sources:** add or remove blogs in `feeds.json` (`{ "company": "...", "url": "..." }`). If a company posts a lot of marketing, add its name to the `MIXED` list in `scripts/collect.ts`.
- **Deploy:** GitHub Actions (`.github/workflows/update.yml`) collects, builds, and publishes to GitHub Pages on push to `main`, every 6 hours, or manually.
- **Requires:** Node 26 or newer.

## Run locally

```bash
npm install
npm run collect   # fetch posts into public/articles.json
npm run dev       # start the app
```

Other commands: `npm run build` (type-check and production build), `npm run check` (self-checks for the feed filter and the ranker), and `npx tsx scripts/collect.ts --check` or `npx tsx src/rank.check.ts` to run either check alone.

The reader remembers four keys in `localStorage`. `read-ids` holds the posts you opened. `saved-ids` holds the posts you saved, listed under `saved` in the header. `taste` holds your topic and company weights, the install id, and the last decay timestamp. `prefs` holds your follows and mutes as `t:<topic>` and `c:<company>` keys. Sync to another device writes follows, mutes, saved posts, and taste into a URL hash. Opening the link merges them into this browser. Read marks stay on the device. A mute on either side stays muted, and the stronger taste weight wins.

## License

See `LICENSE`.
