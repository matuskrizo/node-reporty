import { setImmediate as yieldToEventLoop } from 'node:timers/promises';

// Generátor ukážkových transakcií. Generátor vyrába dáta "na požiadanie",
// takže aj CSV s 2 miliónmi riadkov sa dá poslať bez toho, aby bolo celé naraz v pamäti.

const MERCHANTS = [
  // [popis, kategória, min €, max €, váha (ako často sa vyskytuje)]
  ['Lidl', 'Potraviny', 5, 90, 14],
  ['Tesco', 'Potraviny', 5, 120, 10],
  ['Billa', 'Potraviny', 3, 60, 10],
  ['Kaufland', 'Potraviny', 10, 140, 8],
  ['Wolt', 'Reštaurácie', 9, 40, 6],
  ['Bistro pri rohu', 'Reštaurácie', 6, 18, 8],
  ['Starbucks', 'Reštaurácie', 3, 9, 6],
  ['Slovnaft', 'Doprava', 25, 80, 5],
  ['Bolt', 'Doprava', 4, 22, 6],
  ['ZSSK', 'Doprava', 3, 35, 3],
  ['Nájom', 'Bývanie', 550, 650, 1],
  ['ZSE elektrina', 'Bývanie', 40, 75, 1],
  ['O2 internet', 'Bývanie', 20, 30, 1],
  ['Netflix', 'Zábava', 12, 14, 1],
  ['Spotify', 'Zábava', 6, 11, 1],
  ['Cinema City', 'Zábava', 8, 30, 2],
  ['Steam', 'Zábava', 5, 60, 2],
  ['Dr.Max', 'Zdravie', 3, 45, 3],
  ['Zubár', 'Zdravie', 40, 180, 1],
  ['Decathlon', 'Oblečenie', 15, 120, 2],
  ['Zara', 'Oblečenie', 20, 90, 2],
  ['Výplata – ACME s.r.o.', 'Príjem', 1800, 2400, 1],
  ['Freelance projekt', 'Príjem', 150, 900, 1],
];

const totalWeight = MERCHANTS.reduce((s, m) => s + m[4], 0);

function pickMerchant() {
  let r = Math.random() * totalWeight;
  for (const m of MERCHANTS) if ((r -= m[4]) < 0) return m;
  return MERCHANTS[0];
}

export async function* sampleCsv(rowCount) {
  yield 'date,description,amount,category\n';
  const end = Date.now();
  const start = end - 365 * 86_400_000;
  let batch = [];

  for (let i = 0; i < rowCount; i++) {
    if (i > 0 && i % 5000 === 0) {
      batch.push('toto,nie je,platný,riadok'); // zopár chybných riadkov – parser ich má spočítať
    } else {
      const [description, category, min, max] = pickMerchant();
      const date = new Date(start + Math.random() * (end - start)).toISOString().slice(0, 10);
      const value = (min + Math.random() * (max - min)).toFixed(2);
      const amount = category === 'Príjem' ? value : `-${value}`;
      batch.push(`${date},${description},${amount},${category}`);
    }
    // Posielame po 1000 riadkoch – menej malých kúskov = rýchlejšie.
    if (batch.length === 1000) {
      yield batch.join('\n') + '\n';
      batch = [];
      // ⚠️ Reálny "gotcha": bez tohto riadku (so synchrónnym function*) Node vygeneroval celý súbor
      // jedným ťahom a event loop bol ~1 s zablokovaný – server medzitým neodpovedal NIKOMU.
      // Stream síce rieši pamäť, ale CPU prácu treba deliť na kúsky a pustiť medzi nimi event loop.
      await yieldToEventLoop();
    }
  }
  if (batch.length) yield batch.join('\n') + '\n';
}
