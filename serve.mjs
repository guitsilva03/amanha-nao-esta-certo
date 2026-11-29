import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getCityLiveAvailability,
  refreshAllLiveAvailability,
  getCachedAvailabilitySnapshot,
  closeSeatsioBrowser,
} from './lib/availability.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4173);
const AUTO_REFRESH_MS = 5 * 60 * 1000; // atualizar cache a cada 5 min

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

  // endpoint com o estado de todas as cidades (usa cache se ja tiver dados)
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

  // endpoint para ir buscar uma cidade especifica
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

  // servir ficheiros estaticos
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

  // carregar os dados logo no arranque e depois atualizar de 5 em 5 min
  setTimeout(() => {
    refreshAllLiveAvailability({ force: false }).catch(() => {});
  }, 1000);

  setInterval(() => {
    refreshAllLiveAvailability({ force: true }).catch(() => {});
  }, AUTO_REFRESH_MS);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    closeSeatsioBrowser()
      .catch(() => {})
      .finally(() => process.exit(0));
  });
}
