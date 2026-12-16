import { createHash } from 'node:crypto';
import { appendFile, readFile, writeFile, mkdir, readdir, rm } from 'node:fs/promises';
import Parser from 'rss-parser';
import type { Article } from '../src/types';
import { TOPIC_NAMES } from '../src/rank';

const TIMEOUT_MS = 20_000;
const EXCERPT_MAX = 280;
const EXCERPT_MIN = 60;
const MIN_TIME = Date.parse('2005-01-01');
const FEED_SIZE = 50;
const UA = 'Mozilla/5.0 (compatible; EngShortsBot/1.0; +https://github.com/)';

type Feed = { company: string; url: string };
type Item = Parser.Item & { summary?: string; 'content:encoded'?: string; 'content:encodedSnippet'?: string };

const parser = new Parser<{}, Item>();
const fullByUrl = new Map<string, string>();
const PROMPT_V = 3;
const CHECKPOINT = 'data/shorts.json';
const MODEL = 'gemini-3.1-flash-lite';
const SHORT_CHARS = 16_000;
const SHORT_CONCURRENCY = 8;

async function get(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

function decode(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;/g, '"')
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function toText(html = ''): string {
  return decode(html.replace(/<(script|style|figure|figcaption)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function proseFrom(html: string): string {
  const paras = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)].map((m) => toText(m[1]));
  const start = paras.findIndex((p) => p.length >= 80 && /[.?!]["')”’]?$/.test(p));
  return start === -1 ? toText(html) : paras.slice(start).join(' ');
}

function excerptOf(text: string): string {
  text = text.replace(/\s*The post .* appeared first on .*$/i, '').replace(/\s*Continue reading.*$/i, '').trim();
  if (text.length < EXCERPT_MIN) return '';
  if (text.length <= EXCERPT_MAX) return text;
  const slice = text.slice(0, EXCERPT_MAX);
  const end = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('? '), slice.lastIndexOf('! '));
  if (end > 120) return slice.slice(0, end + 1);
  return slice.slice(0, slice.lastIndexOf(' ')).replace(/[,;:\s]+$/, '') + '…';
}

async function metaDescription(url: string): Promise<string> {
  try {
    const html = await get(url);
    const m =
      html.match(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]*content=["']([^"']+)["']/i) ??
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:name|property)=["'](?:og:)?description["']/i);
    return m ? decode(m[1]).trim() : '';
  } catch {
    return '';
  }
}

// Some feeds (Google Developers) ship items without dates; the post page usually has one.
async function pageDate(url: string): Promise<number> {
  try {
    const html = await get(url);
    const m = html.match(/"datePublished"\s*:\s*"([^"]+)"/) ?? html.match(/<meta[^>]+property=["']article:published_time["'][^>]*content=["']([^"']+)["']/i);
    return m ? Date.parse(m[1]) : NaN;
  } catch {
    return NaN;
  }
}

const MIXED = new Set(['OpenAI', 'Stripe', 'Cloudflare', 'Figma', 'Hugging Face', 'Nvidia', 'Twilio', 'Docker', 'HashiCorp', 'PlanetScale', 'Supabase', 'Sentry', 'Duolingo', 'AWS News', 'Auth0', 'Cloudera', 'Databricks', 'Elastic', 'Grafana Labs', 'Heroku', 'HubSpot', 'Okta', 'Postman', 'Red Hat', 'Salesforce', 'Stack Overflow', 'Timescale']);

const HARD_BLOCK = /\b(webinar|white ?paper|e-?book|customer stor\w*|case stud\w*|press release|we'?re hiring|now hiring|join us at|acqui(?:res?|sition)|funding round|named (?:a |the )?leader|magic quadrant|book a demo|register now|remarks|keynote|fireside chat)\b/i;
const MARKETING = /\b(announc\w*|introduc\w*|launch\w*|now available|generally available|new features?|product updates?|pricing|partners?\w*|integrat\w+ with|market\w*|industry|trends?|survey|customers?|business|growth|event|conference|summit|meetup|podcast|celebrat\w*|award\w*|roadmap)\b/i;
const TECH = /\b(how we|we (?:built|migrated|scaled|reduced|cut|designed|rewrote|shipped)|scaling|scaled|latency|throughput|p99|architecture|distributed|infrastructure|database|postgres|mysql|kafka|kubernetes|performance|optimi[sz]\w*|benchmark\w*|postmortem|outage|reliability|observability|debugging|memory|compiler|runtime|kernel|network\w*|sharding|replication|caching|migration|migrat\w*|internals|inference|training|open source|security|encryption|zero downtime|tracing|profiling|storage|failover|switchover|post-quantum|cryptography|dns|tls|quic|spark|redis|grpc|oauth|load shedding|cascading|embedding|retrieval|tokenization)\b/i;
const GENERIC = /^(how to|getting started|introduction to|a (?:beginner'?s )?guide to|top \d+|best \w+|what is|\d+ (?:things|ways|tips|reasons|steps)\b|five (?:things|ways|tips|reasons|steps)\b)|\b(tutorial|quick guide|beginner'?s guide|faq)\b/i;

function keep(feed: Feed, item: Item, raw: string, words: number): boolean {
  const title = item.title ?? '';
  const cats = (item.categories ?? []).join(' ');
  if (HARD_BLOCK.test(`${title} ${cats}`)) return false;
  if (MIXED.has(feed.company) && GENERIC.test(title) && !/^how we\b/i.test(title)) return false;
  let score = 0;
  if (MIXED.has(feed.company) && /engineering|research|architecture|infrastructure|reliability|security/i.test(`${cats} ${item.link ?? ''}`)) score += 3;
  if (MIXED.has(feed.company) && /\b(product|announcements?|company|news|events?|customers?|press|partners?)\b/i.test(cats)) score -= 4;
  if (TECH.test(title)) score += 2;
  if (/<(pre|code)[\s>]/i.test(raw)) score += 3;
  if (MARKETING.test(title)) score -= 4;
  if (GENERIC.test(title) && !/^how we\b/i.test(title)) score -= 3;
  if (words >= 800) score += 1;
  else if (words > 0 && words < 250) score -= 1;
  if (MIXED.has(feed.company)) return TECH.test(title) && score >= 3;
  return score >= -1;
}

const FAME_MIN = 20;
const HN_SEARCH = 'https://hn.algolia.com/api/v1/search';

function urlKey(url: string): string {
  try {
    const u = new URL(url);
    return (u.hostname.replace(/^(?:www|old)\./, '') + u.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function sitesOf(articles: Article[]): string[] {
  const companiesByHost = new Map<string, Set<string>>();
  const segmentsByHost = new Map<string, Set<string>>();
  const rows: { host: string; segment: string }[] = [];
  for (const a of articles) {
    let host = '';
    let segment = '';
    try {
      const u = new URL(a.url);
      host = u.hostname.replace(/^www\./, '');
      const parts = u.pathname.split('/').filter(Boolean);
      // Reddit paths are /r/<subreddit>/…; the subreddit is what names the blog.
      segment = ((parts[0] === 'r' ? parts[1] : parts[0]) ?? '').toLowerCase();
    } catch {
      continue;
    }
    const companies = companiesByHost.get(host) ?? new Set<string>();
    companies.add(a.company);
    companiesByHost.set(host, companies);
    const segments = segmentsByHost.get(host) ?? new Set<string>();
    segments.add(segment);
    segmentsByHost.set(host, segments);
    rows.push({ host, segment });
  }
  const sites = new Set<string>();
  for (const { host, segment } of rows) {
    const shared = (companiesByHost.get(host)?.size ?? 0) > 1;
    const uniform = segmentsByHost.get(host)?.size === 1;
    sites.add((shared || uniform) && segment ? `${host} ${segment}` : host);
  }
  return [...sites].sort();
}

async function hnHits(site: string, sinceUnix: number): Promise<Map<string, number>> {
  const q = new URLSearchParams({
    tags: 'story',
    restrictSearchableAttributes: 'url',
    query: site,
    numericFilters: `created_at_i>${sinceUnix},points>=${FAME_MIN}`,
    hitsPerPage: '1000',
  });
  const body = JSON.parse(await get(`${HN_SEARCH}?${q}`)) as { nbHits?: number; hits?: { url?: string; points?: number }[] };
  const hits = Array.isArray(body.hits) ? body.hits : [];
  const nbHits = typeof body.nbHits === 'number' ? body.nbHits : hits.length;
  if (nbHits > hits.length) console.log(`partial ${site} ${hits.length} of ${nbHits}`);
  const points = new Map<string, number>();
  for (const hit of hits) {
    if (!hit.url) continue;
    const n = typeof hit.points === 'number' ? hit.points : 0;
    const key = urlKey(hit.url);
    points.set(key, Math.max(points.get(key) ?? 0, n));
  }
  return points;
}

async function fame(articles: Article[]): Promise<Map<string, number>> {
  const since = Math.floor(Math.min(...articles.map((a) => Date.parse(a.date)), Date.now()) / 1000);
  const settled = await Promise.allSettled(sitesOf(articles).map(async (site) => {
    try {
      return await hnHits(site, since);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`${site} ${message}`);
    }
  }));
  const points = new Map<string, number>();
  for (const r of settled) {
    if (r.status === 'rejected') {
      const message = r.reason instanceof Error ? r.reason.message : String(r.reason);
      console.warn(`skip  fame ${message}`);
      continue;
    }
    for (const [key, n] of r.value) points.set(key, Math.max(points.get(key) ?? 0, n));
  }
  for (const [key, n] of points) if (n < FAME_MIN) points.delete(key);
  return points;
}

// Feeds only carry their latest items, so the catalog keeps every post it has ever seen.
function merge(prev: Article[], fresh: Article[], now: number): Article[] {
  const byKey = new Map(prev.map((a) => [urlKey(a.url), a]));
  for (const a of fresh) {
    const old = byKey.get(urlKey(a.url));
    byKey.set(urlKey(a.url), { ...old, ...a, excerpt: a.excerpt || old?.excerpt || '', short: a.short ?? old?.short });
  }
  return [...byKey.values()].filter((a) => {
    const t = Date.parse(a.date);
    return t >= MIN_TIME && t <= now + 86_400_000;
  });
}

async function previous(): Promise<Article[]> {
  let raw: string;
  try {
    raw = await readFile('public/articles.json', 'utf8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') return [];
    console.error(`previous catalog: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) throw new Error('not an array');
    return list;
  } catch (err) {
    console.error(`previous catalog: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

function dropMessage(prevCount: number, nextCount: number): string | null {
  if (prevCount > 0 && nextCount < prevCount * 0.9) return `refuse publish: ${nextCount} posts is more than 10% below ${prevCount}`;
  return null;
}

function rankCatalog(articles: Article[], points: Map<string, number>): Article[] {
  const ranked = articles.map((a) => {
    const n = Math.max(points.get(urlKey(a.url)) ?? 0, a.hnPoints ?? 0) || undefined;
    return {
      id: a.id,
      company: a.company,
      title: a.title,
      url: a.url,
      date: a.date,
      excerpt: a.excerpt,
      ...(a.readMins !== undefined && { readMins: a.readMins }),
      ...(n !== undefined && n >= FAME_MIN && { hnPoints: n }),
      ...(a.short && { short: a.short }),
    };
  });
  ranked.sort((a, b) => {
    const pa = a.hnPoints ?? 0;
    const pb = b.hnPoints ?? 0;
    if (pa !== pb) return pa > pb ? -1 : 1;
    if (a.date !== b.date) return a.date > b.date ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
  return ranked;
}

// Highest-ranked posts only. 100 is enough archive for one company; Shopify was a fifth of the file.
const CATALOG_CAP = 100;
const DIGEST = 'The Daily Diff';

function shapeCatalog(ranked: Article[]): Article[] {
  const n = new Map<string, number>();
  const out: Article[] = [];
  for (const a of ranked) {
    if (a.company === DIGEST) continue;
    const seen = n.get(a.company) ?? 0;
    if (seen >= CATALOG_CAP) continue;
    n.set(a.company, seen + 1);
    out.push(a);
  }
  return out;
}

function catalogOf(articles: Article[], points: Map<string, number>): Article[] {
  return shapeCatalog(rankCatalog(articles, points));
}

function slimOf(a: Article): Article {
  const tags = (a.short?.tags ?? a.tags)?.filter((tag) => TOPIC_NAMES.includes(tag));
  const { short: _short, tags: _tags, ...rest } = a;
  return tags?.length ? { ...rest, tags } : rest;
}

async function readShorts(): Promise<Map<string, NonNullable<Article['short']>>> {
  for (const path of [CHECKPOINT, 'public/shorts.json']) {
    try {
      const data = JSON.parse(await readFile(path, 'utf8')) as Record<string, NonNullable<Article['short']>>;
      return new Map(Object.entries(data));
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ENOENT') continue;
      throw err;
    }
  }
  return new Map();
}

function attach(articles: Article[], shorts: Map<string, NonNullable<Article['short']>>): Article[] {
  return articles.map((a) => {
    if (a.short) return a;
    const short = shorts.get(a.id);
    return short ? { ...a, short } : a;
  });
}

async function writeSplit(articles: Article[]) {
  const shorts: Record<string, NonNullable<Article['short']>> = {};
  for (const a of articles) if (a.short) shorts[a.id] = a.short;
  await mkdir('public/shorts', { recursive: true });
  await mkdir('data', { recursive: true });
  const existing = await readdir('public/shorts').catch(() => [] as string[]);
  await Promise.all(existing.filter((name) => name.endsWith('.json') && !shorts[name.slice(0, -'.json'.length)]).map((name) => rm(`public/shorts/${name}`)));
  await writeFile('public/articles.json', JSON.stringify(articles.map(slimOf)));
  await writeFile(CHECKPOINT, JSON.stringify(shorts));
  await rm('public/shorts.json', { force: true });
  await writeFile('public/feed.xml', atom(articles));
  const ids = Object.keys(shorts);
  for (let i = 0; i < ids.length; i += 64) {
    await Promise.all(ids.slice(i, i + 64).map((id) => writeFile(`public/shorts/${id}.json`, JSON.stringify(shorts[id]))));
  }
}

function xml(s: string): string {
  return s.replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function atom(articles: Article[]): string {
  const newest = [...articles].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, FEED_SIZE);
  const entries = newest.map((a) => `<entry><title>${xml(a.title)}</title><link href="${xml(a.url)}"/><id>${xml(a.url)}</id><updated>${a.date}</updated><author><name>${xml(a.company)}</name></author>${a.excerpt ? `<summary>${xml(a.excerpt)}</summary>` : ''}</entry>`);
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<title>Eng Shorts</title>
<subtitle>Engineering blog posts from top companies, without the marketing.</subtitle>
<id>urn:eng-shorts</id>
<link rel="self" href="feed.xml"/>
<updated>${newest[0]?.date ?? new Date(0).toISOString()}</updated>
${entries.join('\n')}
</feed>
`;
}

// Anthropic's engineering page has no feed; post titles and dates are embedded as JSON in the Next.js payload.
async function collectAnthropic(feed: Feed): Promise<Article[]> {
  const html = (await get(feed.url)).replace(/\\"/g, '"');
  const paths = new Set([...html.matchAll(/href="(\/(?:research|engineering)\/(?!team\/)[a-z0-9-]+)"/gi)].map((m) => m[1]));
  const out: Article[] = [];
  for (const path of paths) {
    const at = html.indexOf(`"current":"${path.split('/').pop()}"},"title":"`);
    if (at < 0) continue;
    const date = [...html.slice(Math.max(0, at - 600), at).matchAll(/"publishedOn":"(\d{4}-\d{2}-\d{2})"/g)].pop()?.[1];
    const after = html.slice(at, at + 1500);
    const title = after.match(/"title":"((?:[^"\\]|\\.)*)"/)?.[1];
    const summary = after.match(/"summary":"((?:[^"\\]|\\.)*)"/)?.[1] ?? '';
    const time = Date.parse(date ?? '');
    if (!title || !time || HARD_BLOCK.test(title)) continue;
    const url = new URL(path, feed.url).href;
    out.push({ id: createHash('sha1').update(url).digest('hex').slice(0, 10), company: feed.company, title: decode(title).trim(), url, date: new Date(time).toISOString(), excerpt: excerptOf(decode(summary.replace(/\\n/g, ' '))) });
  }
  return out;
}

async function collect(feed: Feed): Promise<Article[]> {
  if (feed.company === 'Anthropic') return collectAnthropic(feed);
  const parsed = await parser.parseString(await get(feed.url));
  const out: Article[] = [];
  let dropped = 0;
  for (const item of parsed.items) {
    if (!item.link || !item.title) continue;
    const raw = item['content:encoded'] ?? item.content ?? '';
    const full = toText(raw);
    const words = full ? full.split(' ').length : 0;
    if (!keep(feed, item, raw, words)) { dropped++; continue; }
    const time = Date.parse(item.isoDate ?? item.pubDate ?? '') || await pageDate(item.link);
    if (!time) continue;
    const summary = proseFrom(item.content ?? item.summary ?? item['content:encoded'] ?? '') || toText(item.contentSnippet ?? '') || full;
    fullByUrl.set(urlKey(item.link), full);
    out.push({
      id: createHash('sha1').update(item.link).digest('hex').slice(0, 10),
      company: feed.company,
      title: toText(item.title),
      url: item.link,
      date: new Date(time).toISOString(),
      excerpt: excerptOf(summary),
      ...(words > 300 && { readMins: Math.max(1, Math.round(words / 230)) }),
    });
  }
  if (dropped) console.log(`drop  ${feed.company.padEnd(16)} ${dropped} non-technical`);
  return out;
}

function wordCount(text: string): number {
  const t = text.trim();
  return t ? t.split(/\s+/).length : 0;
}

function needsShort(a: Article): boolean {
  if (a.short?.thin && (a.short.tries ?? 0) >= 3) return false;
  return !a.short || a.short.v < PROMPT_V || !!a.short.thin;
}

function shortRank(a: Article): number {
  if (a.short?.thin && a.short.v === 1) return 0;
  if (!a.short) return 1;
  if (a.short.v < PROMPT_V) return 2;
  if (a.short.thin) return 3;
  return 4;
}

function shortOrder(a: Article, b: Article): number {
  return shortRank(a) - shortRank(b) || (a.date < b.date ? 1 : a.date > b.date ? -1 : a.id < b.id ? -1 : 1);
}

function numbersIn(text: string): Set<string> {
  return new Set([...text.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => m[0].replace(/,/g, '')));
}

type ParsedShort = {
  tldr: string[];
  idea: string;
  topicTags: string[];
  wowNumber: string;
  verdict: { choice: string; tradeoff: string; counterArgument: string };
  steal: string;
  plain: string;
};

function lineOf(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const text = v.trim();
  const n = wordCount(text);
  return n > 0 && n <= max ? text : null;
}

function parseShort(out: unknown, source: string): ParsedShort | null {
  if (typeof out !== 'object' || out === null) return null;
  const o = out as { tldr?: unknown; idea?: unknown; topicTags?: unknown; wowNumber?: unknown; verdict?: unknown; steal?: unknown; plain?: unknown };
  if (!Array.isArray(o.tldr) || o.tldr.length !== 3 || o.tldr.some((b) => typeof b !== 'string')) return null;
  const tldr = o.tldr.map((b) => b.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim());
  if (tldr.some((b) => wordCount(b) > 15)) return null;
  const idea = lineOf(o.idea, 30);
  if (!idea) return null;
  if (!Array.isArray(o.topicTags) || o.topicTags.some((t) => typeof t !== 'string' || !TOPIC_NAMES.includes(t))) return null;
  const wowNumber = typeof o.wowNumber === 'string' ? o.wowNumber.trim() : null;
  if (wowNumber === null || wordCount(wowNumber) > 8) return null;
  const verdictIn = o.verdict as { choice?: unknown; tradeoff?: unknown; counterArgument?: unknown } | null;
  const choice = lineOf(verdictIn?.choice, 20);
  const tradeoff = lineOf(verdictIn?.tradeoff, 20);
  const counterArgument = lineOf(verdictIn?.counterArgument, 20);
  if (!choice || !tradeoff || !counterArgument) return null;
  const steal = lineOf(o.steal, 20);
  if (!steal || !/^Steal this: .+ for .+/i.test(steal)) return null;
  const plain = lineOf(o.plain, 80);
  if (!plain) return null;
  const have = numbersIn(source);
  const said = `${tldr.join(' ')} ${idea} ${o.topicTags.join(' ')} ${wowNumber} ${choice} ${tradeoff} ${counterArgument} ${steal} ${plain}`;
  for (const n of numbersIn(said)) if (!have.has(n)) return null;
  return { tldr, idea, topicTags: o.topicTags, wowNumber, verdict: { choice, tradeoff, counterArgument }, steal, plain };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const shortStarts: number[] = [];
let shortGate: Promise<void> = Promise.resolve();

function takeShortSlot(): Promise<void> {
  const run = shortGate.then(async () => {
    for (;;) {
      const now = Date.now();
      while (shortStarts.length && now - shortStarts[0] >= 60_000) shortStarts.shift();
      if (shortStarts.length < 10) {
        shortStarts.push(Date.now());
        return;
      }
      await sleep(60_000 - (now - shortStarts[0]) + 25);
    }
  });
  shortGate = run.then(() => {}, () => {});
  return run;
}

async function coolShorts(ms: number) {
  const run = shortGate.then(() => sleep(ms));
  shortGate = run.then(() => {}, () => {});
  await run;
}

function retryDelay(res: Response, attempt: number): number {
  const secs = Number(res.headers.get('retry-after'));
  if (Number.isFinite(secs) && secs >= 0) return Math.min(120_000, secs * 1000);
  return Math.min(60_000, 5_000 * 2 ** attempt);
}

async function gemini(prompt: string): Promise<unknown> {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('no key');
  for (let attempt = 0; attempt < 4; attempt++) {
    await takeShortSlot();
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              tldr: { type: 'ARRAY', minItems: 3, maxItems: 3, items: { type: 'STRING' } },
              idea: { type: 'STRING' },
              wowNumber: { type: 'STRING' },
              verdict: {
                type: 'OBJECT',
                properties: {
                  choice: { type: 'STRING' },
                  tradeoff: { type: 'STRING' },
                  counterArgument: { type: 'STRING' },
                },
                required: ['choice', 'tradeoff', 'counterArgument'],
              },
              steal: { type: 'STRING' },
              plain: { type: 'STRING' },
              topicTags: { type: 'ARRAY', items: { type: 'STRING', enum: TOPIC_NAMES } },
            },
            required: ['tldr', 'idea', 'wowNumber', 'verdict', 'steal', 'plain', 'topicTags'],
          },
          thinkingConfig: { thinkingLevel: 'MINIMAL', includeThoughts: false },
        },
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 429) {
      await coolShorts(retryDelay(res, attempt));
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 180)}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const text = (body.candidates?.[0]?.content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join('');
    if (!text) throw new Error('empty response');
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*|```$/g, ''));
  }
  throw new Error('HTTP 429');
}

function shortPrompt(a: Article, text: string): string {
  const existing = (a.tags ?? a.short?.tags)?.filter((tag) => TOPIC_NAMES.includes(tag)) ?? [];
  const tags = existing.length ? `topicTags must be exactly: ${existing.join(', ')}.` : `topicTags must come only from: ${TOPIC_NAMES.join(', ')}.`;
  return `Write for a working engineer who might ship this. No analogies, no "imagine", no vague praise.

idea: one sentence, the design point.
tldr: exactly 3 bullets, each at most 15 words, in order. Keep the source's numbers, system names, and design choices.
wowNumber: the single most striking number in the post, with its unit if the text has one. Use "" if the post has no striking number.
verdict.choice, verdict.tradeoff, verdict.counterArgument: one line each. choice is what they picked, tradeoff is what it cost, counterArgument is the strongest reason a reader might disagree.
steal: one line, exactly "Steal this: <pattern> for <situation>".
plain: the same post in everyday words, at most 80 words. This is the simple version, not the engineer version.
${tags}
Only use numbers and names that appear in the text. No marketing language.

${a.title}

${text}`;
}

async function shortSource(a: Article): Promise<{ text: string; thin: boolean }> {
  const fed = fullByUrl.get(urlKey(a.url)) ?? '';
  let text = wordCount(fed) > 300 ? fed : '';
  if (!text) {
    try {
      text = proseFrom(await get(a.url));
    } catch (err) {
      console.warn(`short fetch ${a.id} ${err instanceof Error ? err.message : err}`);
      text = '';
    }
  }
  if (wordCount(text) < 150) return { text: `${a.title}\n\n${a.excerpt}`, thin: true };
  return { text: text.slice(0, SHORT_CHARS), thin: false };
}

async function writeShort(a: Article) {
  try {
    const { text, thin } = await shortSource(a);
    const parsed = parseShort(await gemini(shortPrompt(a, text)), `${a.title}\n\n${text}`);
    if (!parsed) {
      console.warn(`short invalid ${a.id}`);
      return;
    }
    const existing = (a.tags ?? a.short?.tags)?.filter((tag) => TOPIC_NAMES.includes(tag));
    const topicTags = existing?.length ? existing : parsed.topicTags;
    a.short = {
      tldr: parsed.tldr,
      idea: parsed.idea,
      tags: topicTags,
      topicTags,
      ...(parsed.wowNumber && { wowNumber: parsed.wowNumber }),
      verdict: parsed.verdict,
      steal: parsed.steal,
      plain: parsed.plain,
      model: MODEL,
      v: PROMPT_V,
      ...(thin && { thin: true, tries: (a.short?.tries ?? 0) + 1 }),
    };
    console.log(`short ok ${a.company} — ${a.title}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`short fail ${a.id} ${message.replace(/AIza[\w-]+|AQ\.[\w-]+/g, '***')}`);
  }
}

async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

async function addShorts(articles: Article[]) {
  if (!process.env.GEMINI_API_KEY) {
    console.log('no GEMINI_API_KEY, skip shorts');
    return;
  }
  const raw = Number(process.env.MAX_SHORTS ?? 400);
  const cap = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 400;
  const todo = articles.filter(needsShort).sort(shortOrder).slice(0, cap);
  console.log(`shorts ${todo.length}`);
  try {
    await eachLimited(todo, SHORT_CONCURRENCY, writeShort);
  } catch (err) {
    console.warn(`shorts stopped ${err instanceof Error ? err.message : err}`);
  }
}

function sameShorts(prev: Article[], next: Article[]): boolean {
  if (prev.length !== next.length) return false;
  const byId = new Map(prev.map((a) => [a.id, JSON.stringify(a.short ?? null)]));
  if (byId.size !== prev.length) return false;
  return next.every((a) => byId.get(a.id) === JSON.stringify(a.short ?? null));
}

async function setChanged(changed: boolean) {
  const file = process.env.GITHUB_OUTPUT;
  if (file) await appendFile(file, `changed=${changed}\n`);
}

if (process.argv.includes('--check')) {
  const draft = (id: string, company: string, url: string, date: string): Article => ({ id, company, title: id, url, date, excerpt: '' });
  const famous = draft('b', 'Acme', 'https://example.com/famous', '2026-01-01T00:00:00.000Z');
  const low = draft('c', 'Acme', 'https://example.com/low', '2026-06-01T00:00:00.000Z');
  const miss = draft('a', 'Acme', 'https://example.com/miss', '2026-03-01T00:00:00.000Z');
  const points = new Map<string, number>([
    [urlKey(famous.url), 1275],
    [urlKey(low.url), 10],
  ]);
  const batch = [low, miss, famous];
  const ranked = rankCatalog(batch, points);
  if (ranked[0]?.id !== 'b' || ranked[0].hnPoints !== 1275) throw new Error('1275 points leads');
  if (!ranked.some((a) => a.id === 'a' && a.hnPoints === undefined)) throw new Error('miss stays without hnPoints');
  const lowAt = ranked.findIndex((a) => a.id === 'c');
  if (lowAt <= 0 || ranked[lowAt]?.hnPoints !== undefined) throw new Error('10 points stays under the floor');

  const sites = sitesOf([
    draft('r1', 'Reddit', 'https://www.reddit.com/r/RedditEng/comments/1/a/', '2026-01-01T00:00:00.000Z'),
    draft('r2', 'Reddit', 'https://www.reddit.com/r/RedditEng/comments/2/b/', '2026-01-01T00:00:00.000Z'),
    draft('c1', 'Wide', 'https://wide.example/one', '2026-01-01T00:00:00.000Z'),
    draft('c2', 'Wide', 'https://wide.example/two', '2026-01-01T00:00:00.000Z'),
  ]);
  if (sites.join() !== 'reddit.com redditeng,wide.example') throw new Error('sites ' + sites.join());
  if (urlKey('https://old.reddit.com/r/RedditEng/comments/1/a/') !== urlKey('https://www.reddit.com/r/RedditEng/comments/1/a')) throw new Error('old.reddit matches www.reddit');

  const feedXml = atom([
    { ...draft('x1', 'A&B', 'https://e.example/a?x=1&y=2', '2026-01-01T00:00:00.000Z'), title: '<Fast> & "safe"' },
    draft('x2', 'Newer', 'https://e.example/b', '2026-02-01T00:00:00.000Z'),
  ]);
  if (!feedXml.includes('<title>&#60;Fast&#62; &#38; &#34;safe&#34;</title>') || !feedXml.includes('href="https://e.example/a?x=1&#38;y=2"') || !feedXml.includes('<name>A&#38;B</name>')) throw new Error('atom escapes text and urls');
  if (feedXml.indexOf('e.example/b') > feedXml.indexOf('e.example/a') || !feedXml.includes('<updated>2026-02-01T00:00:00.000Z</updated>\n<entry>')) throw new Error('atom is newest first');

  const now = Date.parse('2026-07-01T00:00:00.000Z');
  const gone = { ...draft('gone', 'Wide', 'https://wide.example/gone', '2026-01-01T00:00:00.000Z'), excerpt: 'kept', hnPoints: 300 };
  const placeholder = draft('ph', 'Wide', 'https://wide.example/ph', '2001-01-01T00:00:00.000Z');
  const future = draft('fut', 'Wide', 'https://wide.example/fut', '2027-01-01T00:00:00.000Z');
  const updated = { ...draft('gone', 'Wide', 'https://www.wide.example/gone/', '2026-01-01T00:00:00.000Z'), title: 'new title' };
  const many = Array.from({ length: 20 }, (_, i) => draft(`w${i}`, 'Wide', `https://wide.example/w${i}`, '2026-03-01T00:00:00.000Z'));
  const merged = catalogOf(merge([gone, placeholder], [future, ...many], now), new Map());
  if (!merged.some((a) => a.id === 'gone' && a.hnPoints === 300)) throw new Error('a post that left the feed stays with its points');
  if (merged.some((a) => a.id === 'ph' || a.id === 'fut')) throw new Error('placeholder and future dates drop');
  if (merged.length !== 21) throw new Error('merge dropped a post');
  if (merge([draft('vin', 'Wide', 'https://wide.example/vin', '2006-06-01T00:00:00.000Z')], [], now).length !== 1) throw new Error('2006 post dropped');
  const refreshed = merge([gone], [updated], now);
  if (refreshed.length !== 1 || refreshed[0].title !== 'new title' || refreshed[0].excerpt !== 'kept') throw new Error('fresh fields win, old excerpt fills a blank');
  const kept = { tldr: ['a', 'b', 'c', 'd', 'e'], idea: 'i', tags: ['ai'], model: 'm', v: PROMPT_V };
  const carried = merge([{ ...gone, short: kept }], [updated], now);
  if (carried[0]?.short?.idea !== 'i') throw new Error('merge dropped short');
  const rankedShort = rankCatalog([{ ...famous, short: kept }], points);
  if (rankedShort[0]?.short?.v !== PROMPT_V) throw new Error('rank dropped short');

  const again = rankCatalog(batch, points);
  if (ranked.map((a) => a.id).join() !== again.map((a) => a.id).join()) throw new Error('same ids on a second call');

  const sameDay = '2026-04-01T00:00:00.000Z';
  const tieM = draft('m', 'Tie', 'https://tie.example/m', sameDay);
  const tieD = draft('d', 'Tie', 'https://tie.example/d', sameDay);
  const tied = rankCatalog([tieM, tieD], new Map([[urlKey(tieM.url), 40], [urlKey(tieD.url), 40]]));
  if (tied[0]?.id !== 'd' || tied[1]?.id !== 'm') throw new Error('equal points and dates order by id');

  if (dropMessage(1500, 750) !== 'refuse publish: 750 posts is more than 10% below 1500') throw new Error('50% drop was allowed');
  if (dropMessage(1000, 900) !== null) throw new Error('exactly 10% below was refused');
  if (dropMessage(1000, 899) === null) throw new Error('more than 10% below was allowed');

  const source = 'The fleet grew to 40 nodes and cut p99 from 120 ms to 30 ms.';
  const good = {
    tldr: ['Grew the fleet to 40 nodes.', 'Cut p99 from 120 ms to 30 ms.', 'Shipped one region first.'],
    idea: 'A smaller fleet change cut p99 to 30 ms.',
    topicTags: ['infra', 'performance'],
    wowNumber: '30 ms',
    verdict: { choice: 'Ship in one region first.', tradeoff: 'The other regions waited.', counterArgument: 'A flag would have been safer.' },
    steal: 'Steal this: one-region rollout for a p99 cut.',
    plain: 'They grew the fleet to 40 nodes and cut the slow requests from 120 ms to 30 ms.',
  };
  if (!parseShort(good, source)) throw new Error('valid short rejected');
  if (parseShort({ ...good, topicTags: ['nope'] }, source)) throw new Error('bad tag accepted');
  if (parseShort({ ...good, tldr: ['only one'] }, source)) throw new Error('wrong bullet count accepted');
  if (parseShort({ ...good, idea: 'It handled 999 requests.' }, source)) throw new Error('invented number accepted');
  if (parseShort({ ...good, wowNumber: '999 nodes' }, source)) throw new Error('invented wow number accepted');
  if (parseShort({ ...good, verdict: { ...good.verdict, tradeoff: 'It cost 999 nodes.' } }, source)) throw new Error('invented verdict number accepted');
  if (parseShort({ ...good, plain: 'They cut it to 999 ms.' }, source)) throw new Error('invented plain number accepted');
  if (parseShort({ ...good, steal: 'Copy the rollout for a p99 cut.' }, source)) throw new Error('steal without the prefix accepted');
  const tooLong = Array.from({ length: 16 }, () => 'word').join(' ');
  if (parseShort({ ...good, tldr: [tooLong, 'b', 'c'] }, source)) throw new Error('16-word bullet accepted');
  const edge = Array.from({ length: 15 }, () => 'word').join(' ');
  if (!parseShort({ ...good, tldr: [edge, 'b', 'c'] }, source)) throw new Error('15-word bullet rejected');

  const post = draft('n', 'Acme', 'https://e.example/n', '2026-01-01T00:00:00.000Z');
  if (!needsShort(post)) throw new Error('missing short skipped');
  if (needsShort({ ...post, short: { ...kept, thin: true, tries: 3 } })) throw new Error('thin cap ignored');
  if (!needsShort({ ...post, short: { ...kept, thin: true, tries: 2 } })) throw new Error('thin short not retried');
  if (!needsShort({ ...post, short: { ...kept, v: PROMPT_V - 1 } })) throw new Error('old short kept');
  if (needsShort({ ...post, short: kept })) throw new Error('current short regenerated');
  const thinFirst = [
    { ...post, id: 'old', short: { ...kept, v: 1 } },
    { ...post, id: 'new' },
    { ...post, id: 'thin', short: { ...kept, v: 1, thin: true } },
  ].sort(shortOrder);
  if (thinFirst.map((a) => a.id).join() !== 'thin,new,old') throw new Error('thin v1 was not first');
  if (!sameShorts([post], [{ ...post }])) throw new Error('unchanged catalog looks changed');
  if (sameShorts([post], [{ ...post, short: kept }])) throw new Error('new short looks unchanged');

  if (excerptOf('x'.repeat(59)) !== '') throw new Error('short excerpt kept');
  const sixty = 'x'.repeat(60);
  if (excerptOf(sixty) !== sixty) throw new Error('60-char excerpt dropped');
  if (excerptOf(`${sixty} The post Hello appeared first on Example.`) !== sixty) throw new Error('wordpress footer kept');
  if (excerptOf(`${sixty} Continue reading the story`) !== sixty) throw new Error('continue reading kept');
  const sentence = 'We cut tail latency in half. ';
  const cutAt = excerptOf(sentence.repeat(12));
  const wantCut = sentence.repeat(8) + 'We cut tail latency in half.';
  if (cutAt !== wantCut) throw new Error('long excerpt ' + cutAt);
  const ellipsis = excerptOf(Array.from({ length: 80 }, () => 'latency').join(' '));
  if (!ellipsis.endsWith('…') || ellipsis.includes('  ')) throw new Error('ellipsis cut ' + ellipsis);
  if (decode('A &amp; B &#60;tag&#62; &#x22;q&#x22;') !== 'A & B <tag> "q"') throw new Error('decode');
  if (toText('<style>x</style><p>Hello&nbsp;<b>there</b></p><script>nope</script>') !== 'Hello there') throw new Error('toText');

  const piled = Array.from({ length: CATALOG_CAP + 2 }, (_, i) => draft(`p${String(i).padStart(3, '0')}`, 'Shopify', `https://shop.example/${i}`, new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString()));
  const shaped = catalogOf(piled, new Map());
  if (shaped.length !== CATALOG_CAP) throw new Error('cap ' + shaped.length);
  if (shaped[0]?.id !== piled[piled.length - 1]?.id) throw new Error('cap did not keep the newest');
  if (shaped.some((a) => a.id === piled[0]?.id || a.id === piled[1]?.id)) throw new Error('cap kept the oldest');
  const digest = { ...draft('dig', DIGEST, 'https://tdd.cat/x', '2026-06-15T00:00:00.000Z'), hnPoints: 5000 };
  const withDigest = catalogOf([digest, piled[piled.length - 1]], new Map());
  if (withDigest.some((a) => a.company === DIGEST)) throw new Error('digest stayed');
  if (withDigest.length !== 1) throw new Error('digest drop removed the other post');
  const slim = slimOf({ ...post, short: kept, tags: ['nope'] });
  if ('short' in slim || slim.tags?.join() !== 'ai') throw new Error('slim index kept the short or dropped tags');
  const tagged = slimOf({ ...draft('tag', 'Acme', 'https://e.example/tag', '2026-01-01T00:00:00.000Z'), tags: ['databases'] });
  if (tagged.tags?.join() !== 'databases' || 'short' in tagged) throw new Error('slim index dropped tags');
  let seed = 1;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let trial = 0; trial < 20; trial++) {
    const posts: Article[] = [];
    for (let c = 0; c < 6; c++) {
      const n = rand() % 200;
      for (let i = 0; i < n; i++) posts.push(draft(`t${trial}-${c}-${i}`, c === 0 ? DIGEST : `Co${c}`, `https://ex.example/${trial}/${c}/${i}`, '2026-01-01T00:00:00.000Z'));
    }
    const out = catalogOf(posts, new Map());
    const counts = new Map<string, number>();
    for (const a of out) {
      if (a.company === DIGEST) throw new Error(`digest survived trial ${trial}`);
      const next = (counts.get(a.company) ?? 0) + 1;
      if (next > CATALOG_CAP) throw new Error(`cap trial ${trial} ${a.company} ${next}`);
      counts.set(a.company, next);
    }
  }
  const fat = [...piled, digest];
  const keptCount = catalogOf(merge(fat, [], now), new Map()).length;
  if (keptCount !== CATALOG_CAP) throw new Error('shaped baseline ' + keptCount);
  if (dropMessage(keptCount, CATALOG_CAP) !== null) throw new Error('shaped catalog looks like data loss');
  const huge = Array.from({ length: CATALOG_CAP + 40 }, (_, i) => draft(`h${i}`, 'Shopify', `https://shop.example/h${i}`, '2026-03-01T00:00:00.000Z'));
  const shapedHuge = catalogOf(huge, new Map()).length;
  if (dropMessage(huge.length, shapedHuge) === null) throw new Error('raw count hid the shrink');
  if (dropMessage(shapedHuge, shapedHuge) !== null) throw new Error('shaped catalog looks like data loss');
  if (CHECKPOINT !== 'data/shorts.json') throw new Error('checkpoint would ship with the site');

  process.exit(0);
}

if (process.argv.includes('--reshape')) {
  const stored = attach(await previous(), await readShorts());
  const articles = catalogOf(merge(stored, [], Date.now()), new Map());
  await writeSplit(articles);
  console.log(`reshaped ${stored.length} -> ${articles.length}`);
  process.exit(0);
}

const prev = attach(await previous(), await readShorts());
const missingShorts = prev.filter((a) => a.tags?.length && !a.short).length;
if (missingShorts > 0) {
  console.error(`refuse publish: ${missingShorts} posts have tags but no short; shorts.json did not load`);
  process.exit(1);
}
const feeds: Feed[] = JSON.parse(await readFile('feeds.json', 'utf8'));
const results = await Promise.allSettled(feeds.map(collect));

const seen = new Set<string>();
const fresh: Article[] = [];
results.forEach((r, i) => {
  if (r.status === 'rejected') {
    console.log(`::warning::skip  ${feeds[i].company} ${r.reason?.message ?? r.reason}`);
    return;
  }
  if (r.value.length === 0) console.log(`::warning::empty ${feeds[i].company} kept 0 posts`);
  else console.log(`ok    ${feeds[i].company.padEnd(16)} ${r.value.length}`);
  for (const a of r.value) {
    const key = urlKey(a.url);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(a);
  }
});

const points = await fame(fresh);
const articles = catalogOf(merge(prev, fresh, Date.now()), points);

const missing = articles.filter((a) => !a.excerpt && seen.has(urlKey(a.url)));
for (let i = 0; i < missing.length; i += 8) {
  await Promise.all(missing.slice(i, i + 8).map(async (a) => (a.excerpt = excerptOf(await metaDescription(a.url)))));
}

const counts = new Map<string, number>();
for (const a of articles) counts.set(a.excerpt, (counts.get(a.excerpt) ?? 0) + 1);
for (const a of articles) if ((counts.get(a.excerpt) ?? 0) > 2) a.excerpt = '';

const drop = dropMessage(catalogOf(merge(prev, [], Date.now()), new Map()).length, articles.length);
if (drop) {
  console.error(drop);
  process.exit(1);
}

await addShorts(articles);

if (prev.length > 0 && sameShorts(prev, articles)) {
  await setChanged(false);
  console.log(`\nunchanged ${articles.length} articles, skip publish`);
} else {
  await writeSplit(articles);
  await setChanged(true);
  console.log(`\nwrote ${articles.length} articles to public/articles.json (${prev.length} before, ${fresh.length} from feeds)`);
}
