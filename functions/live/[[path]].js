// Cloudflare Pages Function: прокси живых цен для России.
// Фильтр провайдеров в РФ режет HTTPS к адресам Oracle после ~20 КБ, а Cloudflare пропускает.
// albion-journal.pages.dev/live/<путь> → https://129-213-35-67.sslip.io/<путь>
const ORIGIN = 'https://129-213-35-67.sslip.io';

function cors(req) {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': req.headers.get('access-control-request-headers') || 'content-type',
    'access-control-max-age': '86400',
  };
}

export async function onRequest({ request, params }) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
  const url = new URL(request.url);
  const path = [].concat(params.path || []).map(encodeURIComponent).join('/');
  const headers = new Headers();
  for (const k of ['content-type', 'accept', 'x-admin-key', 'x-map-key', 'last-event-id']) {
    const v = request.headers.get(k); if (v) headers.set(k, v);
  }
  const ip = request.headers.get('cf-connecting-ip'); if (ip) headers.set('x-forwarded-for', ip);
  const r = await fetch(ORIGIN + '/' + path + url.search, {
    method: request.method, headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    redirect: 'follow',
  });
  const h = new Headers(r.headers);
  for (const [k, v] of Object.entries(cors(request))) h.set(k, v);
  return new Response(r.body, { status: r.status, headers: h });
}
