import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError } from './http-utils.js';

// Prehliadače posielajú pri .csv rôzne typy (Windows s Excelom napr. application/vnd.ms-excel).
const ALLOWED_CONTENT_TYPES = new Set([
  'text/csv',
  'text/plain',
  'application/csv',
  'application/vnd.ms-excel',
  'application/octet-stream',
]);

export function isAllowedContentType(header) {
  const type = String(header ?? '').split(';')[0].trim().toLowerCase();
  return ALLOWED_CONTENT_TYPES.has(type);
}

/**
 * Textový súbor nikdy neobsahuje nulový bajt – obrázky, PDF, ZIP či .xlsx áno.
 * Stačí pozrieť prvých pár kB (rovnako to robí napr. git pri rozpoznávaní binárnych súborov).
 */
export function looksBinary(chunk) {
  return chunk.subarray(0, 8192).includes(0);
}

/**
 * Názov súboru od klienta je len "dekorácia" – nikdy z neho neskladáme cestu na disku
 * (súbor ukladáme pod náhodným ID). Aj tak ho očistíme, lebo sa zobrazuje v UI a logoch:
 * žiadne cesty (../../etc/passwd), riadiace ani neviditeľné znaky, rozumná dĺžka.
 */
export function sanitizeFileName(name) {
  const clean = String(name ?? '')
    .split(/[\\/]/)
    .pop()
    .normalize('NFC')
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, 100);
  return clean || 'upload.csv';
}

/**
 * Uloží telo požiadavky (nahrávaný súbor) na disk.
 *
 * 💡 Toto je jadro toho, prečo je Node dobrý na I/O:
 * `req` je Readable stream. Dáta tečú  sieť → meter → disk  po kúskoch (typicky 64 kB),
 * takže 2 GB súbor zaberie v RAM len pár desiatok kB. `pipeline` navyše rieši
 * backpressure (ak disk nestíha, prestane čítať zo siete) a pri chybe všetko upratá.
 */
export async function saveUpload(req, filePath, { maxBytes }) {
  if (!isAllowedContentType(req.headers['content-type'])) {
    throw new HttpError(415, 'Očakávam CSV súbor (Content-Type: text/csv)');
  }
  const declared = Number(req.headers['content-length']);
  if (declared > maxBytes) {
    throw new HttpError(413, `Súbor je príliš veľký (max. ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  }

  const hash = createHash('sha256');
  let size = 0;

  // Vlastný Transform stream: počíta veľkosť a SHA-256 "za letu" a dáta posiela ďalej bez zmeny.
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      if (size === 0 && looksBinary(chunk)) {
        return callback(new HttpError(415, 'Súbor nevyzerá ako textové CSV (je to obrázok, PDF alebo .xlsx?)'));
      }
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
