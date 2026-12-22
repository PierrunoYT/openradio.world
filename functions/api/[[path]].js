// Cloudflare Pages Function: restricted same-origin proxy for the Radio Garden
// JSON endpoints used by the app. Radio Garden does not allow browser CORS.

const API_BASE = 'https://radio.garden/api';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
const UPSTREAM_TIMEOUT_MS = 10_000;

function apiPath(params) {
  const segments = Array.isArray(params.path) ? params.path : [params.path];
  return `/${segments.filter(Boolean).join('/')}`;
}

export async function onRequestGet(context) {
  const { request, params } = context;
  // Other sites must not use this proxy; see functions/listen.js.
  if (request.headers.get('Sec-Fetch-Site') === 'cross-site') {
    return new Response('Cross-site requests not allowed', { status: 403 });
  }
  const path = apiPath(params);
  const isPlaces = path === '/ara/content/places';
  const isChannels = /^\/ara\/content\/page\/[A-Za-z0-9_-]{4,32}\/channels$/.test(path);
  const isSearch = path === '/search';
  if (!isPlaces && !isChannels && !isSearch) {
    return new Response('Not found', { status: 404 });
  }

  // Function responses skip Cloudflare's cache, so keep places and channels
  // there by hand; Cache-Control below sets how long. The key drops the query
  // string, so it cannot be used to force a miss.
  const cacheKey = isSearch ? null : new URL(`/api${path}`, request.url).href;
  const cached = cacheKey && await caches.default.match(cacheKey);
  if (cached) return cached;

  const target = new URL(`${API_BASE}${path}`);
  if (isSearch) {
    const query = new URL(request.url).searchParams.get('q')?.trim();
    if (!query || query.length > 200) {
      return new Response('Invalid search query', { status: 400 });
    }
    target.searchParams.set('q', query);
  }

  let upstream;
  try {
    const timeoutSignal = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeoutSignal])
      : timeoutSignal;
    upstream = await fetch(target, {
      headers: {
        Accept: 'application/json',
        'User-Agent': UA,
      },
      signal,
    });
  } catch (err) {
    const status = err?.name === 'TimeoutError' ? 504 : 502;
    return new Response(status === 504 ? 'Upstream timed out' : 'Upstream fetch failed', { status });
  }

  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => {});
    return new Response(`Upstream error ${upstream.status}`, { status: 502 });
  }

  const contentType = upstream.headers.get('Content-Type') || '';
  if (!/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(contentType)) {
    await upstream.body?.cancel().catch(() => {});
    return new Response('Upstream returned non-JSON response', { status: 502 });
  }

  const headers = new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set(
    'Cache-Control',
    isPlaces ? 'public, max-age=300' : isChannels ? 'public, max-age=60' : 'no-store'
  );
  const response = new Response(upstream.body, { status: 200, headers });
  if (cacheKey) context.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
