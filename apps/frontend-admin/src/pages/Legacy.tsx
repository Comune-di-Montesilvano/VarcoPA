import { useId, useState, type FormEvent } from 'react';
import { api, messageOf, useLoad, type ObservationAggregate, type ObservationsPage, type PublicKeyRecord } from '../api';
import { Dialog } from '../components/Dialog';
import { Notice } from '../components/Notice';
import { TokenDialog } from '../components/TokenDialog';
import { fmtDateTime, fmtInt } from '../format';
import { useCanWrite } from '../session';

/** Le chiamate GET ricevono 410; le altre si distinguono dallo status registrato. */
const LEGACY_STATUS_NOTE: Record<number, string> = {
  204: '(preflight OPTIONS)',
  405: '(metodo diverso da GET, es. POST: 405)',
};

type EnrollResult = { record: PublicKeyRecord; token?: string };

interface EnrollDialogProps {
  origin: string;
  keys: PublicKeyRecord[];
  /** Elenco chiavi non caricato: resta solo la nuova chiave. */
  keysError?: string;
  onClose: () => void;
  onDone: (r: EnrollResult) => void;
}

function EnrollDialog({ origin, keys, keysError, onClose, onDone }: EnrollDialogProps) {
  const id = useId();
  const active = keys.filter((k) => k.status === 'active');
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [name, setName] = useState('');
  const [keyId, setKeyId] = useState(active[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const body = mode === 'new' ? { origin, name: name.trim() } : { origin, keyId };
      onDone(await api<EnrollResult>('POST', '/legacy/enroll', body));
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title="Censisci origine" onClose={onClose}>
      <form onSubmit={submit} className="form">
        <p className="dialog__body">
          L'origine <span className="mono">{origin}</span> diventerà ammessa per una chiave pubblica. Il sito dovrà poi inviare quella chiave nell'header X-Api-Key.
        </p>
        <fieldset className="choice">
          <legend>Dove aggiungerla</legend>
          <div className="field field--check">
            <input type="radio" id={`${id}-new`} name={`${id}-mode`} checked={mode === 'new'} onChange={() => setMode('new')} />
            <label htmlFor={`${id}-new`}>Nuova chiave</label>
          </div>
          <div className="field field--check">
            <input type="radio" id={`${id}-ex`} name={`${id}-mode`} checked={mode === 'existing'} onChange={() => setMode('existing')} disabled={active.length === 0} />
            <label htmlFor={`${id}-ex`}>Chiave esistente</label>
          </div>
        </fieldset>
        {keysError && <Notice tone="warn">Chiavi esistenti non disponibili: {keysError}</Notice>}
        {mode === 'new' ? (
          <div className="field">
            <label htmlFor={`${id}-name`}>Nome della nuova chiave</label>
            <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
          </div>
        ) : (
          <div className="field">
            <label htmlFor={`${id}-key`}>Chiave</label>
            <select id={`${id}-key`} value={keyId} onChange={(e) => setKeyId(e.target.value)} required>
              {active.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name} ({k.id})
                </option>
              ))}
            </select>
          </div>
        )}
        {error && <Notice tone="error">{error}</Notice>}
        <div className="dialog__actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            Annulla
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Censisci
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function Legacy() {
  const canWrite = useCanWrite();
  const [days, setDays] = useState('30');
  const { data, error, loading } = useLoad<ObservationsPage>(`/legacy?days=${days}`);
  const keys = useLoad<PublicKeyRecord[]>('/public-keys');
  const [enrolling, setEnrolling] = useState<string | null>(null);
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null);
  const [notice, setNotice] = useState<string>();
  const periodId = useId();

  const onDone = (r: EnrollResult) => {
    setEnrolling(null);
    keys.reload();
    if (r.token) {
      setNotice(`Creata la chiave «${r.record.name}» con l'origine ammessa.`);
      setShown({ name: r.record.name, token: r.token });
    } else {
      setNotice(`Origine aggiunta alla chiave «${r.record.name}».`);
    }
  };

  const items: ObservationAggregate[] = data?.items ?? [];
  // Il dialogo serve l'elenco delle chiavi: "Censisci" attende il primo caricamento.
  const keysPending = keys.loading && keys.data === undefined;
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Client legacy</h1>
      <p className="lede">
        Chi chiama ancora il vecchio indirizzo scuole.php riceve 410 e viene registrato qui. Censire le origini dei siti noti; quando l'elenco resta vuoto per il periodo deciso si può togliere la regola dal proxy.
      </p>
      <div className="panel">
        <div className="toolbar">
          <h2>Chiamate registrate</h2>
          <div className="field field--inline">
            <label htmlFor={periodId}>Periodo</label>
            <select id={periodId} value={days} onChange={(e) => setDays(e.target.value)}>
              <option value="7">Ultimi 7 giorni</option>
              <option value="30">Ultimi 30 giorni</option>
              <option value="90">Ultimi 90 giorni</option>
            </select>
          </div>
        </div>
        {notice && <Notice tone="ok">{notice}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {loading && !data && <p className="muted">Caricamento…</p>}
        {data?.truncated && <Notice tone="warn">Sono mostrate solo le 1000 combinazioni più recenti.</Notice>}
        {data && items.length === 0 && <p className="empty">Nessuna chiamata legacy nel periodo.</p>}
        {items.length > 0 && (
          <div className="table-wrap">
            <table>
              <caption className="sr-only">Client legacy</caption>
              <thead>
                <tr>
                  <th scope="col">Origine</th>
                  <th scope="col">Referer</th>
                  <th scope="col">Path</th>
                  <th scope="col">IP (troncato)</th>
                  <th scope="col">User agent</th>
                  <th scope="col" className="num">Chiamate</th>
                  <th scope="col">Primo visto</th>
                  <th scope="col">Ultimo visto</th>
                  {canWrite && <th scope="col">Azioni</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((o) => (
                  <tr key={`${o.status}|${o.origin}|${o.referer}|${o.path}|${o.ipTrunc}|${o.userAgent ?? ''}`}>
                    <td>{o.origin ? <span className="mono cell-wrap">{o.origin}</span> : <span className="muted">nessuna (chiamata da server)</span>}</td>
                    <td>{o.referer ? <span className="mono cell-wrap">{o.referer}</span> : <span className="muted">—</span>}</td>
                    <td>
                      <span className="mono">{o.path}</span>
                      {LEGACY_STATUS_NOTE[o.status] && <span className="muted"> {LEGACY_STATUS_NOTE[o.status]}</span>}
                    </td>
                    <td className="mono">{o.ipTrunc}</td>
                    <td>{o.userAgent ? <span className="mono cell-wrap">{o.userAgent}</span> : <span className="muted">—</span>}</td>
                    <td className="num">{fmtInt(o.count)}</td>
                    <td>{fmtDateTime(o.firstSeen)}</td>
                    <td>{fmtDateTime(o.lastSeen)}</td>
                    {canWrite && (
                      <td>
                        {o.origin && (
                          <button
                            type="button"
                            className="btn btn--small btn--primary"
                            onClick={() => setEnrolling(o.origin)}
                            aria-label={`Censisci ${o.origin}`}
                            disabled={keysPending}
                            title={keysPending ? 'Caricamento delle chiavi in corso' : undefined}
                          >
                            Censisci
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {enrolling && <EnrollDialog origin={enrolling} keys={keys.data ?? []} keysError={keys.error} onClose={() => setEnrolling(null)} onDone={onDone} />}
      {shown && <TokenDialog keyName={shown.name} token={shown.token} onClose={() => setShown(null)} />}
    </section>
  );
}
