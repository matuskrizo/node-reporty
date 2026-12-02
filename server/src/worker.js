// Tento súbor beží v SAMOSTATNOM vlákne (worker thread) s vlastným event loopom.
// Hlavné vlákno medzitým pokojne vybavuje ďalšie HTTP požiadavky.
// Komunikácia s hlavným vláknom ide cez správy: parentPort.postMessage(...)
import { parentPort, workerData } from 'node:worker_threads';
import { processCsv } from './processor.js';

const result = await processCsv(workerData.filePath, {
  fileSize: workerData.fileSize,
  onProgress: (progress) => parentPort.postMessage({ type: 'progress', ...progress }),
});

parentPort.postMessage({ type: 'done', result });
// Ak processCsv vyhodí chybu, worker spadne a hlavné vlákno dostane udalosť 'error'.
