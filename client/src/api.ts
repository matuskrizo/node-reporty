export type JobStatus = 'queued' | 'processing' | 'done' | 'failed';

export type Job = {
  id: string;
  fileName: string;
  size: number;
  sha256: string;
  mode: 'worker' | 'main';
  status: JobStatus;
  progress: number;
  rows: number;
  createdAt: string;
  durationMs: number | null;
  error: string | null;
};

export type Report = {
  rows: number;
  invalid: number;
  dateRange: { from: string | null; to: string | null };
  totals: { income: number; expense: number; balance: number };
  categories: { name: string; income: number; expense: number; count: number }[];
  months: { month: string; income: number; expense: number; count: number }[];
  topExpenses: { date: string; description: string; category: string; amount: number }[];
};

export type Health = {
  uptimeSeconds: number;
  memoryMb: number;
  eventLoop: { p99Ms: number; maxMs: number };
  runningJobs: number;
  cpus: number;
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

export const api = {
  health: () => getJson<Health>('/api/health'),
  job: (id: string) => getJson<Job & { result: Report | null }>(`/api/jobs/${id}`),

  /**
   * Nahratie súboru. XMLHttpRequest namiesto fetch, lebo fetch zatiaľ nevie
   * hlásiť priebeh UPLOADU (download áno, upload nie).
   */
  upload(file: Blob, name: string, mode: 'worker' | 'main', onProgress: (p: number) => void) {
    return new Promise<Job>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/jobs?name=${encodeURIComponent(name)}&mode=${mode}`);
      xhr.setRequestHeader('Content-Type', 'text/csv');
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
      xhr.onload = () => {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 400) reject(new Error(data.error ?? `HTTP ${xhr.status}`));
        else resolve(data);
      };
      xhr.onerror = () => reject(new Error('Spojenie so serverom zlyhalo'));
      xhr.send(file);
    });
  },
};
