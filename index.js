import http from 'node:http';

const PORT = process.env.PORT || 10000;
const KEYS = (process.env.GEMINI_KEYS || process.env.API_KEYS || '')
  .split(/[\s,]+/).map(k => k.trim()).filter(Boolean);
const MODELS = (process.env.MODELS || 'gemini-3.8-flash,gemini-3.1-flash-lite')
  .split(',').map(m => m.trim()).filter(Boolean);
const UPSTREAM = 'https://generativelanguage.googleapis.com/v1beta/models/';
const ALLOWED = (process.env.ALLOWED_ORIGINS || 'https://chatmohamed.surge.sh')
  .split(',').map(o => o.trim()).filter(Boolean);
const COOL_MS = 4 * 60 * 1000;

const cooling = new Map(); // keyIndex -> timestamp
let start = 0;

function keyOrder() {
  const now = Date.now();
  const n = KEYS.length;
  const idx = [];
  for (let i = 0; i < n; i++) idx.push((start + i) % n);
  const ready = idx.filter(i => now - (cooling.get(i) || 0) > COOL_MS);
  const cold = idx.filter(i => now - (cooling.get(i) || 0) <= COOL_MS);
  return ready.concat(cold);
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 8 * 1024 * 1024) throw new Error('too_large');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/health') return send(res, 200, { ok: true, keys: KEYS.length });

  if (url.pathname === '/chat' && req.method === 'POST') {
    if (!KEYS.length) return send(res, 503, { error: 'busy' });
    let payload;
    try { payload = await readBody(req); JSON.parse(payload); }
    catch (e) { return send(res, 400, { error: 'bad_request' }); }

    const wantStream = url.searchParams.get('stream') !== '0';
    const modelParam = url.searchParams.get('model') || '';
    const models = MODELS.includes(modelParam) ? [modelParam].concat(MODELS.filter(m => m !== modelParam)) : MODELS.slice();

    for (const model of models) {
      for (const ki of keyOrder()) {
        const target = UPSTREAM + model + (wantStream ? ':streamGenerateContent?alt=sse&key=' : ':generateContent?key=') + encodeURIComponent(KEYS[ki]);
        let up;
        try {
          up = await fetch(target, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            signal: AbortSignal.timeout(wantStream ? 60000 : 30000)
          });
        } catch (e) { continue; }

        if (!up.ok) {
          const status = up.status;
          try { await up.text(); } catch (e) {}
          if ([400, 401, 403, 429].includes(status)) { cooling.set(ki, Date.now()); continue; }
          break; // model-level problem: try next model
        }
        start = ki;
        if (!wantStream) {
          const buf = Buffer.from(await up.arrayBuffer());
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(buf);
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        try {
          for await (const chunk of up.body) {
            if (!res.write(chunk)) await new Promise(r => res.once('drain', r));
          }
        } catch (e) { /* client went away */ }
        return res.end();
      }
    }
    return send(res, 503, { error: 'busy' });
  }

  send(res, 404, { error: 'not_found' });
});

server.listen(PORT, () => console.log('listening on ' + PORT));
