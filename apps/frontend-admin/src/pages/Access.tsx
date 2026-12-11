import { useId, useState } from 'react';
import { api, useLoad, type AccessMode, type AccessModeView, type ObservationsPage } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Notice } from '../components/Notice';
import { KIND_LABELS, MODE_LABELS, SURFACE_LABELS } from '../format';
import { useCanWrite } from '../session';
import { ObservationsTable } from './ObservationsTable';

const STATUSES = [400, 401, 403, 404, 405, 410, 429];
const PERIODS = [1, 7, 30, 90];

function ModePanel() {
  const canWrite = useCanWrite();
  const { data, error, reload } = useLoad<AccessModeView>('/access/mode');
  const [target, setTarget] = useState<AccessMode | null>(null);
  const [notice, setNotice] = useState<string>();

  return (
    <div className={`panel mode mode--${data?.mode ?? 'unknown'}`}>
      <h2>Modalità delle chiavi pubbliche</h2>
      {error && <Notice tone="error">{error}</Notice>}
      {data && (
        <>
          <p className="mode__current">
            Attuale: <strong>{MODE_LABELS[data.mode]}</strong>
            <span className="muted"> ({data.activeKeys === 1 ? '1 chiave attiva' : `${data.activeKeys} chiavi attive`})</span>
          </p>
          <p className="mode__explain">
            {data.mode === 'observe'
              ? 'Le richieste senza chiave valida o da origini non ammesse vengono servite e registrate qui sotto.'
              : 'Le richieste senza chiave valida ricevono 401, quelle da origini non ammesse 403.'}
          </p>
          {notice && <Notice tone="ok">{notice}</Notice>}
          {canWrite && (
            <button type="button" className={`btn ${data.mode === 'observe' ? 'btn--primary' : 'btn--secondary'}`} onClick={() => setTarget(data.mode === 'observe' ? 'enforce' : 'observe')}>
              {data.mode === 'observe' ? 'Passa a obbligatoria' : 'Torna a osservazione'}
            </button>
          )}
        </>
      )}
      {target && (
        <ConfirmDialog
          title={target === 'enforce' ? 'Rendere obbligatorie le chiavi?' : 'Tornare alla modalità osservazione?'}
          confirmLabel={target === 'enforce' ? 'Attiva obbligatoria' : 'Torna a osservazione'}
          tone={target === 'enforce' ? 'danger' : 'default'}
          onClose={() => setTarget(null)}
          onConfirm={async () => {
            await api('PUT', '/access/mode', { mode: target });
            setNotice(`Modalità impostata: ${MODE_LABELS[target]}.`);
            reload();
          }}
        >
          {target === 'enforce' ? (
            <p>
              Da subito ogni richiesta pubblica senza una chiave valida, o da un'origine non ammessa per la chiave, verrà rifiutata. Prima di procedere verificare che negli ultimi giorni non ci siano accessi legittimi tra quelli registrati.
            </p>
          ) : (
            <p>Le richieste senza chiave torneranno a essere servite (e registrate).</p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

export function Access() {
  const id = useId();
  const [surface, setSurface] = useState('');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState('');
  const [days, setDays] = useState('7');
  const qs = new URLSearchParams({ days });
  if (surface) qs.set('surface', surface);
  if (kind) qs.set('kind', kind);
  if (status) qs.set('status', status);
  const { data, error, loading } = useLoad<ObservationsPage>(`/access/observations?${qs.toString()}`);

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Accessi non autorizzati</h1>
      <p className="lede">Richieste rifiutate o che verrebbero rifiutate, su tutti i listener. Gli IP sono troncati.</p>
      <ModePanel />
      <div className="panel">
        <h2>Richieste registrate</h2>
        <form className="filters" onSubmit={(e) => e.preventDefault()} aria-label="Filtri">
          <div className="field">
            <label htmlFor={`${id}-s`}>Superficie</label>
            <select id={`${id}-s`} value={surface} onChange={(e) => setSurface(e.target.value)}>
              <option value="">Tutte</option>
              {Object.entries(SURFACE_LABELS).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-k`}>Tipo</label>
            <select id={`${id}-k`} value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">Tutti</option>
              {Object.entries(KIND_LABELS).map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-st`}>Status</label>
            <select id={`${id}-st`} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Tutti</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={`${id}-d`}>Periodo</label>
            <select id={`${id}-d`} value={days} onChange={(e) => setDays(e.target.value)}>
              {PERIODS.map((d) => (
                <option key={d} value={d}>
                  {d === 1 ? 'Oggi' : `Ultimi ${d} giorni`}
                </option>
              ))}
            </select>
          </div>
        </form>
        {error && <Notice tone="error">{error}</Notice>}
        {loading && !data && <p className="muted">Caricamento…</p>}
        {data?.truncated && <Notice tone="warn">Sono mostrate solo le 1000 combinazioni più recenti: restringere i filtri.</Notice>}
        {data && data.items.length === 0 && <p className="empty">Nessuna richiesta registrata con questi filtri.</p>}
        {data && data.items.length > 0 && (
          <div className="table-wrap" aria-busy={loading}>
            <ObservationsTable items={data.items} caption="Accessi non autorizzati" columns="access" />
          </div>
        )}
      </div>
    </section>
  );
}
