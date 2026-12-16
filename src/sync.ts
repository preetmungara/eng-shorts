import { parsePrefs, parseTaste, type Prefs, type Taste } from './rank';

function b64urlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replaceAll('-', '+').replaceAll('_', '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function gzip(text: string): Promise<Uint8Array> {
  const stream = new Blob([new TextEncoder().encode(text)]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes: Uint8Array): Promise<string> {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

export async function packSync(taste: Taste, prefs: Prefs, saved: string[]): Promise<string> {
  return b64urlEncode(await gzip(JSON.stringify({ w: taste.w, p: prefs, s: saved })));
}

export async function unpackSync(payload: string): Promise<{ taste: Taste; prefs: Prefs; saved: string[] } | null> {
  try {
    const data = JSON.parse(await gunzip(b64urlDecode(payload))) as { w?: unknown; p?: unknown; s?: unknown };
    if (!Array.isArray(data.s) || data.s.some((id) => typeof id !== 'string')) return null;
    return {
      taste: parseTaste(JSON.stringify({ v: 1, id: 'sync', at: Date.now(), w: data.w ?? {} }), Date.now(), () => 'sync'),
      prefs: parsePrefs(JSON.stringify(data.p ?? null)),
      saved: data.s,
    };
  } catch {
    return null;
  }
}
