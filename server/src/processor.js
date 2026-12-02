import { createReadStream } from 'node:fs';

// 🔒 Najdlhší povolený riadok. Bežný riadok výpisu má pár sto znakov.
export const MAX_LINE_LENGTH = 64 * 1024;
// 🔒 Počet rôznych kategórií a mesiacov určuje, koľko pamäte zaberú výsledky. Bez stropu by súbor
// s miliónom unikátnych kategórií nafúkol pamäť aj veľkosť odpovede pre prehliadač.
export const MAX_CATEGORIES = 500;
export const MAX_MONTHS = 600; // 50 rokov

/**
 * Prečíta CSV s transakciami a spočíta štatistiky.
 * Funguje s ukážkovým súborom aj s bežným exportom z banky (oddeľovač ; a desatinná čiarka).
 *
 * Súbor sa číta streamom po riadkoch → pamäť je konštantná bez ohľadu na veľkosť súboru.
 * Výpočet je ale CPU práca, preto ho štandardne púšťame vo worker vlákne (viď worker.js).
 */
export async function processCsv(filePath, { fileSize, onProgress = () => {} }) {
  const input = createReadStream(filePath, { highWaterMark: 1024 * 1024, encoding: 'utf8' });

  let separator = null;
  let columns = null;
  let rows = 0;
  let invalid = 0;
  let income = 0; // v centoch – s desatinnými číslami by sa sčítaním hromadili chyby (0.1 + 0.2 !== 0.3)
  let expense = 0;
  let minDate = null;
  let maxDate = null;
  const categories = new Map();
  const months = new Map();
  let topExpenses = [];
  let lastProgressAt = 0;

  for await (const batch of readLines(input)) {
    for (const rawLine of batch) {
      if (!rawLine.trim()) continue;

      if (!columns) {
        const headerLine = rawLine.replace(/^﻿/, ''); // BOM, ktorý pridáva Excel
        separator = headerLine.includes(';') ? ';' : ',';
        columns = resolveColumns(splitCsvLine(headerLine, separator));
        continue;
      }

      const fields = splitCsvLine(rawLine, separator);
      const date = parseDate(fields[columns.date]);
      const amount = parseAmount(fields[columns.amount]);
      if (!date || amount === null) {
        invalid++;
        continue;
      }

      rows++;
      const cents = Math.round(amount * 100);
      const category = (columns.category >= 0 && fields[columns.category]?.trim()) || 'Nezaradené';
      const month = date.slice(0, 7);

      if (!categories.has(category) && categories.size >= MAX_CATEGORIES) {
        throw new Error(`Súbor má viac ako ${MAX_CATEGORIES} rôznych kategórií – je stĺpec s kategóriou správny?`);
      }
      if (!months.has(month) && months.size >= MAX_MONTHS) {
        throw new Error(`Transakcie pokrývajú viac ako ${MAX_MONTHS} mesiacov – skontroluj stĺpec s dátumom`);
      }
      const cat = categories.get(category) ?? { name: category.slice(0, 100), income: 0, expense: 0, count: 0 };
      const mon = months.get(month) ?? { month, income: 0, expense: 0, count: 0 };
      cat.count++;
      mon.count++;
      if (cents >= 0) {
        income += cents;
        cat.income += cents;
        mon.income += cents;
      } else {
        expense += -cents;
        cat.expense += -cents;
        mon.expense += -cents;
        if (topExpenses.length < 5 || cents < topExpenses.at(-1).cents) {
          const description = columns.description >= 0 ? fields[columns.description]?.trim() : '';
          topExpenses.push({ date, description, category, cents });
          topExpenses = topExpenses.sort((a, b) => a.cents - b.cents).slice(0, 5);
        }
      }
      categories.set(category, cat);
      months.set(month, mon);

      if (!minDate || date < minDate) minDate = date;
      if (!maxDate || date > maxDate) maxDate = date;

      // Priebežný stav posielame max. ~10× za sekundu – inak by sme zahltili posielanie správ.
      if ((rows & 1023) === 0) {
        const now = Date.now();
        if (now - lastProgressAt > 100) {
          lastProgressAt = now;
          onProgress({ rows, progress: Math.min(1, input.bytesRead / fileSize) });
        }
      }
    }
  }

  if (!columns) throw new Error('Súbor neobsahuje žiadne riadky');
  onProgress({ rows, progress: 1 });

  const euros = (c) => c / 100;
  return {
    rows,
    invalid,
    dateRange: { from: minDate, to: maxDate },
    totals: { income: euros(income), expense: euros(expense), balance: euros(income - expense) },
    categories: [...categories.values()]
      .map((c) => ({ ...c, income: euros(c.income), expense: euros(c.expense) }))
      .sort((a, b) => b.expense - a.expense),
    months: [...months.values()]
      .map((m) => ({ ...m, income: euros(m.income), expense: euros(m.expense) }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    topExpenses: topExpenses.map(({ cents, ...rest }) => ({ ...rest, amount: euros(cents) })),
  };
}

// ── Pomocné funkcie ────────────────────────────────────────────────────────────

/**
 * Rozdelí stream na riadky (po dávkach – jedna dávka = riadky z jedného 1 MB kúsku súboru).
 *
 * Prečo nie node:readline? Ten si riadok skladá v pamäti, kým nenájde \n – súbor so 150 MB
 * na jednom riadku by tak zabral stovky MB (a to mimo limitu haldy workera!). Tu si držíme
 * najviac MAX_LINE_LENGTH znakov nedokončeného riadku a pri prekročení končíme chybou.
 * `encoding: 'utf8'` na streame zaručí, že sa viacbajtové znaky (š, €) nerozseknú medzi kúskami.
 */
async function* readLines(input) {
  let rest = '';
  let lineNumber = 0;
  for await (const chunk of input) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    for (const line of parts) {
      lineNumber++;
      if (line.length > MAX_LINE_LENGTH) throw lineTooLong(lineNumber);
    }
    if (rest.length > MAX_LINE_LENGTH) throw lineTooLong(lineNumber + 1);
    yield parts.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  }
  if (rest) yield [rest.endsWith('\r') ? rest.slice(0, -1) : rest];
}

function lineTooLong(lineNumber) {
  return new Error(`Riadok ${lineNumber} je dlhší ako ${MAX_LINE_LENGTH / 1024} kB – toto nevyzerá ako CSV s transakciami`);
}

const COLUMN_NAMES = {
  date: ['date', 'datum', 'datum transakcie', 'datum zauctovania', 'booking date'],
  amount: ['amount', 'suma', 'ciastka', 'castka', 'suma transakcie'],
  description: ['description', 'popis', 'obchodnik', 'protistrana', 'nazov protistrany', 'poznamka'],
  category: ['category', 'kategoria'],
};

const normalize = (s) =>
  s.trim().toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');

function resolveColumns(header) {
  const names = header.map(normalize);
  const find = (key) => names.findIndex((n) => COLUMN_NAMES[key].includes(n));
  const columns = { date: find('date'), amount: find('amount'), description: find('description'), category: find('category') };
  if (columns.date < 0 || columns.amount < 0) {
    throw new Error(`V hlavičke chýba stĺpec s dátumom alebo sumou. Našiel som: ${header.join(', ')}`);
  }
  return columns;
}

/** Rozdelí riadok CSV, pričom rešpektuje úvodzovky: "Billa, a.s.",-12.5 → 2 polia. */
export function splitCsvLine(line, sep) {
  if (!line.includes('"')) return line.split(sep); // rýchla cesta pre bežné riadky
  const out = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      out.push(field);
      field = '';
    } else field += ch;
  }
  out.push(field);
  return out;
}

/** "2026-03-14" alebo "14.03.2026" → "2026-03-14" */
function parseDate(value) {
  const v = value?.trim();
  if (!v) return null;
  let m = v.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = v.match(/^(\d{1,2})\.\s?(\d{1,2})\.\s?(\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

/** "-1 234,56" / "-1234.56" / "1.234,56" → číslo */
function parseAmount(value) {
  let v = value?.trim().replace(/[\s €]/g, '');
  if (!v) return null;
  // Desatinný oddeľovač je ten, ktorý je v čísle posledný (1.234,56 vs 1,234.56).
  if (v.lastIndexOf(',') > v.lastIndexOf('.')) v = v.replace(/\./g, '').replace(',', '.');
  else v = v.replace(/,/g, '');
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
