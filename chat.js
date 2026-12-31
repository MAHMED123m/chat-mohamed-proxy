export const config = { runtime: 'edge' };

const UPSTREAM = 'https://generativelanguage.googleapis.com/v1beta/models/';
const COOL_MS = 4 * 60 * 1000;

const cooling = new Map();
let start = 0;

function keys() {
  return (process.env.GEMINI_KEYS || process.env.API_KEYS || '')
    .split(/[\s,]+/).map(k => k.trim()).filter(Boolean);
}
function models() {
  return (process.env.MODELS || 'gemini-3.8-flash,gemini-3.1-flash-lite')
    .split(',').map(m => m.trim()).filter(Boolean);
}
function allowed() {
  return (process.env.ALLOWED_ORIGINS || 'https://chatmohamed.surge.sh')
    .split(',').map(o => o.trim()).filter(Boolean);
}
function order(n) {
  const now = Date.now();
  const idx = [];
  for (let i = 0; i < n; i++) idx.push((start + i) % n);
  return idx.filter(i => now - (cooling.get(i) || 0) > COOL_MS)
    .concat(idx.filter(i => now - (cooling.get(i) || 0) <= COOL_MS));
}

export default async function handler(req) {
  const origin = req.headers.get('origin') || '';
  const cors = {};
  if (allowed().includes(origin)) {
    cors['Access-Control-Allow-Origin'] = origin;
    cors['Vary'] = 'Origin';
    cors['Access-Control-Allow-Headers'] = 'Content-Type';
    cors['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    cors['Access-Control-Max-Age'] = '86400';
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

  const url = new URL(req.url);
  const json = (code, obj) => new Response(JSON.stringify(obj), {
    status: code, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });

  const ks = keys();
  if (url.pathname.endsWith('/health')) return json(200, { ok: true, keys: ks.length });
  if (req.method !== 'POST') return json(404, { error: 'not_found' });
  if (!ks.length) return json(503, { error: 'busy' });

  const payload = await req.text();
  try { JSON.parse(payload); } catch (e) { return json(400, { error: 'bad_request' }); }

  const wantStream = url.searchParams.get('stream') !== '0';
  const wanted = url.searchParams.get('model') || '';
  const all = models();
  const list = all.includes(wanted) ? [wanted].concat(all.filter(m => m !== wanted)) : all;

  for (const model of list) {
    for (const ki of order(ks.length)) {
      const target = UPSTREAM + model + (wantStream ? ':streamGenerateContent?alt=sse&key=' : ':generateContent?key=') + encodeURIComponent(ks[ki]);
      let up;
      try {
        up = await fetch(target, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(wantStream ? 55000 : 28000)
        });
      } catch (e) { continue; }

      if (!up.ok) {
        const status = up.status;
        try { await up.text(); } catch (e) {}
        if (status === 400 || status === 401 || status === 403 || status === 429) {
          cooling.set(ki, Date.now());
          continue;
        }
        break;
      }
      start = ki;
      if (!wantStream) {
        return new Response(await up.text(), {
          status: 200, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
        });
      }
      return new Response(up.body, {
        status: 200,
        headers: {
          ...cors,
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no'
        }
      });
    }
  }
  return json(503, { error: 'busy' });
}
