import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { Article } from '../src/types';
import { hueOf } from '../src/rank';

const IMAGE = 'og3';

function wrapLines(text: string, width: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (line && next.length > width) {
      lines.push(line);
      if (lines.length === maxLines) break;
      line = word;
    } else line = next;
  }
  if (lines.length === maxLines) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/[,:;]$/, '') + '…';
    return lines;
  }
  if (line) lines.push(line);
  return lines;
}

function xml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function stampOf(company: string, idea: string, wow: string, hue: number): string {
  return createHash('sha1').update(`${IMAGE}\n${company}\n${idea}\n${wow}\n${hue}`).digest('hex');
}

function appHref(id: string): string {
  return `../../?post=${encodeURIComponent(id)}`;
}

function hex(h: number, s: number, l: number): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l / 100 - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
    return Math.round(255 * c).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

function clip(s: string, max: number): string {
  const t = s.trim();
  return t.length <= max ? t : t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
}

type Face = { idea: string; bullets: string[]; wow: string; steal: string; verdict: string[] };

function faceOf(a: Article, short: Article['short']): Face {
  return {
    idea: short?.idea?.trim() || a.excerpt,
    bullets: short?.tldr ?? [],
    wow: short?.wowNumber?.trim() || '',
    steal: short?.steal?.trim() || '',
    verdict: short?.verdict ? [short.verdict.choice, short.verdict.tradeoff, short.verdict.counterArgument] : [],
  };
}

function pageHtml(site: string, a: Article, face: Face): string {
  const desc = clip(face.idea || a.title, 200);
  const image = `${site}/p/${a.id}/og.png`;
  const bullets = face.bullets.map((line) => `<li>${xml(line)}</li>`).join('');
  const verdict = face.verdict.map((line) => `<p>${xml(line)}</p>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${xml(a.title)}</title>
<meta name="description" content="${xml(desc)}">
<meta property="og:title" content="${xml(a.title)}">
<meta property="og:description" content="${xml(desc)}">
<meta property="og:image" content="${xml(image)}">
<meta property="og:type" content="article">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${xml(a.title)}">
<meta name="twitter:description" content="${xml(desc)}">
<meta name="twitter:image" content="${xml(image)}">
<style>
  body { margin: 0; font: 1.05rem/1.5 system-ui, sans-serif; background: #0c0c0d; color: #f4f4f5; }
  main { max-width: 40rem; margin: 0 auto; padding: 2rem 1.25rem 3rem; }
  .company { color: hsl(${hueOf(a.company)} 80% 70%); font-weight: 700; }
  h1 { font-size: clamp(1.6rem, 5vw, 2.4rem); line-height: 1.15; }
  a { color: #fb923c; }
  li { margin: 0.4rem 0; }
</style>
</head>
<body>
<main>
<p class="company">${xml(a.company)}</p>
<h1>${xml(a.title)}</h1>
${face.idea ? `<p>${xml(face.idea)}</p>` : ''}
${bullets ? `<ul>${bullets}</ul>` : ''}
${face.wow ? `<p><strong>${xml(face.wow)}</strong></p>` : ''}
${face.steal ? `<p>${xml(face.steal)}</p>` : ''}
${verdict}
<p><a href="${appHref(a.id)}">Open in Eng Shorts</a></p>
<p><a href="${xml(a.url)}">Read the full post</a></p>
</main>
</body>
</html>
`;
}

if (process.argv.includes('--check')) {
  if (xml(`A & B <"c">`) !== 'A &amp; B &lt;&quot;c&quot;&gt;') throw new Error('page escape');
  if (appHref('abc') !== '../../?post=abc') throw new Error('app link');
  const hue = hueOf('Netflix');
  if (hue !== hueOf('Netflix') || hue < 0 || hue > 359) throw new Error('hue');
  if (wrapLines('one two three four', 8, 2).join('|') !== 'one two|three…') throw new Error('wrap');
  if (stampOf('A', 'idea', '10 ms', hue) !== stampOf('A', 'idea', '10 ms', hue)) throw new Error('stamp drifted');
  if (stampOf('A', 'idea', '10 ms', hue) === stampOf('A', 'other', '10 ms', hue)) throw new Error('stamp ignored the idea');
  const html = pageHtml('https://eng.example/repo', { id: 'abc', company: 'A&B', title: 'Fast <cut>', url: 'https://ex.example/a?x=1&y=2', date: '2026-01-01', excerpt: 'From 40 to 30.' }, { idea: 'Cut p99 to 30 ms.', bullets: ['One region first.'], wow: '30 ms', steal: 'Steal this: a flag for a rollout.', verdict: [] });
  if (!html.includes('property="og:image" content="https://eng.example/repo/p/abc/og.png"')) throw new Error('og image');
  if (!html.includes('name="twitter:card" content="summary_large_image"')) throw new Error('twitter card');
  if (!html.includes('A&amp;B') || !html.includes('Fast &lt;cut&gt;') || !html.includes('href="../../?post=abc"')) throw new Error('page body');
  if (!html.includes('https://ex.example/a?x=1&amp;y=2')) throw new Error('source link');
  process.exit(0);
}

const site = (process.env.SITE_URL || '').replace(/\/$/, '');
if (!site) {
  console.error('SITE_URL is required');
  process.exit(1);
}

const articles = JSON.parse(await readFile('public/articles.json', 'utf8')) as Article[];

async function font(): Promise<Buffer> {
  for (const path of ['C:\\Windows\\Fonts\\arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf']) {
    try { return await readFile(path); } catch { /* next font */ }
  }
  throw new Error('no font for preview images');
}

async function shortOf(id: string): Promise<Article['short']> {
  try { return JSON.parse(await readFile(`public/shorts/${id}.json`, 'utf8')) as Article['short']; } catch { return undefined; }
}

async function fresh(id: string, stamp: string): Promise<boolean> {
  try {
    const [prev, info] = await Promise.all([readFile(`public/p/${id}/stamp.txt`, 'utf8'), stat(`public/p/${id}/og.png`)]);
    return prev === stamp && info.size > 0;
  } catch {
    return false;
  }
}

type Node = { type: string; props: { style?: Record<string, string | number>; children?: unknown } };

function node(type: string, style: Record<string, string | number>, children: unknown): Node {
  return { type, props: { style, children } };
}

const fontData = await font();
const { default: satori } = await import('satori');
const { Resvg } = await import('@resvg/resvg-js');
let drawn = 0;
let skipped = 0;

async function image(a: Article, face: Face, stamp: string) {
  if (await fresh(a.id, stamp)) { skipped++; return; }
  await writeFile('data/og-current.txt', a.id);
  const hue = hueOf(a.company);
  const bg = hex(hue, 42, 16);
  const accent = hex(hue, 80, 68);
  const svg = await satori(
    node('div', { width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', background: bg, color: '#f4f4f5', padding: '64px', fontFamily: 'Sans' }, [
      node('div', { display: 'flex', fontSize: 28, fontWeight: 700, color: accent }, a.company),
      node('div', { display: 'flex', flexDirection: 'column' }, [
        ...wrapLines(clip(face.idea || a.title, 180), 32, 4).map((line) => node('div', { display: 'flex', fontSize: 42 }, line)),
        ...(face.wow ? [node('div', { display: 'flex', marginTop: 28, fontSize: 34, color: accent }, face.wow)] : []),
      ]),
      node('div', { display: 'flex', fontSize: 26, color: '#d4d4d8' }, new URL(site).host),
    ]),
    { width: 1200, height: 630, fonts: [{ name: 'Sans', data: fontData, weight: 400, style: 'normal' }, { name: 'Sans', data: fontData, weight: 700, style: 'normal' }] },
  );
  try {
    const rendered = new Resvg(svg).render();
    const png = rendered.asPng();
    await writeFile(`public/p/${a.id}/og.png`, png);
    await writeFile(`public/p/${a.id}/stamp.txt`, stamp);
    drawn++;
  } catch (err) {
    console.warn(`image ${a.id} ${err instanceof Error ? err.message : err}`);
  }
}

await mkdir('public/p', { recursive: true });
const host = new URL(site).host;
let next = 0;
const jobs = articles.map((a) => async () => {
  const short = await shortOf(a.id);
  const face = faceOf(a, short);
  const dir = `public/p/${a.id}`;
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/index.html`, pageHtml(site, a, face));
  await image(a, face, stampOf(a.company, face.idea, face.wow, hueOf(a.company)));
});
const worker = async () => {
  for (;;) {
    const i = next++;
    if (i >= jobs.length) return;
    await jobs[i]();
    if ((i + 1) % 100 === 0) console.log(`pages ${i + 1}/${jobs.length}`);
  }
};
await Promise.all(Array.from({ length: 1 }, worker));

const keep = new Set(articles.map((a) => a.id));
for (const name of await readdir('public/p')) {
  if (!keep.has(name)) await rm(`public/p/${name}`, { recursive: true, force: true });
}
const urls = [`${site}/`, ...articles.map((a) => `${site}/p/${a.id}/`)];
const body = urls.map((loc) => `<url><loc>${xml(loc)}</loc></url>`).join('\n');
await writeFile('public/sitemap.xml', `<?xml version="1.0" encoding="utf-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`);
await rm('data/og-current.txt', { force: true });
console.log(`pages ${articles.length} images ${drawn} skipped ${skipped} host ${host}`);
