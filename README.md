# 📊 Reporty – spracovanie veľkých CSV na pozadí

Nahráš CSV s transakciami (aj milióny riadkov, alebo export z banky) → server ho spracuje na pozadí a ty
naživo sleduješ priebeh. Na konci uvidíš príjmy/výdavky po kategóriách a mesiacoch a stiahneš si report do Excelu.

**Toto je tretí typický use-case Node.js:** importy, exporty, reporty a iné dlhé úlohy, ktoré nesmú zablokovať server.
A zámerne je **bez Expressu a bez jedinej npm závislosti** na serveri – iba vstavané moduly Node.

```bash
npm install
npm run dev      # → http://localhost:5175
```

**Ako to vyskúšať:** vyber „2 milióny riadkov“ a klikni *Spustiť* – najprv s **Worker thread**, potom s
**Hlavné vlákno**. Sleduj graf *Event loop lag* vpravo hore: pri hlavnom vlákne vyskočí, lebo server je počas
výpočtu zaneprázdnený a pomalšie odpovedá všetkým ostatným. To je najdôležitejšia lekcia o Node.js.

## Ako to funguje

```
React ──POST /api/jobs (telo = súbor)──▶ stream ──▶ [veľkosť + SHA-256] ──▶ disk (tmp)
      ◀──202 Accepted { id }──────────────┘
                                          JobManager (fronta, max 2 naraz)
                                               │  new Worker('worker.js')
                                               ▼
                                          worker thread: číta súbor po riadkoch, počíta
                                               │  postMessage({ progress })
                                               ▼
React ◀══ GET /api/events (SSE) ══════ EventEmitter 'update'
React ──GET /api/jobs/:id──▶ výsledok   ·   GET /api/jobs/:id/report.csv ──▶ stream do Excelu
```

## Kde v kóde nájdeš Node.js v praxi

| Koncept | Súbor | Prečo sa to robí |
|---------|-------|------------------|
| `node:http` bez frameworku, vlastný router | `server/src/index.js`, `http-utils.js` | uvidíš, čo robí Express za teba (routing, JSON, statické súbory) |
| Upload ako stream + `pipeline` | `server/src/upload.js` | 200 MB súbor zaberie v RAM pár kB; backpressure; upratanie pri chybe |
| Vlastný `Transform` stream | `server/src/upload.js` | počíta veľkosť a SHA-256 „za letu“, odmietne príliš veľký súbor |
| Čítanie po riadkoch (`readline`) | `server/src/processor.js` | konštantná pamäť bez ohľadu na veľkosť súboru |
| **Worker threads** | `server/src/jobs.js`, `worker.js` | CPU práca vo vedľajšom vlákne → hlavné vlákno obsluhuje ďalšie požiadavky |
| Job queue + `202 Accepted` | `server/src/jobs.js`, `index.js` | dlhé úlohy sa nerobia „v requeste“; obmedzený počet naraz |
| `EventEmitter` | `server/src/jobs.js` | JobManager hlási zmeny, SSE spojenia ich počúvajú (a odhlásia sa pri zatvorení) |
| **Server-Sent Events** | `server/src/index.js` (`/api/events`) | jednosmerný „push“ zo servera, jednoduchší ako WebSocket |
| Generátor → `Readable.from` | `server/src/sample.js`, `index.js` | 2 mil. riadkov CSV bez toho, aby boli v pamäti |
| Delenie CPU práce + `setImmediate` | `server/src/sample.js` | ⚠️ reálny bug, ktorý sme tu opravili – prečítaj si komentár |
| `monitorEventLoopDelay` | `server/src/index.js` | metrika, ktorú v produkcii sleduješ (Grafana, Datadog…) |
| Peniaze v centoch | `server/src/processor.js` | `0.1 + 0.2 !== 0.3` – sčítavanie floatov by dalo nepresné sumy |
| Ochrana pred path traversal | `server/src/http-utils.js` | `/../../etc/passwd` nesmie prejsť |
| `os.tmpdir()`, mazanie dočasných súborov | `server/src/index.js`, `jobs.js` | upratovanie po sebe |

Na strane Reactu: `EventSource` v hooku `useJobs` (sám sa znova pripojí po reštarte servera), upload cez
`XMLHttpRequest` kvôli priebehu nahrávania (fetch to zatiaľ nevie) a jednoduché grafy čisto v CSS/SVG.

## Úlohy na rozšírenie

1. **Zrušenie úlohy** – tlačidlo „Zrušiť“ → `POST /api/jobs/:id/cancel` → `worker.terminate()`.
2. **Perzistencia úloh** – po reštarte servera úlohy zmiznú. Ulož ich (napr. SQLite z projektu 1).
3. **Pool workerov** – namiesto nového workera pre každú úlohu ich drž pripravené (alebo použi balík `piscina`).
4. **Detekcia duplicitného súboru** – SHA-256 už máš; ak rovnaký súbor už bol spracovaný, vráť hneď výsledok.
5. **Excel výstup** – namiesto CSV generuj skutočné `.xlsx` (balík `exceljs` má streamovací zapisovač).
6. **Experiment:** v `processor.js` zmeň `highWaterMark` na 64 kB a na 8 MB a spusti 2 mil. riadkov v hlavnom vlákne. Ako sa zmení event loop lag a prečo?
