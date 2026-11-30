// Cloudflare Pages Function — serves the live strength matrix SAME-ORIGIN.
//
// The data lives on the repo's `data` branch (refreshed ~every 15 min by the
// cron worker) so the site never rebuilds when data updates. This function
// fetches that branch at the edge and returns it from fxstrength.org/data/
// matrix.json, giving the page a same-origin, edge-cached response instead of a
// cross-origin raw.githubusercontent request on every load.
//
// NOTE: this route shadows the committed static /public/data/matrix.json (which
// is only a stale local-dev copy). If this function ever stops serving, app.js
// detects the stale static file and falls back to the raw branch.

const UPSTREAM =
  'https://raw.githubusercontent.com/iamtayweisheng-ctrl/fxstrength/data/matrix.json';

export async function onRequest() {
  let upstream;
  try {
    upstream = await fetch(UPSTREAM, {
      cf: { cacheTtl: 120, cacheEverything: true },   // edge-cache the GitHub fetch ~2 min
      headers: { accept: 'application/json' },
    });
  } catch (e) {
    return json({ error: 'fetch failed' }, 502);
  }
  if (!upstream.ok) return json({ error: 'upstream ' + upstream.status }, 502);

  const body = await upstream.text();
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      // Browser holds ~30s (the meter polls every 60s); the edge serves for ≤2 min
      // then revalidates. Data refreshes ~every 15 min, so this lag is immaterial.
      'cache-control': 'public, max-age=30, s-maxage=120, stale-while-revalidate=300',
      'access-control-allow-origin': '*',
    },
  });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}
