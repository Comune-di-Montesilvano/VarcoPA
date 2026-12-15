import { useId, useState, type FormEvent } from 'react';
import { api, DATASET_LABELS, messageOf, useLoad, type SourceView } from '../api';
import { Notice } from '../components/Notice';
import { useCanWrite } from '../session';

function SourceForm({ source, onSaved }: { source: SourceView; onSaved: (s: SourceView) => void }) {
  const canWrite = useCanWrite();
  const id = useId();
  const [url, setUrl] = useState(source.url);
  const [cron, setCron] = useState(source.cron);
  const [enabled, setEnabled] = useState(source.enabled);
  const [ratio, setRatio] = useState(String(Math.round(source.minRatio * 100)));
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tone: 'ok' | 'error'; text: string }>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const pct = Number(ratio);
    if (ratio.trim() === '' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      setResult({ tone: 'error', text: 'La soglia deve essere un numero tra 0 e 100.' });
      return;
    }
    setBusy(true);
    setResult(undefined);
    try {
      const saved = await api<SourceView>('PUT', `/sources/${encodeURIComponent(source.dataset)}`, {
        url: url.trim(),
        cron: cron.trim(),
        enabled,
        minRatio: Math.round(pct * 100) / 10000,
      });
      onSaved(saved);
      setResult({ tone: 'ok', text: 'Fonte salvata: il worker applica la nuova pianificazione.' });
    } catch (err) {
      setResult({ tone: 'error', text: messageOf(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel form" onSubmit={submit} aria-labelledby={`${id}-t`}>
      <h2 id={`${id}-t`}>{DATASET_LABELS[source.dataset] ?? source.dataset}</h2>
      <div className="field">
        <label htmlFor={`${id}-url`}>URL della fonte MIUR</label>
        <input id={`${id}-url`} type="url" value={url} onChange={(e) => setUrl(e.target.value)} readOnly={!canWrite} required aria-describedby={`${id}-url-h`} />
        <p id={`${id}-url-h`} className="hint">Endpoint SPARQL MIUR (es. …/SCUANAGRAFESTAT/query, anno scolastico più recente) oppure file .json. Solo https verso host pubblici; i redirect non sono seguiti.</p>
      </div>
      <div className="field field--short">
        <label htmlFor={`${id}-cron`}>Pianificazione (cron)</label>
        <input id={`${id}-cron`} value={cron} onChange={(e) => setCron(e.target.value)} readOnly={!canWrite} required className="mono" aria-describedby={`${id}-cron-h`} />
        <p id={`${id}-cron-h`} className="hint">Cinque campi, ora italiana. Esempio: 0 3 * * * (ogni giorno alle 3).</p>
      </div>
      <div className="field field--short">
        <label htmlFor={`${id}-ratio`}>Soglia minima di righe (%)</label>
        <input id={`${id}-ratio`} type="number" min={0} max={100} step={1} value={ratio} onChange={(e) => setRatio(e.target.value)} readOnly={!canWrite} required aria-describedby={`${id}-ratio-h`} />
        <p id={`${id}-ratio-h`} className="hint">Sotto questa percentuale della versione attiva il nuovo import resta in attesa di conferma.</p>
      </div>
      <div className="field field--check">
        <input id={`${id}-en`} type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} disabled={!canWrite} />
        <label htmlFor={`${id}-en`}>Import automatico attivo</label>
      </div>
      {result && <Notice tone={result.tone}>{result.text}</Notice>}
      {canWrite && (
        <div className="form__actions">
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Salva fonte
          </button>
        </div>
      )}
    </form>
  );
}

export function Sources() {
  const { data, error, reload } = useLoad<SourceView[]>('/sources');
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Fonti</h1>
      <p className="lede">Da dove arrivano i dati e quando vengono scaricati.</p>
      {error && <Notice tone="error">{error}</Notice>}
      {!data && !error && <p className="muted">Caricamento…</p>}
      {data?.map((s) => <SourceForm key={s.dataset} source={s} onSaved={reload} />)}
    </section>
  );
}
