// PinFigma helper (Cloudflare Worker): finds the media inside a Pinterest pin and
// passes the file to the Figma plugin with CORS headers.
//   GET /resolve?url=<pinterest pin link>   -> { video, videos, gif, title }
//   GET /proxy?url=<pinimg.com media url>   -> the media file

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_MEDIA_BYTES = 100 * 1024 * 1024; // Figma's video limit
const RESOLVE_CACHE_SECONDS = 60 * 60;     // pin -> media lookups
const MEDIA_CACHE_SECONDS = 7 * 24 * 60 * 60;

// Only real Pinterest domains (not lookalikes such as pinterest.evil.com).
const PIN_HOST = /^([a-z0-9-]+\.)*pinterest\.(com|ca|ch|cl|co\.uk|co\.kr|com\.au|com\.mx|de|dk|es|fr|ie|it|jp|nz|ph|pt|ru|se|at)$|^pin\.it$/i;
const MEDIA_HOST = /^([a-z0-9-]+\.)*pinimg\.com$/i;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Type',
};
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, ...SECURITY, 'Content-Type': 'application/json', ...extra },
  });

function parseHttps(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

async function resolve(target) {
  if (!PIN_HOST.test(target.hostname)) return json({ error: 'Only Pinterest links are supported' }, 400);

  const r = await fetch(target, {
    redirect: 'follow',
    headers: { 'User-Agent': UA, 'Accept-Language': 'en-US' },
    signal: AbortSignal.timeout(15000),
  });
  // pin.it short links must land on Pinterest itself.
  if (!PIN_HOST.test(new URL(r.url).hostname)) return json({ error: 'Link did not lead to Pinterest' }, 400);
  if (!r.ok) return json({ error: `Pinterest returned ${r.status}` }, 502);

  const html = (await r.text()).slice(0, 5_000_000).replace(/\\u002F/g, '/').replace(/\\\//g, '/');

  let mp4s = [...new Set(html.match(/https:\/\/v\d*\.pinimg\.com\/videos\/[^"'\s\\]+?\.mp4/g) || [])];
  if (!mp4s.length) {
    const hls = html.match(/https:\/\/v\d*\.pinimg\.com\/videos\/[^"'\s\\]+?\/hls\/[^"'\s\\]+?\.m3u8/);
    if (hls) mp4s = [hls[0].replace('/hls/', '/720p/').replace(/\.m3u8$/, '.mp4')];
  }
  const res = (s) => +((s.match(/(\d{3,4})p/i) || s.match(/V_(\d{3,4})P/i) || [0, 0])[1]);
  mp4s.sort((a, b) => res(b) - res(a));

  const gif = (html.match(/https:\/\/i\.pinimg\.com\/originals\/[^"'\s\\]+?\.gif/) || [null])[0];
  const title = ((html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]*)"/) || [])[1] || 'Pinterest')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[\u0000-\u001f<>]/g, '').slice(0, 80);

  return json({ video: mp4s[0] || null, videos: mp4s.slice(0, 5), gif, title }, 200, {
    'Cache-Control': `public, max-age=${RESOLVE_CACHE_SECONDS}`,
  });
}

async function proxy(target) {
  if (!MEDIA_HOST.test(target.hostname)) return json({ error: 'Only pinimg.com media can be proxied' }, 403);

  const r = await fetch(target, {
    headers: { 'User-Agent': UA, Referer: 'https://www.pinterest.com/' },
    cf: { cacheEverything: true, cacheTtl: MEDIA_CACHE_SECONDS },
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) return json({ error: `Media returned ${r.status}` }, 502);

  const type = (r.headers.get('Content-Type') || '').toLowerCase();
  if (!/^(video\/|image\/|application\/octet-stream|binary\/octet-stream)/.test(type)) return json({ error: 'Not a video or GIF' }, 415);
  const size = +r.headers.get('Content-Length') || 0;
  if (size > MAX_MEDIA_BYTES) return json({ error: 'File is larger than 100 MB' }, 413);

  // Pass on only the headers the plugin needs, not everything Pinterest sends.
  const headers = { ...CORS, ...SECURITY, 'Content-Type': type, 'Cache-Control': `public, max-age=${MEDIA_CACHE_SECONDS}` };
  if (size) headers['Content-Length'] = String(size);
  return new Response(r.body, { status: 200, headers });
}

export default {
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: { ...CORS, 'Access-Control-Max-Age': '86400' } });
    if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

    // Figma plugin windows send "Origin: null". Refuse requests from other websites
    // so nobody can use your helper from their own pages.
    const origin = req.headers.get('Origin');
    if (origin && origin !== 'null' && origin !== 'https://www.figma.com') return json({ error: 'Forbidden' }, 403);

    const u = new URL(req.url);
    if (u.pathname !== '/resolve' && u.pathname !== '/proxy') return json({ error: 'Use /resolve or /proxy' }, 404);

    const target = parseHttps(u.searchParams.get('url') || '');
    if (!target) return json({ error: 'Missing or invalid https ?url=' }, 400);

    // Serve repeat requests for the same pin or file from Cloudflare's cache.
    const cache = caches.default;
    const key = new Request(`${u.origin}${u.pathname}?url=${encodeURIComponent(target.href)}`);
    const hit = await cache.match(key);
    if (hit) return hit;

    let res;
    try {
      res = u.pathname === '/resolve' ? await resolve(target) : await proxy(target);
    } catch (e) {
      const timedOut = e && e.name === 'TimeoutError';
      return json({ error: timedOut ? 'Pinterest took too long to respond' : 'Helper error' }, timedOut ? 504 : 502);
    }
    if (res.status === 200 && u.pathname === '/resolve') ctx.waitUntil(cache.put(key, res.clone()));
    return res;
  },
};
