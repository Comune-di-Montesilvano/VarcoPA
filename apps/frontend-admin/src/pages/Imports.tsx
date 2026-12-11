import { useState } from 'react';
import { api, DATASET_LABELS, DATASETS, messageOf, useLoad, type ImportRunView } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Notice } from '../components/Notice';
import { fmtDateTime, fmtInt } from '../format';
import { useCanWrite } from '../session';

const STATUS: Record<ImportRunView['status'], { label: string; tone: string }> = {
  running: { label: 'In corso', tone: 'info' },
  succeeded: { label: 'Riuscito', tone: 'ok' },
  pending_confirmation: { label: 'In attesa di conferma', tone: 'warn' },
  unchanged: { label: 'Invariato', tone: 'ok' },
  rejected: { label: 'Rifiutato (ripristinato)', tone: 'warn' },
  failed: { label: 'Fallito', tone: 'error' },
};

function duration(run: ImportRunView): string {
  if (!run.finishedAt) return '—';
  const s = Math.max(0, Math.round((new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

type Pending = { kind: 'confirm'; run: ImportRunView } | { kind: 'rollback' };

function DatasetImports({ dataset }: { dataset: string }) {
  const canWrite = useCanWrite();
  const base = `/imports/${encodeURIComponent(dataset)}`;
  const { data, error, loading, reload } = useLoad<ImportRunView[]>(base);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string }>();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending>();

  const runNow = async () => {
    setBusy(true);
    setNotice(undefined);
    try {
      const { jobId } = await api<{ jobId: string | null }>('POST', `${base}/run`);
      setNotice({ tone: 'ok', text: `Import accodato${jobId ? ` (job ${jobId})` : ''}: l'esito compare nello storico al termine. Usare «Aggiorna» per rileggerlo.` });
      reload();
    } catch (err) {
      setNotice({ tone: 'error', text: messageOf(err) });
    } finally {
      setBusy(false);
    }
  };

  const label = DATASET_LABELS[dataset] ?? dataset;
  return (
    <div className="panel">
      <div className="toolbar">
        <h2>{label}</h2>
        <div className="toolbar__actions">
          <button type="button" className="btn btn--quiet" onClick={reload} disabled={loading}>
            Aggiorna
          </button>
          {canWrite && (
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setPending({ kind: 'rollback' })}>
                Ripristina versione precedente
              </button>
              <button type="button" className="btn btn--primary" onClick={runNow} disabled={busy}>
                Importa ora
              </button>
            </>
          )}
        </div>
      </div>
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {data && data.length === 0 && <p className="empty">Nessun import eseguito. Il primo import riuscito rende disponibili i dati.</p>}
      {data && data.length > 0 && (
        <div className="table-wrap">
          <table>
            <caption className="sr-only">Storico import {label}</caption>
            <thead>
              <tr>
                <th scope="col">Avvio</th>
                <th scope="col">Tipo</th>
                <th scope="col">Esito</th>
                <th scope="col" className="num">Righe</th>
                <th scope="col">Durata</th>
                <th scope="col">Errore</th>
                {canWrite && <th scope="col">Azioni</th>}
              </tr>
            </thead>
            <tbody>
              {data.map((r) => (
                <tr key={r.id}>
                  <td>{fmtDateTime(r.startedAt)}</td>
                  <td>{r.trigger === 'manual' ? 'Manuale' : 'Pianificato'}</td>
                  <td>
                    <span className={`badge badge--${STATUS[r.status]?.tone ?? 'info'}`}>{STATUS[r.status]?.label ?? r.status}</span>
                  </td>
                  <td className="num">{fmtInt(r.rows)}</td>
                  <td>{duration(r)}</td>
                  <td className="cell-wrap">{r.error ?? ''}</td>
                  {canWrite && (
                    <td>
                      {r.versionStatus === 'pending_confirmation' && r.versionId && (
                        <button type="button" className="btn btn--small btn--primary" onClick={() => setPending({ kind: 'confirm', run: r })}>
                          Conferma versione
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
      {pending?.kind === 'confirm' && (
        <ConfirmDialog
          title="Attivare la versione in attesa?"
          confirmLabel="Attiva versione"
          onClose={() => setPending(undefined)}
          onConfirm={async () => {
            await api('POST', `${base}/versions/${encodeURIComponent(pending.run.versionId as string)}/confirm`);
            setNotice({ tone: 'ok', text: 'Versione attivata: il pubblico riceve i nuovi dati.' });
            reload();
          }}
        >
          <p>
            L'import del {fmtDateTime(pending.run.startedAt)} ha prodotto {fmtInt(pending.run.rows)} righe, meno della soglia rispetto alla versione attiva. Attivarla solo se il calo è atteso (ad esempio scuole accorpate o chiuse).
          </p>
        </ConfirmDialog>
      )}
      {pending?.kind === 'rollback' && (
        <ConfirmDialog
          title="Ripristinare la versione precedente?"
          confirmLabel="Ripristina"
          tone="danger"
          onClose={() => setPending(undefined)}
          onConfirm={async () => {
            await api('POST', `${base}/rollback`);
            setNotice({ tone: 'ok', text: 'Versione precedente ripristinata.' });
            reload();
          }}
        >
          <p>Il pubblico riceverà subito i dati della versione attiva prima di quella attuale.</p>
          <p>
            Il contenuto della versione attuale viene rifiutato: se la fonte continua a pubblicare lo stesso file, gli import successivi (pianificati o manuali) lo scartano con esito «Rifiutato (ripristinato)» e non lo riattivano. Gli import restano pianificati: quando il file della fonte viene corretto, il nuovo contenuto è importato normalmente.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

export function Imports() {
  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Import</h1>
      <p className="lede">Storico degli scaricamenti, import manuale, conferma e ripristino delle versioni.</p>
      {DATASETS.map((d) => (
        <DatasetImports key={d} dataset={d} />
      ))}
    </section>
  );
}
