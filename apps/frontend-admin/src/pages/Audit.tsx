import { useEffect, useState } from 'react';
import { api, messageOf, type AuditEntryView, type AuditPage } from '../api';
import { Notice } from '../components/Notice';
import { fmtDateTime } from '../format';

const PAGE = 100;

function Json({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="muted">—</span>;
  return <code className="json">{JSON.stringify(value)}</code>;
}

export function Audit() {
  const [items, setItems] = useState<AuditEntryView[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const load = async (before: string | null) => {
    setBusy(true);
    setError(undefined);
    try {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (before) qs.set('before', before);
      const page = await api<AuditPage>('GET', `/audit?${qs.toString()}`);
      setItems((prev) => (before ? [...prev, ...page.items] : page.items));
      setNext(page.nextBefore);
      setLoaded(true);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void load(null);
  }, []);

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Audit</h1>
      <p className="lede">Ogni azione eseguita in questa console, dalla più recente. I segreti non vengono mai registrati.</p>
      {error && <Notice tone="error">{error}</Notice>}
      {!loaded && !error && <p className="muted">Caricamento…</p>}
      {loaded && items.length === 0 && <p className="empty">Nessuna azione registrata.</p>}
      {items.length > 0 && (
        <div className="panel">
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Registro delle azioni</caption>
              <thead>
                <tr>
                  <th scope="col">Quando</th>
                  <th scope="col">Utente</th>
                  <th scope="col">Azione</th>
                  <th scope="col">Oggetto</th>
                  <th scope="col">Prima</th>
                  <th scope="col">Dopo</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id}>
                    <td>{fmtDateTime(a.at)}</td>
                    <td>{a.actor}</td>
                    <td className="mono">{a.action}</td>
                    <td className="mono cell-wrap">{a.target ?? '—'}</td>
                    <td>
                      <Json value={a.before} />
                    </td>
                    <td>
                      <Json value={a.after} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {next && (
            <div className="form__actions">
              <button type="button" className="btn btn--secondary" onClick={() => load(next)} disabled={busy}>
                Carica voci precedenti
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
