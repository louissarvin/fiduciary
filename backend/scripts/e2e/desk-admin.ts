// POSTs one desk admin route over loopback; ADMIN_TOKEN stays inside this process. Prints {status, body} as one JSON line.
// Usage: bun --env-file=<desk .env> scripts/e2e/desk-admin.ts </admin/spend-down|/admin/payable> [jsonBody]
const ROUTES = ['/admin/spend-down', '/admin/payable'];
const [route, body = '{}'] = process.argv.slice(2);
if (!route || !ROUTES.includes(route)) throw new Error(`usage: desk-admin.ts <${ROUTES.join('|')}> [jsonBody]`);
const token = process.env.ADMIN_TOKEN;
const port = Number(process.env.PORT);
if (!token || !Number.isInteger(port)) throw new Error('ADMIN_TOKEN and PORT must come from the desk --env-file');
JSON.parse(body);

const res = await fetch(`http://127.0.0.1:${port}${route}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body,
  signal: AbortSignal.timeout(180_000),
});
const text = await res.text();
let parsed: unknown = text;
try {
  parsed = JSON.parse(text);
} catch {
  // plain text error
}
console.log(JSON.stringify({ status: res.status, body: parsed }));
process.exit(res.ok || res.status === 409 ? 0 : 1);

export {};
