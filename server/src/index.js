// 💡 Projekt 3 zámerne nepoužíva Express ani žiadny iný balík – iba vstavané moduly Node.js.
// Uvidíš, čo frameworky robia "pod kapotou": routing, JSON odpovede, statické súbory, streamy.
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createRouter, HttpError, sendJson, serveStatic } from './http-utils.js';
import { JobManager } from './jobs.js';
import { sampleCsv } from './sample.js';
import { sanitizeFileName, saveUpload } from './upload.js';

const PORT = Number(process.env.PORT ?? 3002);
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024; // 200 MB
const UPLOAD_DIR = path.join(os.tmpdir(), 'reporty-uploads');
const CLIENT_DIST = path.resolve(import.meta.dirname, '../../client/dist');

await mkdir(UPLOAD_DIR, { recursive: true });

// Úlohy bežia max. po 2 naraz (alebo menej, ak má počítač málo jadier).
const jobs = new JobManager({ concurrency: Math.max(1, Math.min(2, os.availableParallelism() - 1)) });

// Meranie "event loop lag": o koľko sa oneskorujú časovače, lebo hlavné vlákno je zaneprázdnené.
// Ak je to vysoké, server pomaly odpovedá VŠETKÝM používateľom.
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();

const router = createRouter();

router.get('/api/health', (req, res) => {
  const mem = process.memoryUsage();
  sendJson(res, 200, {
    uptimeSeconds: Math.round(process.uptime()),
    memoryMb: Math.round(mem.rss / 1024 / 1024),
    eventLoop: {
      p99Ms: +(loopDelay.percentile(99) / 1e6).toFixed(1),
      maxMs: +(loopDelay.max / 1e6).toFixed(1),
    },
    runningJobs: jobs.running,
    cpus: os.availableParallelism(),
  });
  loopDelay.reset(); // každé meranie = okno od posledného volania
});

// Ukážkové CSV: generátor → Readable stream → HTTP odpoveď. Pamäť zostáva nízka aj pri 2 mil. riadkov.
router.get('/api/sample.csv', async (req, res, { query }) => {
  const rows = Math.min(2_000_000, Math.max(10, Number(query.get('rows')) || 100_000));
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="transakcie-${rows}.csv"`,
  });
  await pipeline(Readable.from(sampleCsv(rows)), res);
});

// Nahratie CSV: telo požiadavky je priamo obsah súboru (Content-Type: text/csv).
router.post('/api/jobs', async (req, res, { query }) => {
  const id = randomUUID().slice(0, 8);
  const filePath = path.join(UPLOAD_DIR, `${id}.csv`);
  const { size, sha256 } = await saveUpload(req, filePath, { maxBytes: MAX_UPLOAD_BYTES });

  const job = jobs.add({
    id,
    filePath,
    size,
    sha256,
    fileName: sanitizeFileName(query.get('name')),
    mode: query.get('mode') === 'main' ? 'main' : 'worker',
  });

  // 202 Accepted = "prijal som to, ale ešte to nie je hotové"
  sendJson(res, 202, job);
});

router.get('/api/jobs', (req, res) => sendJson(res, 200, jobs.list()));

router.get('/api/jobs/:id', (req, res, { params }) => {
  const job = jobs.get(params.id);
  if (!job) throw new HttpError(404, 'Úloha neexistuje');
  sendJson(res, 200, job);
});

router.get('/api/jobs/:id/report.csv', async (req, res, { params }) => {
  const job = jobs.get(params.id);
  if (!job?.result) throw new HttpError(404, 'Report ešte nie je hotový');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="report-${job.id}.csv"`,
  });
  await pipeline(Readable.from(reportCsv(job.result)), res);
});

// Server-Sent Events: jedno dlho otvorené HTTP spojenie, cez ktoré server posiela aktualizácie.
// Jednoduchšie ako WebSocket, keď dáta tečú len smerom server → prehliadač.
router.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  send('snapshot', jobs.list());
  const onUpdate = (job) => send('update', job);
  jobs.on('update', onUpdate);
  const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000); // proxy nezavrie "tiché" spojenie

  // Prehliadač zavrel kartu → prestaň počúvať, inak memory leak.
  req.on('close', () => {
    jobs.off('update', onUpdate);
    clearInterval(keepAlive);
  });
});

// ── HTTP server ────────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const started = performance.now();
  if (!req.url.startsWith('/api/health')) {
    res.on('finish', () =>
      console.log(`${req.method} ${req.url} → ${res.statusCode} (${(performance.now() - started).toFixed(1)} ms)`),
    );
  }

  try {
    if (await router.handle(req, res)) return;
    if (req.method === 'GET' && (await serveStatic(req, res, CLIENT_DIST))) return;
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Reporty API beží. Frontend v dev režime: http://localhost:5175');
    }
    sendJson(res, 404, { error: `Nenašlo sa: ${req.method} ${req.url}` });
  } catch (err) {
    const status = err.status ?? 500;
    if (status >= 500) console.error(err);
    if (res.headersSent) return res.destroy(); // odpoveď už tečie, hlavičky sa nedajú zmeniť
    sendJson(res, status, { error: status >= 500 ? 'Interná chyba servera' : err.message });
  }
});

server.listen(PORT, () => {
  console.log(`📊 Reporty server beží na http://localhost:${PORT}`);
  console.log(`   CPU jadier: ${os.availableParallelism()}, dočasné súbory: ${UPLOAD_DIR}`);
});

function shutdown(signal) {
  console.log(`\n${signal} → vypínam...`);
  server.close(() => process.exit(0));
  server.closeAllConnections(); // aj otvorené SSE spojenia
  setTimeout(() => process.exit(1), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ── Report ako CSV (s ; a desatinnou čiarkou, aby ho slovenský Excel otvoril správne) ──
function* reportCsv(result) {
  const n = (x) => x.toFixed(2).replace('.', ',');
  yield '﻿'; // BOM → Excel spozná UTF-8 a diakritiku
  yield 'Sekcia;Názov;Príjmy;Výdavky;Počet transakcií\n';
  for (const c of result.categories) yield `Kategória;${c.name};${n(c.income)};${n(c.expense)};${c.count}\n`;
  for (const m of result.months) yield `Mesiac;${m.month};${n(m.income)};${n(m.expense)};${m.count}\n`;
  yield `Spolu;;${n(result.totals.income)};${n(result.totals.expense)};${result.rows}\n`;
}
