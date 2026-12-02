import { useEffect, useState } from 'react';
import { api, type Health, type Job } from './api';

/**
 * Živý zoznam úloh cez Server-Sent Events.
 * EventSource sa pri výpadku servera sám znova pripojí – a server pošle nový 'snapshot'.
 */
export function useJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const source = new EventSource('/api/events');
    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);

    source.addEventListener('snapshot', (e) => setJobs(JSON.parse(e.data)));
    source.addEventListener('update', (e) => {
      const job: Job = JSON.parse(e.data);
      setJobs((prev) => {
        const exists = prev.some((j) => j.id === job.id);
        return exists ? prev.map((j) => (j.id === job.id ? job : j)) : [job, ...prev];
      });
    });

    return () => source.close();
  }, []);

  return { jobs, connected };
}

/** Každú sekundu sa opýta servera na zdravie; drží históriu event loop lagu pre graf. */
export function useHealth(samples = 40) {
  const [health, setHealth] = useState<Health | null>(null);
  const [history, setHistory] = useState<number[]>([]);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        const h = await api.health();
        if (cancelled) return;
        setHealth(h);
        setHistory((prev) => [...prev, h.eventLoop.maxMs].slice(-samples));
      } catch {
        if (!cancelled) setHealth(null);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [samples]);

  return { health, history };
}
