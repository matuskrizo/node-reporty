import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isAllowedContentType, looksBinary, sanitizeFileName } from '../src/upload.js';

describe('kontroly uploadu', () => {
  test('povolí bežné typy, ktoré prehliadače posielajú pri .csv', () => {
    for (const t of ['text/csv', 'text/csv; charset=utf-8', 'TEXT/PLAIN', 'application/vnd.ms-excel', 'application/octet-stream']) {
      assert.ok(isAllowedContentType(t), t);
    }
  });

  test('odmietne iné typy aj chýbajúcu hlavičku', () => {
    for (const t of ['image/png', 'application/json', 'multipart/form-data; boundary=x', '', undefined]) {
      assert.equal(isAllowedContentType(t), false, String(t));
    }
  });

  test('rozpozná binárny súbor podľa nulového bajtu', () => {
    assert.equal(looksBinary(Buffer.from('date,amount\n2026-01-01,-5\n')), false);
    assert.equal(looksBinary(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00])), true); // začiatok PNG
    assert.equal(looksBinary(Buffer.from('Dátum;Suma\n14.03.2026;-12,50\n', 'utf8')), false); // diakritika nie je binárna
  });

  test('očistí názov súboru', () => {
    assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
    assert.equal(sanitizeFileName('C:\\Users\\matus\\výpis.csv'), 'výpis.csv');
    assert.equal(sanitizeFileName('report\u202Evsc.exe'), 'reportvsc.exe'); // bidi override preč
    assert.equal(sanitizeFileName('a'.repeat(300)).length, 100);
    assert.equal(sanitizeFileName(''), 'upload.csv');
    assert.equal(sanitizeFileName(null), 'upload.csv');
  });
});
