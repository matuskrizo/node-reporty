import { EventEmitter } from 'node:events';
import { rm } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import { processCsv } from './processor.js';

const MAX_JOBS_KEPT = 20;

const FRIENDLY_ERRORS = {
  ERR_WORKER_OUT_OF_MEMORY: 'Spracovanie prekročilo pamäťový limit (je v súbore extrémne dlhý riadok?)',
};

/**
 * Jednoduchá fronta úloh (job queue).
 *
 * 💡 V praxi: dlhé operácie (reporty, exporty, spracovanie videa, posielanie mailov) sa
 * nerobia priamo v HTTP požiadavke. Server úlohu prijme (202 Accepted), zaradí do fronty
 * a klient sleduje priebeh. Vo väčších appkách to robí napr. BullMQ + Redis.
 *
 * JobManager je EventEmitter → kto chce (napr. SSE spojenie), počúva udalosť 'update'.
 */
export class JobManager extends EventEmitter {
  #jobs = new Map();
  #queue = [];
  #running = 0;
  #concurrency;
  #timeoutMs;
  #memoryLimitMb;

  /**
   * @param {object} options
   * @param {number} options.concurrency  koľko úloh beží naraz
   * @param {number} options.timeoutMs    po koľkých ms sa úloha natvrdo zastaví
   * @param {number} options.memoryLimitMb  max. heap jedného workera
   */
  constructor({ concurrency = 2, timeoutMs = 2 * 60_000, memoryLimitMb = 256 } = {}) {
    super();
    this.#concurrency = concurrency;
    this.#timeoutMs = timeoutMs;
    this.#memoryLimitMb = memoryLimitMb;
    this.setMaxListeners(100); // každý otvorený prehliadač = 1 listener
  }

  get running() {
    return this.#running;
  }

  get queued() {
    return this.#queue.length;
  }

  list() {
    return [...this.#jobs.values()].reverse().map((job) => toPublic(job));
  }

  get(id) {
    const job = this.#jobs.get(id);
    return job && toPublic(job, { withResult: true });
  }

  add({ id, fileName, filePath, size, sha256, mode }) {
    const job = {
      id,
      fileName,
      filePath,
      size,
      sha256,
      mode, // 'worker' | 'main'
      status: 'queued',
      progress: 0,
      rows: 0,
      createdAt: new Date().toISOString(),
      startedAt: null,
      durationMs: null,
      error: null,
      result: null,
    };
    this.#jobs.set(id, job);
    this.#queue.push(job);
    this.#prune();
    this.#emitUpdate(job);
    this.#next();
    return toPublic(job);
  }

  #next() {
    while (this.#running < this.#concurrency && this.#queue.length) {
      this.#start(this.#queue.shift());
    }
  }

  #start(job) {
    this.#running++;
    job.status = 'processing';
    job.startedAt = new Date().toISOString();
    const started = performance.now();
    this.#emitUpdate(job);

    let settled = false;
    let timer;
    const finish = (patch) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      Object.assign(job, patch, { durationMs: Math.round(performance.now() - started) });
      if (job.status === 'done') job.progress = 1;
      this.#running--;
      rm(job.filePath, { force: true }).catch(() => {}); // nahratý súbor už netreba
      this.#emitUpdate(job);
      this.#next();
    };

    const onProgress = ({ rows, progress }) => {
      job.rows = rows;
      job.progress = progress;
      this.#emitUpdate(job);
    };

    if (job.mode === 'main') {
      // Spracovanie priamo v hlavnom vlákne – pre porovnanie. Sleduj "event loop lag" v hlavičke appky.
      // Pozn.: tu nemáme ako vynútiť pamäťový ani časový limit – ďalší dôvod, prečo ťažkú prácu dávať do workera.
      processCsv(job.filePath, { fileSize: job.size, onProgress }).then(
        (result) => finish({ status: 'done', result, rows: result.rows }),
        (err) => finish({ status: 'failed', error: err.message }),
      );
      return;
    }

    const worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: { filePath: job.filePath, fileSize: job.size },
      // Strop haldy workera ako dodatočná poistka: ak ho prekročí, spadne len worker, nie celý server.
      // ⚠️ Pozor: pri testoch na Node 22.23 sa tento limit v praxi neuplatnil. Preto sa naň nespoliehame
      // a skutočnú ochranu robia explicitné limity v processor.js (dĺžka riadku, počet kategórií/mesiacov).
      resourceLimits: { maxOldGenerationSizeMb: this.#memoryLimitMb },
    });

    // 🔒 Časový limit: zaseknutá alebo extrémne pomalá úloha neblokuje frontu donekonečna.
    timer = setTimeout(() => {
      finish({ status: 'failed', error: `Spracovanie trvalo dlhšie ako ${Math.round(this.#timeoutMs / 1000)} s` });
      worker.terminate();
    }, this.#timeoutMs);

    worker.on('message', (msg) => {
      if (msg.type === 'progress') onProgress(msg);
      if (msg.type === 'done') finish({ status: 'done', result: msg.result, rows: msg.result.rows });
    });
    worker.on('error', (err) => finish({ status: 'failed', error: FRIENDLY_ERRORS[err.code] ?? err.message }));
    worker.on('exit', (code) => {
      if (code !== 0) finish({ status: 'failed', error: `Worker skončil s kódom ${code}` });
    });
  }

  #emitUpdate(job) {
    this.emit('update', toPublic(job));
  }

  /** Staré dokončené úlohy zahodíme, aby pamäť nerástla donekonečna. */
  #prune() {
    for (const [id, job] of this.#jobs) {
      if (this.#jobs.size <= MAX_JOBS_KEPT) break;
      if (job.status === 'done' || job.status === 'failed') this.#jobs.delete(id);
    }
  }
}

function toPublic(job, { withResult = false } = {}) {
  // eslint-disable-next-line no-unused-vars
  const { filePath, result, ...rest } = job;
  return withResult ? { ...rest, result } : rest;
}
