#!/usr/bin/env node
// Serves the Mac update bundle in .tmp/bundle:
//   http://127.0.0.1:8765  (upstream of `tailscale serve` https :8081)
//   http://0.0.0.0:8766    (direct Tailscale IP access)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp', 'bundle');
const logFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp', 'bundle-server.log');

function log(line) {
  const text = `${new Date().toISOString()} ${line}\n`;
  try { fs.appendFileSync(logFile, text); } catch { /* ignore */ }
}

function contentType(name) {
  if (name.endsWith('.sh')) return 'text/x-shellscript; charset=utf-8';
  if (name.endsWith('.tar.gz') || name.endsWith('.tgz')) return 'application/gzip';
  if (name.endsWith('.json')) return 'application/json; charset=utf-8';
  if (name.endsWith('.html')) return 'text/html; charset=utf-8';
  return 'application/octet-stream';
}

function createServer(label) {
  return http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok\n');
        return;
      }
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!relative || relative.includes('..')) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found\n');
        return;
      }
      const filePath = path.join(root, relative);
      if (!filePath.startsWith(root + path.sep)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('forbidden\n');
        return;
      }
      let stat;
      try { stat = fs.statSync(filePath); } catch {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found\n');
        log(`${label} ${req.method} ${url.pathname} 404`);
        return;
      }
      if (!stat.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found\n');
        return;
      }
      res.writeHead(200, {
        'content-type': contentType(filePath),
        'content-length': stat.size,
        'cache-control': 'no-store',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      const stream = fs.createReadStream(filePath);
      stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
      stream.pipe(res);
      log(`${label} ${req.method} ${url.pathname} 200 ${stat.size}`);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('error\n');
      log(`${label} error ${String(error)}`);
    }
  });
}

const servers = [
  { label: 'local', host: '127.0.0.1', port: 8765 },
  { label: 'tailscale', host: '0.0.0.0', port: 8766 },
];

for (const item of servers) {
  const server = createServer(item.label);
  server.on('error', (error) => log(`${item.label} listen ${item.host}:${item.port} failed: ${String(error)}`));
  server.listen(item.port, item.host, () => log(`${item.label} listening on ${item.host}:${item.port} root=${root}`));
}
