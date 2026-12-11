import { DATASET_LABELS, useLoad, type DashboardView, type DatasetAlert, type DatasetStatus } from '../api';
import { Notice } from '../components/Notice';
import { fmtDateTime, fmtInt, MODE_LABELS } from '../format';

const ALERTS: Record<DatasetAlert, { tone: 'error' | 'warn'; text: string }> = {
  no_active_version: { tone: 'error', text: "Nessun dato attivo: l'API pubblica risponde 503 finché un import non va a buon fine." },
  import_failed: { tone: 'error', text: 'Ultimo import fallito: vedere l’errore nella pagina Import.' },
  import_rejected: {
    tone: 'warn',
    text: 'L’ultimo import ha scaricato lo stesso contenuto annullato con il ripristino: la fonte non è ancora corretta, il pubblico riceve la versione ripristinata.',
  },
  stale: { tone: 'warn', text: 'Dati non aggiornati da più giorni della soglia impostata.' },
  pending_confirmation: { tone: 'warn', text: 'Una nuova versione con meno righe è in attesa di conferma nella pagina Import.' },
};

const RUN_LABELS: Record<string, string> = {
  running: 'in corso',
  succeeded: 'riuscito',
  pending_confirmation: 'da confermare',
  unchanged: 'invariato',
  rejected: 'rifiutato (ripristinato)',
  failed: 'fallito',
};

function DatasetCard({ d }: { d: DatasetStatus }) {
  const healthy = d.alerts.length === 0;
  return (
    <article className={`dataset ${healthy ? 'dataset--ok' : 'dataset--alert'}`} aria-labelledby={`ds-${d.dataset}`}>
      <header className="dataset__head">
        <h2 id={`ds-${d.dataset}`}>{DATASET_LABELS[d.dataset] ?? d.dataset}</h2>
        <span className={`badge ${healthy ? 'badge--ok' : 'badge--alert'}`}>{healthy ? 'Dati aggiornati' : `${d.alerts.length} da verificare`}</span>
      </header>
      {!healthy && (
        <ul className="alerts">
          {d.alerts.map((a) => (
            <li key={a} className={`alerts__item alerts__item--${ALERTS[a]?.tone ?? 'warn'}`}>
              {ALERTS[a]?.text ?? a}
            </li>
          ))}
        </ul>
      )}
      <dl className="facts">
        <div>
          <dt>Righe servite</dt>
          <dd className="num">{fmtInt(d.rows)}</dd>
        </div>
        <div>
          <dt>Versione attiva dal</dt>
          <dd>{fmtDateTime(d.activatedAt)}</dd>
        </div>
        <div>
          <dt>Ultimo import</dt>
          <dd>{d.lastRun ? `${RUN_LABELS[d.lastRun.status] ?? d.lastRun.status}, ${fmtDateTime(d.lastRun.finishedAt)}` : 'mai eseguito'}</dd>
        </div>
      </dl>
    </article>
  );
}

export function Dashboard() {
  const { data, error } = useLoad<DashboardView>('/dashboard');
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Cruscotto</h1>
      {error && <Notice tone="error">{error}</Notice>}
      {!data && !error && <p className="muted">Caricamento…</p>}
      {data && (
        <>
          <div className="datasets">
            {data.datasets.map((d) => (
              <DatasetCard key={d.dataset} d={d} />
            ))}
          </div>
          <h2 className="section-title">Ultimi 7 giorni</h2>
          <dl className="stats">
            <div className={`stat stat--mode-${data.accessMode}`}>
              <dt>Chiavi pubbliche</dt>
              <dd>{MODE_LABELS[data.accessMode]}</dd>
            </div>
            <div className="stat">
              <dt>Client legacy distinti</dt>
              <dd className="num">{fmtInt(data.legacyCallers7d)}</dd>
            </div>
            <div className="stat">
              <dt>Accessi non autorizzati</dt>
              <dd className="num">{fmtInt(data.unknownAccess7d)}</dd>
            </div>
            <div className="stat">
              <dt>Richieste admin rifiutate</dt>
              <dd className="num">{fmtInt(data.adminRejected7d)}</dd>
            </div>
          </dl>
        </>
      )}
    </section>
  );
}
