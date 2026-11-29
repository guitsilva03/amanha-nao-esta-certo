import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getCityLiveAvailability,
  refreshAllLiveAvailability,
  getCachedAvailabilitySnapshot,
} from './lib/availability.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const AUTO_REFRESH_MS = 5 * 60 * 1000; // Auto-refresh every 5 minutes

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  const pathname = decodeURIComponent(parsedUrl.pathname);

  // Live full-tour snapshot (returns cached or refreshes if empty)
  if (pathname === '/api/availability/all') {
    try {
      const snap = getCachedAvailabilitySnapshot();
      const data = Object.keys(snap.cities).length > 0 ? snap : await refreshAllLiveAvailability({ force: false });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Erro ao atualizar disponibilidade.', details: err.message }));
    }
    return;
  }

  // Live single-city availability endpoint
  if (pathname === '/api/availability') {
    const cityId = parsedUrl.searchParams.get('cityId') || '';

    if (!cityId) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Parâmetro cityId em falta.' }));
      return;
    }

    try {
      const data = await getCityLiveAvailability(cityId, { force: false });
      if (!data) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Cidade não encontrada.' }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Erro ao consultar disponibilidade ao vivo.', details: err.message }));
    }
    return;
  }

  // Static files
  const safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(ROOT, safePath);

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Server running at http://127.0.0.1:${PORT}/`);

  // Warm up live availability quietly on startup and auto-refresh every 5 minutes
  setTimeout(() => {
    refreshAllLiveAvailability({ force: false }).catch(() => {});
  }, 1000);

  setInterval(() => {
    refreshAllLiveAvailability({ force: true }).catch(() => {});
  }, AUTO_REFRESH_MS);
});
