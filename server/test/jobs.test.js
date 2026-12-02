import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { after, before, describe, test } from 'node:test';
import { JobManager } from '../src/jobs.js';
import { sampleCsv } from '../src/sample.js';

/** Počká, kým úloha skončí (done/failed), a vráti jej finálny stav. */
const waitForJob = (manager, id) =>
  new Promise((resolve) => {
    const onUpdate = (job) => {
      if (job.id === id && (job.status === 'done' || job.status === 'failed')) {
        manager.off('update', onUpdate);
        resolve(job);
      }
    };
    manager.on('update', onUpdate);
  });

describe('JobManager', () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'reporty-test-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  async function makeFile(name, source) {
    const filePath = path.join(dir, name);
    await pipeline(Readable.from(source), createWriteStream(filePath));
    return { filePath, size: (await stat(filePath)).size };
  }

  const add = async (manager, id, file) => {
    const done = waitForJob(manager, id);
    manager.add({ id, fileName: `${id}.csv`, sha256: 'x', mode: 'worker', ...file });
    return done;
  };

  test('chyba vo workeri nezhodí hlavný proces', async () => {
    const file = await makeFile('no-header.csv', ['foo,bar\n1,2\n']);
    const job = await add(new JobManager(), 'no-header', file);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /chýba stĺpec/);
  });

  test('spracuje súbor vo workeri', async () => {
    const file = await makeFile('ok.csv', sampleCsv(20_000));
    const job = await add(new JobManager(), 'ok', file);
    assert.equal(job.status, 'done');
    assert.ok(job.rows > 19_000);
  });

  test('zastaví úlohu po časovom limite', async () => {
    const file = await makeFile('slow.csv', sampleCsv(300_000));
    const job = await add(new JobManager({ timeoutMs: 20 }), 'slow', file);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /dlhšie ako/);
  });

  test('extrémne dlhý riadok zastaví hneď, bez načítania do pamäte', async () => {
    async function* hugeLine() {
      yield 'date,amount\n';
      for (let i = 0; i < 80; i++) yield 'x'.repeat(1024 * 1024); // 80 MB bez jediného \n
    }
    const file = await makeFile('huge-line.csv', hugeLine());
    const job = await add(new JobManager(), 'huge-line', file);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /Riadok 2 je dlhší/);
  });

  test('príliš veľa rôznych kategórií ukončí úlohu zrozumiteľnou chybou', async () => {
    async function* manyCategories() {
      yield 'date,amount,category\n';
      for (let i = 0; i < 1000; i++) yield `2026-01-01,-1,kategoria-${i}\n`;
    }
    const file = await makeFile('categories.csv', manyCategories());
    const job = await add(new JobManager(), 'categories', file);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /viac ako 500 rôznych kategórií/);
  });
});
