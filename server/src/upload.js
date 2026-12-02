import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './http-utils.js';

/**
 * Uloží telo požiadavky (nahrávaný súbor) na disk.
 *
 * 💡 Toto je jadro toho, prečo je Node dobrý na I/O:
 * `req` je Readable stream. Dáta tečú  sieť → meter → disk  po kúskoch (typicky 64 kB),
 * takže 2 GB súbor zaberie v RAM len pár desiatok kB. `pipeline` navyše rieši
 * backpressure (ak disk nestíha, prestane čítať zo siete) a pri chybe všetko upratá.
 */
export async function saveUpload(req, filePath, { maxBytes }) {
  const declared = Number(req.headers['content-length']);
  if (declared > maxBytes) {
    throw new HttpError(413, `Súbor je príliš veľký (max. ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  }

  const hash = createHash('sha256');
  let size = 0;

  // Vlastný Transform stream: počíta veľkosť a SHA-256 "za letu" a dáta posiela ďalej bez zmeny.
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > maxBytes) return callback(new HttpError(413, 'Súbor je príliš veľký'));
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(req, meter, createWriteStream(filePath));
  } catch (err) {
    await rm(filePath, { force: true }); // nedokončený súbor zmažeme
    throw err;
  }

  if (size === 0) {
    await rm(filePath, { force: true });
    throw new HttpError(400, 'Súbor je prázdny');
  }

  return { size, sha256: hash.digest('hex') };
}
