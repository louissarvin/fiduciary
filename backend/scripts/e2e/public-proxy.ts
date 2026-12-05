// Public face for a desk during a live run: forwards everything except /admin. Args: <deskPort> <listenPort>.
import { blockedPath } from './math.ts';

const desk = Number(process.argv[2]);
const port = Number(process.argv[3]);
if (!Number.isInteger(desk) || !Number.isInteger(port)) throw new Error('usage: public-proxy.ts <deskPort> <listenPort>');

Bun.serve({
  port,
  hostname: '127.0.0.1',
  async fetch(req) {
    const u = new URL(req.url);
    if (blockedPath(u.pathname)) return new Response('not found', { status: 404 });
    const headers = new Headers(req.headers);
    headers.delete('host');
    return fetch(`http://127.0.0.1:${desk}${u.pathname}${u.search}`, { method: req.method, headers, body: req.body, redirect: 'manual' });
  },
});
console.log(`proxy ${port} -> ${desk}`);
