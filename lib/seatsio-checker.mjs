// valida lugares realmente selecionaveis na seats.io usando o sdk oficial chart.js
// abre um unico processo chromium headless partilhado via cdp nativo do node (sem dependencias npm)

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

const IDLE_CLOSE_MS = 2500;
const RENDER_TIMEOUT_MS = 22000;

let sharedRuntime = null;
let sharedRuntimePromise = null;
let activeJobs = 0;
let idleTimer = null;
let jobSeq = 1;
const pendingConfigs = new Map();

async function findChromiumBinary() {
  for (const candidate of CHROME_CANDIDATES) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // continuar para o proximo caminho possivel
    }
  }
  return null;
}

class SimpleCdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(String(evt.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const { reject } of this.pending.values()) {
        reject(new Error('ligacao cdp fechada'));
      }
      this.pending.clear();
    });
  }

  send(method, params = {}, sessionId = undefined) {
    if (this.closed) return Promise.reject(new Error('cliente cdp ja esta fechado'));
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      // ignorar erro ao fechar socket
    }
  }
}

function buildChartPageHtml(cfg) {
  const safeJson = JSON.stringify(cfg).replace(/</g, '\\u003c');
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <script src="https://cdn-eu.seatsio.net/chart.js"></script>
</head>
<body>
  <div id="chart" style="width:900px;height:600px"></div>
  <script>
    window.__SEATSIO_RESULT__ = null;
    window.__SEATSIO_ERROR__ = null;
    const cfg = ${safeJson};
    function bootChart() {
      if (typeof seatsio === 'undefined' || !seatsio.SeatingChart) {
        window.__SEATSIO_ERROR__ = 'sdk seatsio nao carregou';
        return;
      }
      try {
        new seatsio.SeatingChart({
          divId: 'chart',
          region: cfg.region || 'eu',
          workspaceKey: cfg.workspaceKey,
          event: cfg.eventKey,
          session: 'none',
          objectWithoutPricingSelectable: false,
          isObjectVisible: function (obj) {
            const label = obj && obj.category ? obj.category.label : null;
            return !(typeof label === 'string' && label.trim().toLowerCase().indexOf('[hide]') === 0);
          },
          pricing: cfg.pricing,
          onChartRendered: async function (chart) {
            try {
              const report = await chart.getReportBySelectability();
              window.__SEATSIO_RESULT__ = { report };
            } catch (err) {
              window.__SEATSIO_ERROR__ = String(err && err.message ? err.message : err);
            }
          },
          onChartRenderingFailed: function (err) {
            window.__SEATSIO_ERROR__ = 'render failed: ' + String(err || '');
          },
        }).render();
      } catch (err) {
        window.__SEATSIO_ERROR__ = String(err && err.message ? err.message : err);
      }
    }
    bootChart();
  </script>
</body>
</html>`;
}

async function createSharedRuntime() {
  const binary = await findChromiumBinary();
  if (!binary) return null;

  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ptm-seatsio-'));
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const jobId = reqUrl.searchParams.get('job');
    const cfg = jobId ? pendingConfigs.get(jobId) : null;
    if (reqUrl.pathname === '/chart' && cfg) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(buildChartPageHtml(cfg));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const proc = spawn(
    binary,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--no-sandbox',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let wsUrl;
  try {
    wsUrl = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('timeout ao abrir chromium')), 15000);
      proc.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      proc.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      proc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`chromium saiu com codigo ${code}`));
      });
    });
  } catch (err) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // processo ja terminou
    }
    server.close();
    await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }

  const cdp = new SimpleCdpClient(wsUrl);
  await cdp.connect();

  const runtime = {
    port,
    server,
    proc,
    cdp,
    userDataDir,
    async dispose() {
      cdp.close();
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignorar se ja fechou
      }
      await new Promise((r) => setTimeout(r, 200));
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignorar se ja fechou
      }
      server.close();
      await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    },
  };

  proc.once('exit', () => {
    if (sharedRuntime === runtime) {
      sharedRuntime = null;
    }
  });

  return runtime;
}

async function getSharedRuntime() {
  if (sharedRuntime && !sharedRuntime.cdp.closed) return sharedRuntime;
  if (!sharedRuntimePromise) {
    sharedRuntimePromise = createSharedRuntime()
      .then((rt) => {
        sharedRuntime = rt;
        return rt;
      })
      .finally(() => {
        sharedRuntimePromise = null;
      });
  }
  return sharedRuntimePromise;
}

function scheduleIdleClose() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (activeJobs === 0) {
      closeSeatsioBrowser().catch(() => {});
    }
  }, IDLE_CLOSE_MS);
  if (typeof idleTimer.unref === 'function') idleTimer.unref();
}

export async function closeSeatsioBrowser() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const rt = sharedRuntime;
  sharedRuntime = null;
  if (rt) {
    await rt.dispose();
  }
}

// devolve o relatorio exato de lugares selecionaveis por categoria na seats.io
export async function querySeatsioSelectability({ workspaceKey, eventKey, pricing, region = 'eu' }) {
  if (!workspaceKey || !eventKey) return null;

  activeJobs++;
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  const jobId = String(jobSeq++);
  pendingConfigs.set(jobId, { workspaceKey, eventKey, pricing, region });

  let targetId = null;
  let runtime = null;

  try {
    runtime = await getSharedRuntime();
    if (!runtime) return null;

    const created = await runtime.cdp.send('Target.createTarget', {
      url: `http://127.0.0.1:${runtime.port}/chart?job=${jobId}`,
    });
    targetId = created.targetId;
    const { sessionId } = await runtime.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await runtime.cdp.send('Runtime.enable', {}, sessionId);

    const deadline = Date.now() + RENDER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const evalRes = await runtime.cdp.send(
        'Runtime.evaluate',
        {
          expression: 'JSON.stringify({ result: window.__SEATSIO_RESULT__, error: window.__SEATSIO_ERROR__ })',
          returnByValue: true,
        },
        sessionId
      );
      const parsed = JSON.parse(evalRes.result?.value || '{}');
      if (parsed.result?.report) {
        return parsed.result.report;
      }
      if (parsed.error) {
        return null;
      }
      await new Promise((r) => setTimeout(r, 220));
    }
    return null;
  } catch {
    return null;
  } finally {
    pendingConfigs.delete(jobId);
    if (runtime && targetId) {
      await runtime.cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
    activeJobs = Math.max(0, activeJobs - 1);
    if (activeJobs === 0) scheduleIdleClose();
  }
}
