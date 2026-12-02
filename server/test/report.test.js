import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { csvCell, reportCsv } from '../src/report.js';

describe('report CSV', () => {
  test('neutralizuje vzorce (formula injection)', () => {
    assert.equal(csvCell('=HYPERLINK("https://zly.sk","Klik")'), `"'=HYPERLINK(""https://zly.sk"",""Klik"")"`);
    assert.equal(csvCell('+421 900 000 000'), "'+421 900 000 000");
    assert.equal(csvCell('@SUM(A1:A9)'), "'@SUM(A1:A9)");
    assert.equal(csvCell('-cmd'), "'-cmd");
  });

  test('obalí bunky s oddeľovačom a úvodzovkami', () => {
    assert.equal(csvCell('Billa; a.s.'), '"Billa; a.s."');
    assert.equal(csvCell('Bistro "U nás"'), '"Bistro ""U nás"""');
    assert.equal(csvCell('Potraviny'), 'Potraviny');
    assert.equal(csvCell(42), '42');
  });

  test('čísla ostanú číslami, aj záporné', () => {
    assert.equal(csvCell('-12,50'), '-12,50');
    assert.equal(csvCell('-12,50+A1'), "'-12,50+A1");
  });

  test('vygeneruje celý report s ošetrenými názvami', () => {
    const csv = [
      ...reportCsv({
        rows: 2,
        totals: { income: 0, expense: 12.5 },
        categories: [{ name: '=1+1', income: 0, expense: 12.5, count: 2 }],
        months: [{ month: '2026-01', income: 0, expense: 12.5, count: 2 }],
      }),
    ].join('');
    assert.ok(csv.startsWith('﻿'));
    assert.match(csv, /^Kategória;'=1\+1;0,00;12,50;2$/m);
    assert.match(csv, /^Spolu;;0,00;12,50;2$/m);
  });
});
