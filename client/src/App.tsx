import { useEffect, useRef, useState } from 'react';
import { api, type Job, type Report } from './api';
import { useHealth, useJobs } from './hooks';

const eur = new Intl.NumberFormat('sk-SK', { style: 'currency', currency: 'EUR' });
const num = new Intl.NumberFormat('sk-SK');
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

export function App() {
  const { jobs, connected } = useJobs();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = jobs.find((j) => j.id === selectedId) ?? jobs[0];

  return (
    <div className="page">
      <header className="topbar">
        <div>
          <h1>📊 Reporty</h1>
          <p className="muted">Spracovanie veľkých CSV · streamy · worker threads · Server-Sent Events</p>
        </div>
        <HealthPanel />
      </header>

      <UploadPanel onUploaded={setSelectedId} />

      <div className="layout">
        <section className="card">
          <h2>
            Úlohy <span className={`dot ${connected ? 'on' : ''}`} title={connected ? 'SSE pripojené' : 'odpojené'} />
          </h2>
          {jobs.length === 0 && <p className="muted">Zatiaľ nič. Nahraj CSV alebo skús ukážku.</p>}
          <ul className="jobs">
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} active={job.id === selected?.id} onClick={() => setSelectedId(job.id)} />
            ))}
          </ul>
        </section>

        <section>{selected ? <JobDetail job={selected} /> : <Intro />}</section>
      </div>
    </div>
  );
}

function HealthPanel() {
  const { health, history } = useHealth();
  if (!health) return <div className="health off">Server nebeží</div>;

  const max = Math.max(50, ...history);
  const points = history.map((v, i) => `${(i / 39) * 160},${40 - (v / max) * 38}`).join(' ');
  const lagClass = health.eventLoop.maxMs > 100 ? 'bad' : health.eventLoop.maxMs > 30 ? 'warn' : 'ok';

  return (
    <div className="health" title="Ako dlho musel čakať časovač, kým sa hlavné vlákno uvoľnilo (max za poslednú sekundu)">
      <div>
        <span className="label">Event loop lag</span>
        <strong className={lagClass}>{health.eventLoop.maxMs} ms</strong>
      </div>
      <svg width="160" height="40" viewBox="0 0 160 40">
        <polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
      <div>
        <span className="label">RAM</span>
        <strong>{health.memoryMb} MB</strong>
      </div>
      <div>
        <span className="label">Beží úloh</span>
        <strong>{health.runningJobs}</strong>
      </div>
    </div>
  );
}

function UploadPanel({ onUploaded }: { onUploaded: (id: string) => void }) {
  const [mode, setMode] = useState<'worker' | 'main'>('worker');
  const [rows, setRows] = useState(500_000);
  const [phase, setPhase] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const upload = async (file: Blob, name: string) => {
    setError(null);
    setPhase(`Nahrávam ${name} (${mb(file.size)})`);
    try {
      const job = await api.upload(file, name, mode, setUploadProgress);
      onUploaded(job.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPhase(null);
      setUploadProgress(0);
      if (fileInput.current) fileInput.current.value = '';
    }
  };

  const runSample = async () => {
    setError(null);
    setPhase(`Server generuje ${num.format(rows)} riadkov…`);
    const res = await fetch(`/api/sample.csv?rows=${rows}`);
    const blob = await res.blob();
    await upload(blob, `ukazka-${rows}.csv`);
  };

  return (
    <section className="card upload">
      <div className="upload-col">
        <h2>1. Nahraj CSV</h2>
        <p className="muted small">
          Stĺpce <code>date, description, amount, category</code> – alebo export z banky (oddeľovač <code>;</code>,
          dátum <code>DD.MM.RRRR</code>).
        </p>
        <input
          ref={fileInput}
          type="file"
          accept=".csv,text/csv"
          disabled={!!phase}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) upload(file, file.name);
          }}
        />
      </div>

      <div className="upload-col">
        <h2>…alebo vyskúšaj ukážku</h2>
        <div className="row">
          <select value={rows} onChange={(e) => setRows(Number(e.target.value))} disabled={!!phase}>
            <option value={100_000}>100 tisíc riadkov (~3,5 MB)</option>
            <option value={500_000}>500 tisíc riadkov (~18 MB)</option>
            <option value={1_000_000}>1 milión riadkov (~36 MB)</option>
            <option value={2_000_000}>2 milióny riadkov (~72 MB)</option>
          </select>
          <button onClick={runSample} disabled={!!phase}>
            Spustiť
          </button>
          <a className="small" href={`/api/sample.csv?rows=${rows}`}>
            stiahnuť CSV
          </a>
        </div>
      </div>

      <div className="upload-col">
        <h2>Kde spracovať?</h2>
        <label className="radio">
          <input type="radio" checked={mode === 'worker'} onChange={() => setMode('worker')} />
          <span>
            <strong>Worker thread</strong> <span className="muted small">– hlavné vlákno ostáva voľné</span>
          </span>
        </label>
        <label className="radio">
          <input type="radio" checked={mode === 'main'} onChange={() => setMode('main')} />
          <span>
            <strong>Hlavné vlákno</strong> <span className="muted small">– sleduj event loop lag hore ↗</span>
          </span>
        </label>
      </div>

      {phase && (
        <div className="phase">
          {phase}
          {uploadProgress > 0 && ` – ${Math.round(uploadProgress * 100)} %`}
          <Progress value={uploadProgress} />
        </div>
      )}
      {error && <p className="error phase">{error}</p>}
    </section>
  );
}

function JobRow({ job, active, onClick }: { job: Job; active: boolean; onClick: () => void }) {
  return (
    <li className={active ? 'active' : ''} onClick={onClick}>
      <div className="job-top">
        <strong className="truncate">{job.fileName}</strong>
        <StatusBadge status={job.status} />
      </div>
      <div className="muted small">
        {mb(job.size)} · {job.mode === 'worker' ? '🧵 worker' : '⚠️ hlavné vlákno'}
        {job.durationMs != null && ` · ${(job.durationMs / 1000).toFixed(2)} s`}
      </div>
      {job.status === 'processing' && <Progress value={job.progress} />}
    </li>
  );
}

function JobDetail({ job }: { job: Job }) {
  const [report, setReport] = useState<Report | null>(null);

  // Výsledok si dotiahneme, až keď je úloha hotová (cez SSE chodí len stav, nie celý report).
  useEffect(() => {
    setReport(null);
    if (job.status !== 'done') return;
    let cancelled = false;
    api.job(job.id).then((j) => !cancelled && setReport(j.result));
    return () => {
      cancelled = true;
    };
  }, [job.id, job.status]);

  if (job.status === 'failed') {
    return (
      <div className="card">
        <h2>{job.fileName}</h2>
        <p className="error">Spracovanie zlyhalo: {job.error}</p>
      </div>
    );
  }

  if (job.status !== 'done' || !report) {
    return (
      <div className="card">
        <h2>{job.fileName}</h2>
        <p className="muted">{job.status === 'queued' ? 'Čaká vo fronte…' : `Spracovávam… ${num.format(job.rows)} riadkov`}</p>
        <Progress value={job.progress} big />
      </div>
    );
  }

  const speed = job.durationMs ? Math.round(report.rows / (job.durationMs / 1000)) : 0;
  const maxCategory = Math.max(...report.categories.map((c) => Math.max(c.expense, c.income)), 1);
  const maxMonth = Math.max(...report.months.map((m) => Math.max(m.expense, m.income)), 1);

  return (
    <div className="detail">
      <div className="card detail-head">
        <div>
          <h2>{job.fileName}</h2>
          <p className="muted small">
            {report.dateRange.from} – {report.dateRange.to} · SHA-256 {job.sha256.slice(0, 12)}…
          </p>
        </div>
        <a className="button" href={`/api/jobs/${job.id}/report.csv`}>
          ⬇ Report do Excelu
        </a>
      </div>

      <div className="kpis">
        <Kpi label="Príjmy" value={eur.format(report.totals.income)} tone="pos" />
        <Kpi label="Výdavky" value={eur.format(report.totals.expense)} tone="neg" />
        <Kpi label="Bilancia" value={eur.format(report.totals.balance)} tone={report.totals.balance >= 0 ? 'pos' : 'neg'} />
        <Kpi
          label="Riadkov"
          value={num.format(report.rows)}
          sub={`${num.format(report.invalid)} neplatných · ${num.format(speed)} riadkov/s`}
        />
      </div>

      <div className="card">
        <h3>Kategórie</h3>
        <ul className="bars">
          {report.categories.map((c) => {
            const value = c.expense || c.income;
            return (
              <li key={c.name}>
                <span className="truncate">{c.name}</span>
                <div className="track">
                  <div className={`fill ${c.expense ? 'neg' : 'pos'}`} style={{ width: `${(value / maxCategory) * 100}%` }} />
                </div>
                <span className="amount">{eur.format(c.expense ? -c.expense : c.income)}</span>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="two">
        <div className="card">
          <h3>Mesiace</h3>
          <div className="months">
            {report.months.map((m) => (
              <div key={m.month} className="month" title={`${m.month}\nPríjmy: ${eur.format(m.income)}\nVýdavky: ${eur.format(m.expense)}`}>
                <div className="month-bars">
                  <div className="fill pos" style={{ height: `${(m.income / maxMonth) * 100}%` }} />
                  <div className="fill neg" style={{ height: `${(m.expense / maxMonth) * 100}%` }} />
                </div>
                <span>{m.month.slice(5)}</span>
              </div>
            ))}
          </div>
          <p className="muted small legend">
            <span className="sw pos" /> príjmy <span className="sw neg" /> výdavky
          </p>
        </div>

        <div className="card">
          <h3>Top 5 výdavkov</h3>
          <ul className="top-list">
            {report.topExpenses.map((t, i) => (
              <li key={i}>
                <div>
                  <strong>{t.description || '—'}</strong>
                  <div className="muted small">
                    {t.date} · {t.category}
                  </div>
                </div>
                <span className="neg-text">{eur.format(t.amount)}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

function Kpi({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'pos' | 'neg' }) {
  return (
    <div className="card kpi">
      <span className="label">{label}</span>
      <strong className={tone ? `${tone}-text` : ''}>{value}</strong>
      {sub && <span className="muted small">{sub}</span>}
    </div>
  );
}

function Progress({ value, big }: { value: number; big?: boolean }) {
  return (
    <div className={`progress ${big ? 'big' : ''}`}>
      <div style={{ width: `${Math.round(value * 100)}%` }} />
    </div>
  );
}

function StatusBadge({ status }: { status: Job['status'] }) {
  const label = { queued: 'vo fronte', processing: 'beží', done: 'hotovo', failed: 'chyba' }[status];
  return <span className={`badge ${status}`}>{label}</span>;
}

function Intro() {
  return (
    <div className="card muted intro">
      <p>
        <strong>Čo sa tu deje?</strong> Súbor tečie do servera ako <em>stream</em> (nikdy nie je celý v pamäti), server
        odpovie hneď <code>202 Accepted</code> a výpočet beží vo <em>worker threade</em>. Priebeh ti server posiela cez{' '}
        <em>Server-Sent Events</em>.
      </p>
      <p>Skús spustiť 2 milióny riadkov najprv vo workeri a potom v hlavnom vlákne – a sleduj graf vpravo hore.</p>
    </div>
  );
}
