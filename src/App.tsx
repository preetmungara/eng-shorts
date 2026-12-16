import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { LESS, OPEN, TOPIC_NAMES, hueOf, inDefaultFeed, learn, mergeSync, parsePrefs, parseTaste, rankFeed, signalOf, topicsOf, type Prefs, type Ranked } from './rank';
import { packSync, unpackSync } from './sync';
import type { Article } from './types';

const READ_KEY = 'read-ids';
const SAVED_KEY = 'saved-ids';
const TASTE_KEY = 'taste';
const PREFS_KEY = 'prefs';
const EXPLAIN_KEY = 'explain';
const MAX_RESULTS = 50;
const BATCH = 10;
const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const settled = new Map<string, number>();

function dayKey(now: number): string {
  const d = new Date(now);
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const date = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${date}`;
}

function newId(): string {
  const bytes = new Uint8Array(4);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let taste = parseTaste(localStorage.getItem(TASTE_KEY), Date.now(), newId);

function credit(a: Article, signal: number) {
  const prev = settled.get(a.id);
  if (prev === LESS || (prev !== undefined && signal !== LESS && signal <= prev)) return;
  settled.set(a.id, signal);
  taste = learn(taste, a, signal - (prev ?? 0), Date.now());
  try { localStorage.setItem(TASTE_KEY, JSON.stringify(taste)); } catch {}
}

function ago(iso: string): string {
  const days = Math.round((Date.parse(iso) - Date.now()) / 86_400_000);
  if (days > -1) return 'today';
  if (days > -14) return rtf.format(days, 'day');
  return rtf.format(Math.round(days / 7), 'week');
}

function loadIds(key: string): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(key) ?? '[]'));
  } catch {
    return new Set();
  }
}

function pageUrl(id: string): string {
  const url = new URL(location.href);
  const dir = url.pathname.endsWith('/') ? url.pathname : url.pathname.replace(/\/[^/]*$/, '/');
  url.pathname = `${dir}p/${id}/`;
  url.search = '';
  url.hash = '';
  return url.href;
}

function readOn(url: string): string {
  try {
    return `Read on ${new URL(url).hostname.replace(/^www\./, '')} →`;
  } catch {
    return 'Read the full article →';
  }
}

function cardIndex(el: HTMLElement): number {
  const y = el.scrollTop + 1;
  let i = 0;
  for (let n = 0; n < el.children.length; n++) {
    if ((el.children[n] as HTMLElement).offsetTop <= y) i = n;
  }
  return i;
}

function closeOnBackdrop(e: MouseEvent) {
  if (e.target === e.currentTarget) (e.currentTarget as HTMLDialogElement).close();
}

function feedOf(articles: Article[]): Article[] {
  return articles.filter((a) => inDefaultFeed(a.date));
}

async function loadCatalog(): Promise<Article[]> {
  if (location.protocol === 'file:') return JSON.parse(document.getElementById('articles-data')?.textContent || '') as Article[];
  const r = await fetch('articles.json');
  if (!r.ok) throw new Error(String(r.status));
  return r.json() as Promise<Article[]>;
}

async function takeSync(): Promise<'none' | 'bad' | { prefs: Prefs; saved: string[] }> {
  const payload = location.hash.startsWith('#sync=') ? location.hash.slice('#sync='.length) : '';
  if (!payload) return 'none';
  const incoming = await unpackSync(payload);
  history.replaceState(null, '', location.pathname + location.search);
  if (!incoming) return 'bad';
  const merged = mergeSync({ taste, prefs: parsePrefs(localStorage.getItem(PREFS_KEY)), saved: [...loadIds(SAVED_KEY)] }, incoming);
  taste = merged.taste;
  localStorage.setItem(TASTE_KEY, JSON.stringify(taste));
  localStorage.setItem(PREFS_KEY, JSON.stringify(merged.prefs));
  localStorage.setItem(SAVED_KEY, JSON.stringify(merged.saved));
  return { prefs: merged.prefs, saved: merged.saved };
}

export function App() {
  const [list, setList] = useState<Article[]>([]);
  const [cards, setCards] = useState<Ranked[] | null>(null);
  const [error, setError] = useState(false);
  const [read, setRead] = useState(() => loadIds(READ_KEY));
  const [saved, setSaved] = useState(() => loadIds(SAVED_KEY));
  const [prefs, setPrefs] = useState(() => parsePrefs(localStorage.getItem(PREFS_KEY)));
  const [index, setIndex] = useState(0);
  const [limit, setLimit] = useState(BATCH);
  const [shorts, setShorts] = useState<Record<string, Article['short'] | null>>({});
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState('');
  const [prefQuery, setPrefQuery] = useState('');
  const [syncHref, setSyncHref] = useState('');
  const [explain, setExplain] = useState(() => localStorage.getItem(EXPLAIN_KEY) === '1');
  const [copied, setCopied] = useState('');
  const feed = useRef<HTMLElement>(null);
  const nav = useRef<HTMLInputElement>(null);
  const savedDialog = useRef<HTMLDialogElement>(null);
  const searchDialog = useRef<HTMLDialogElement>(null);
  const youDialog = useRef<HTMLDialogElement>(null);
  const shown = useRef({ i: 0, ms: 0, since: performance.now() });
  const pending = useRef(new Set<string>());
  const focusId = useRef(new URLSearchParams(location.search).get('post'));

  const refreshSync = () => {
    packSync(taste, parsePrefs(localStorage.getItem(PREFS_KEY)), [...loadIds(SAVED_KEY)])
      .then((payload) => {
        const url = new URL(location.href);
        url.hash = `sync=${payload}`;
        setSyncHref(url.href);
      })
      .catch(() => setSyncHref(''));
  };

  useEffect(() => {
    let cancel = false;
    (async () => {
      const taken = await takeSync();
      if (cancel) return;
      if (taken === 'bad') alert("That sync link didn't work.");
      try {
        const list = await loadCatalog();
        if (cancel) return;
        const p = parsePrefs(localStorage.getItem(PREFS_KEY));
        setList(list);
        setPrefs(p);
        setSaved(loadIds(SAVED_KEY));
        setCards(rankFeed(feedOf(list), taste, loadIds(READ_KEY), Date.now(), dayKey(Date.now()), p));
        shown.current.since = performance.now();
        refreshSync();
      } catch {
        if (!cancel) setError(true);
      }
    })();
    return () => { cancel = true; };
  }, []);

  useEffect(() => {
    const onHash = () => {
      takeSync().then((taken) => {
        if (taken === 'none') return;
        if (taken === 'bad') { alert("That sync link didn't work."); return; }
        setPrefs(taken.prefs);
        setSaved(new Set(taken.saved));
        setCards(rankFeed(feedOf(list), taste, read, Date.now(), dayKey(Date.now()), taken.prefs));
        refreshSync();
      });
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, [list, read]);

  useEffect(() => {
    if (!cards || location.protocol === 'file:') return;
    const ids = cards
      .slice(0, Math.min(cards.length, limit + BATCH))
      .map((c) => c.article.id)
      .filter((id) => !(id in shorts) && !pending.current.has(id) && !cards.some((c) => c.article.id === id && c.article.short));
    if (!ids.length) return;
    for (const id of ids) pending.current.add(id);
    Promise.all(ids.map(async (id) => {
      try {
        const res = await fetch(`shorts/${id}.json`);
        return [id, res.ok ? await res.json() as Article['short'] : null] as const;
      } catch {
        return [id, null] as const;
      }
    })).then((rows) => {
      setShorts((prev) => {
        const next = { ...prev };
        for (const [id, short] of rows) next[id] = short;
        return next;
      });
    });
  }, [cards, limit, shorts]);

  const companies = useMemo(() => [...new Set(list.map((a) => a.company))].sort((a, b) => a.localeCompare(b)), [list]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q && !topic) return [];
    return list
      .filter((a) => (!q || `${a.title} ${a.excerpt} ${a.company}`.toLowerCase().includes(q)) && (!topic || topicsOf(a).includes(topic)))
      .sort((a, b) => b.date.localeCompare(a.date));
  }, [list, query, topic]);

  const reorder = (p: Prefs) => {
    setCards(rankFeed(feedOf(list), taste, read, Date.now(), dayKey(Date.now()), p));
    setLimit(BATCH);
    shown.current = { i: 0, ms: 0, since: performance.now() };
    setIndex(0);
  };

  useEffect(() => {
    if (focusId.current) return;
    feed.current?.scrollTo(0, 0);
  }, [cards]);

  useEffect(() => {
    const id = focusId.current;
    if (!id || !cards) return;
    const i = cards.findIndex((c) => c.article.id === id);
    if (i < 0) { focusId.current = null; return; }
    if (limit < i + 1) { setLimit(i + 1); return; }
    setIndex(i);
    feed.current?.children[i]?.scrollIntoView({ behavior: 'auto' });
    focusId.current = null;
  }, [cards, limit]);

  useEffect(() => {
    if (focusId.current || !cards?.length) return;
    const id = cards[Math.min(index, cards.length - 1)]?.article.id;
    if (!id) return;
    const url = new URL(location.href);
    if (url.searchParams.get('post') === id) return;
    url.searchParams.set('post', id);
    history.replaceState(null, '', `${url.pathname}${url.search}`);
  }, [cards, index]);

  useEffect(() => {
    const onPointer = (e: PointerEvent) => {
      const input = nav.current;
      if (!input?.checked || input.closest('.tools')?.contains(e.target as Node)) return;
      input.checked = false;
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, []);

  const closeNav = () => {
    if (nav.current) nav.current.checked = false;
  };

  const togglePref = (key: string, kind: keyof Prefs) => {
    const other = kind === 'follow' ? 'mute' : 'follow';
    const on = prefs[kind].includes(key);
    const next = { [kind]: on ? prefs[kind].filter((k) => k !== key) : [...prefs[kind], key], [other]: prefs[other].filter((k) => k !== key) } as Prefs;
    setPrefs(next);
    localStorage.setItem(PREFS_KEY, JSON.stringify(next));
    reorder(next);
    refreshSync();
  };

  const resetTaste = () => {
    if (!confirm('Forget what the feed learned from your reading? Follows, mutes, and saved posts stay.')) return;
    taste = { ...taste, at: Date.now(), w: {} };
    settled.clear();
    localStorage.setItem(TASTE_KEY, JSON.stringify(taste));
    reorder(prefs);
    refreshSync();
  };

  useEffect(() => {
    const s = shown.current;
    if (index === s.i) return;
    const ms = s.ms + (Number.isNaN(s.since) ? 0 : performance.now() - s.since);
    const a = cards?.[s.i]?.article;
    const signal = signalOf(ms);
    if (a && signal !== null) credit(a, signal);
    shown.current = { i: index, ms: 0, since: document.hidden ? NaN : performance.now() };
  }, [index]);

  useEffect(() => {
    const onVis = () => {
      const s = shown.current;
      if (document.hidden && !Number.isNaN(s.since)) { s.ms += performance.now() - s.since; s.since = NaN; }
      else if (!document.hidden) s.since = performance.now();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  const markRead = (a: Article) => {
    const next = new Set(read).add(a.id);
    setRead(next);
    localStorage.setItem(READ_KEY, JSON.stringify([...next]));
    credit(a, OPEN);
  };

  const toggleSave = (a: Article) => {
    const next = new Set(saved);
    if (!next.delete(a.id)) {
      next.add(a.id);
      credit(a, OPEN);
    }
    setSaved(next);
    localStorage.setItem(SAVED_KEY, JSON.stringify([...next]));
    refreshSync();
  };

  const share = async (a: Article) => {
    const link = pageUrl(a.id);
    const navShare = navigator.share?.bind(navigator);
    if (navShare) {
      try { await navShare({ title: a.title, url: link }); return; } catch (err) { if (err instanceof Error && err.name === 'AbortError') return; }
    }
    try {
      await navigator.clipboard.writeText(link);
      setCopied(a.id);
      setTimeout(() => setCopied((cur) => cur === a.id ? '' : cur), 1500);
    } catch {}
  };

  const less = (a: Article, i: number) => {
    credit(a, LESS);
    go(i + 1);
  };

  const go = (i: number) => {
    if (i < 0) return;
    setLimit((n) => (i + 3 >= n ? n + BATCH : n));
    const cards = feed.current?.children;
    if (!cards || i >= cards.length) return;
    setIndex(i);
    cards[i].scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth' });
  };

  const show = (a: Article) => {
    const i = cards?.findIndex((c) => c.article.id === a.id) ?? -1;
    if (i < 0) return;
    setLimit((n) => Math.max(n, i + 1));
    setIndex(i);
    searchDialog.current?.close();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      feed.current?.children[i]?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth' });
    }));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || document.querySelector('dialog[open]')) return;
      const el = feed.current;
      if (!el || el.clientHeight === 0) return;
      const current = cardIndex(el);
      if (e.key === 'ArrowDown' || e.key === 'j' || e.key === 'PageDown') {
        e.preventDefault();
        go(current + 1);
      } else if (e.key === 'ArrowUp' || e.key === 'k' || e.key === 'PageUp') {
        e.preventDefault();
        go(current - 1);
      } else if (e.key === 'Enter' && document.activeElement === document.body) {
        el.children[current]?.querySelector('a')?.click();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);

  const onScroll = (e: Event) => {
    const el = e.currentTarget as HTMLElement;
    const i = cardIndex(el);
    setIndex(i);
    setLimit((n) => (i + 3 >= n ? n + BATCH : n));
  };

  if (error) return <p class="status">Couldn't load articles. Try refreshing.</p>;
  if (!cards) return <p class="status">Loading…</p>;

  const needle = prefQuery.trim().toLowerCase();
  const match = (name: string) => name.toLowerCase().includes(needle);
  const groups: [string, [string, string][]][] = [
    ['Topics', TOPIC_NAMES.filter(match).map((t) => ['t:' + t, t])],
    ['Companies', companies.filter(match).map((c) => ['c:' + c, c])],
  ];
  const prefGroups = groups.filter(([, rows]) => rows.length > 0);

  return (
    <>
      <header class="bar">
        <h1 class="brand">eng shorts</h1>
        <div class="tools">
          <div class="where">
            <button class="pill next" type="button" onClick={() => go(index + 1)} disabled={index >= cards.length}>Next</button>
          </div>
          <label class="pill menu-toggle" for="feed-nav">menu</label>
          <input id="feed-nav" class="nav-check" type="checkbox" ref={nav} />
          <div class="links">
            <a class="pill" href="feed.xml" title="Subscribe in a feed reader">rss</a>
            <button class="pill" onClick={() => { closeNav(); searchDialog.current?.showModal(); }}>search</button>
            <button class="pill" onClick={() => { closeNav(); refreshSync(); youDialog.current?.showModal(); }}>you</button>
            <button class="pill" aria-pressed={explain} onClick={() => { closeNav(); const next = !explain; setExplain(next); localStorage.setItem(EXPLAIN_KEY, next ? '1' : '0'); }}>Explain simply</button>
            <button class="pill" onClick={() => { closeNav(); savedDialog.current?.showModal(); }}>saved{saved.size ? ` ${saved.size}` : ''}</button>
          </div>
        </div>
      </header>
      <main class="feed" ref={feed} onScroll={onScroll}>
        {cards.slice(0, limit).map(({ article: a, why }, i) => {
          const short = a.id in shorts ? shorts[a.id] : a.short;
          return (
          <article class={read.has(a.id) ? 'card is-read' : 'card'} key={a.id} style={{ '--hue': hueOf(a.company) }}>
            <div class="inner">
              <p class="meta">
                <span class="company">{a.company}</span>
                <span>{ago(a.date)}</span>
                {a.readMins ? <span>{a.readMins} min</span> : null}
                {a.hnPoints !== undefined ? <span>{a.hnPoints.toLocaleString('en-US')} pts</span> : null}
                {!explain && short?.wowNumber ? <span>{short.wowNumber}</span> : null}
                {read.has(a.id) && <span class="tag">read</span>}
                {why && <span class="tag">{why}</span>}
              </p>
              <h2 class="title">
                <a href={a.url} target="_blank" rel="noopener" onClick={() => markRead(a)}>
                  {a.title}
                </a>
              </h2>
              {explain && short?.plain ? (
                <p class="excerpt">{short.plain}</p>
              ) : short ? (
                <div class="short">
                  <p class="idea">{short.idea}</p>
                  <ul class="tldr">
                    {short.tldr.map((line, i) => <li key={i}>{line}</li>)}
                  </ul>
                  {short.steal && <p class="steal">{short.steal}</p>}
                </div>
              ) : a.excerpt && <p class="excerpt">{a.excerpt}</p>}
              <a class="cta" href={a.url} target="_blank" rel="noopener" onClick={() => markRead(a)}>{readOn(a.url)}</a>
              <div class="actions">
                <button class="pill" aria-pressed={saved.has(a.id)} onClick={() => toggleSave(a)}>
                  {saved.has(a.id) ? '★ Saved' : '☆ Save'}
                </button>
                <button class="pill" disabled={settled.get(a.id) === LESS} onClick={() => less(a, i)}>
                  {settled.get(a.id) === LESS ? 'Showing less' : 'Less like this'}
                </button>
                <button class="pill" onClick={() => share(a)}>{copied === a.id ? 'Copied' : 'Share'}</button>
              </div>
            </div>
          </article>
          );
        })}
        {limit >= cards.length && <section class="card end">
          <div class="inner">
            <h2 class="title">You're caught up.</h2>
            <p class="excerpt">
              That's every post since 2020. You opened {cards.filter((c) => read.has(c.article.id)).length}. Go finish one of them instead of
              scrolling more.
            </p>
            <button class="cta" onClick={() => go(0)}>
              Back to top
            </button>
          </div>
        </section>}
      </main>
      <dialog class="saved" ref={searchDialog} onClick={closeOnBackdrop}>
        <h2>Search</h2>
        <div class="search">
          <input type="search" placeholder="Title, company, or word" value={query} onInput={(e) => setQuery(e.currentTarget.value)} aria-label="Search posts" />
          <select value={topic} onChange={(e) => setTopic(e.currentTarget.value)} aria-label="Topic">
            <option value="">All topics</option>
            {TOPIC_NAMES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        {(query.trim() || topic) && <p class="excerpt">{results.length} posts{results.length > MAX_RESULTS && `, newest ${MAX_RESULTS} shown`}</p>}
        <ul>
          {results.slice(0, MAX_RESULTS).map((a) => (
            <li key={a.id} style={{ '--hue': hueOf(a.company) }}>
              <a href={a.url} target="_blank" rel="noopener" onClick={(e) => { if ((cards?.findIndex((c) => c.article.id === a.id) ?? -1) < 0) return; e.preventDefault(); show(a); }}>{a.title}</a>
              <span class="company">{a.company}</span>
              <button class="pill" aria-pressed={saved.has(a.id)} onClick={() => toggleSave(a)}>{saved.has(a.id) ? '★ Saved' : '☆ Save'}</button>
            </li>
          ))}
        </ul>
        <form method="dialog">
          <button class="pill">Close</button>
        </form>
      </dialog>
      <dialog class="saved you" ref={youDialog} onClick={closeOnBackdrop} onClose={() => setPrefQuery('')}>
        <h2>You</h2>
        <p class="excerpt">Follow shows more from a topic or company. Mute hides it from the feed.</p>
        <div class="search">
          <input type="search" placeholder="Filter topics and companies" value={prefQuery} onInput={(e) => setPrefQuery(e.currentTarget.value)} aria-label="Filter topics and companies" autocomplete="off" />
        </div>
        <div class="scroll">
          {prefGroups.length === 0 && <p class="excerpt">Nothing matches.</p>}
          {prefGroups.map(([heading, rows]) => (
            <section key={heading}>
              <h3>{heading}</h3>
              <ul class="prefs">
                {rows.map(([key, name]) => (
                  <li key={key}>
                    <span>{name}</span>
                    <button class="pill" aria-pressed={prefs.follow.includes(key)} onClick={() => togglePref(key, 'follow')}>Follow</button>
                    <button class="pill" aria-pressed={prefs.mute.includes(key)} onClick={() => togglePref(key, 'mute')}>Mute</button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
        <h3>Another device</h3>
        <p class="excerpt">This link carries what you follow, what you hide, what you've saved, and what the feed has learned. Open it there to merge that in.</p>
        <div class="row">
          {syncHref ? <a class="pill" href={syncHref}>Sync to another device</a> : <span class="pill">Sync to another device</span>}
          <button class="pill" onClick={resetTaste}>Clear what the feed learned</button>
          <form method="dialog">
            <button class="pill" autofocus>Close</button>
          </form>
        </div>
      </dialog>
      <dialog class="saved" ref={savedDialog} onClick={closeOnBackdrop}>
        <h2>Saved</h2>
        {saved.size === 0 && <p class="excerpt">Nothing saved yet. Press Save on a card to keep it here.</p>}
        <ul>
          {[...saved].reverse().flatMap((id) => list.find((a) => a.id === id) ?? []).map((a) => (
            <li key={a.id} style={{ '--hue': hueOf(a.company) }}>
              <a href={a.url} target="_blank" rel="noopener" onClick={() => markRead(a)}>{a.title}</a>
              <span class="company">{a.company}</span>
              <button class="pill" onClick={() => toggleSave(a)}>Remove</button>
            </li>
          ))}
        </ul>
        <form method="dialog">
          <button class="pill">Close</button>
        </form>
      </dialog>
      <p class="hint" aria-hidden="true">
        ↑ ↓ to move · Enter to open
      </p>
    </>
  );
}
