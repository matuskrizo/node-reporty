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
import { reportCsv } from './report.js';
import { sampleCsv } from './sample.js';
import { sanitizeFileName, saveUpload } from './upload.js';

const PORT = Number(process.env.PORT ?? 3002);
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024; // 200 MB
// 🔒 Limity, aby server nezahltil jeden používateľ (alebo bot) – každá vec, ktorú klient vie
// spustiť opakovane (upload, úloha, otvorené spojenie), musí mať strop.
const MAX_QUEUED_JOBS = 10;
const MAX_CONCURRENT_UPLOADS = 3;
const MAX_SSE_CLIENTS = 50;
let activeUploads = 0;
let sseClients = 0;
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

// ── Validácia parametrov z URL ────────────────────────────────────────────────
// Radšej jasná chyba 400, než potichu "opraviť" nezmyselný vstup – klient sa dozvie, čo spravil zle.
const JOB_ID = /^[0-9a-f]{8}$/;

function parseRows(value) {
  if (value === null) return 100_000;
  const rows = Number(value);
  if (!Number.isInteger(rows) || rows < 10 || rows > 2_000_000) {
    throw new HttpError(400, 'Parameter rows musí byť celé číslo od 10 do 2 000 000');
  }
  return rows;
}

function parseMode(value) {
  if (value === null || value === 'worker') return 'worker';
  if (value === 'main') return 'main';
  throw new HttpError(400, 'Parameter mode môže byť len "worker" alebo "main"');
}

function findJob(id) {
  const job = JOB_ID.test(id) && jobs.get(id);
  if (!job) throw new HttpError(404, 'Úloha neexistuje');
  return job;
}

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
  const rows = parseRows(query.get('rows'));
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="transakcie-${rows}.csv"`,
  });
  await pipeline(Readable.from(sampleCsv(rows)), res);
});

// Nahratie CSV: telo požiadavky je priamo obsah súboru (Content-Type: text/csv).
router.post('/api/jobs', async (req, res, { query }) => {
  const mode = parseMode(query.get('mode')); // overiť ešte pred prijatím súboru
  // 503 + Retry-After = "teraz nie, skús o chvíľu" – klient (aj prehliadač) vie, kedy to skúsiť znova.
  if (jobs.queued >= MAX_QUEUED_JOBS || activeUploads >= MAX_CONCURRENT_UPLOADS) {
    throw new HttpError(503, 'Server je práve vyťažený, skús to o chvíľu', { 'Retry-After': '10' });
  }

  const id = randomUUID().slice(0, 8);
  const filePath = path.join(UPLOAD_DIR, `${id}.csv`);
  activeUploads++;
  let saved;
  try {
    saved = await saveUpload(req, filePath, { maxBytes: MAX_UPLOAD_BYTES });
  } finally {
    activeUploads--; // vo finally, aby sa počítadlo znížilo aj pri chybe
  }
  const { size, sha256 } = saved;

  const job = jobs.add({
    id,
    filePath,
    size,
    sha256,
    fileName: sanitizeFileName(query.get('name')),
    mode,
  });

  // 202 Accepted = "prijal som to, ale ešte to nie je hotové"
  sendJson(res, 202, job);
});

router.get('/api/jobs', (req, res) => sendJson(res, 200, jobs.list()));

router.get('/api/jobs/:id', (req, res, { params }) => {
  sendJson(res, 200, findJob(params.id));
});

router.get('/api/jobs/:id/report.csv', async (req, res, { params }) => {
  const job = findJob(params.id);
  if (!job.result) throw new HttpError(409, 'Report ešte nie je hotový');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="report-${job.id}.csv"`,
  });
  await pipeline(Readable.from(reportCsv(job.result)), res);
});

// Server-Sent Events: jedno dlho otvorené HTTP spojenie, cez ktoré server posiela aktualizácie.
// Jednoduchšie ako WebSocket, keď dáta tečú len smerom server → prehliadač.
router.get('/api/events', (req, res) => {
  // Každé SSE spojenie je otvorený socket + listener – bez stropu by sa dali vyčerpať.
  if (sseClients >= MAX_SSE_CLIENTS) {
    throw new HttpError(503, 'Príliš veľa otvorených spojení', { 'Retry-After': '30' });
  }
  sseClients++;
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
    sseClients--;
  });
});

// ── HTTP server ────────────────────────────────────────────────────────────────
// 🔒 Bezpečnostné hlavičky pre každú odpoveď (pri čistom node:http si ich musíme nastaviť sami).
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

const server = http.createServer(async (req, res) => {
  const started = performance.now();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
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
    sendJson(res, status, { error: status >= 500 && status !== 503 ? 'Interná chyba servera' : err.message }, err.headers);
  }
});

// 🔒 Timeouty proti "Slowloris" útoku (klient posiela hlavičky/dáta extrémne pomaly a drží spojenia).
server.headersTimeout = 20_000; // hlavičky musia prísť do 20 s
server.requestTimeout = 10 * 60_000; // celá požiadavka (aj 200 MB upload) do 10 min
server.timeout = 0; // nečinnosť socketu neriešime globálne – SSE spojenia sú dlho "tiché"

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
