import { useId, useState, type FormEvent } from 'react';
import { api, messageOf, useLoad, type AccessModeView, type PublicKeyRecord } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Dialog } from '../components/Dialog';
import { Notice } from '../components/Notice';
import { TokenDialog } from '../components/TokenDialog';
import { useCanWrite } from '../session';

/** Una origine per riga (o separate da virgole), senza vuoti. */
function parseOrigins(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

interface KeyFieldsProps {
  idPrefix: string;
  name: string;
  setName: (v: string) => void;
  origins: string;
  setOrigins: (v: string) => void;
  allowServer: boolean;
  setAllowServer: (v: boolean) => void;
}

function KeyFields({ idPrefix, name, setName, origins, setOrigins, allowServer, setAllowServer }: KeyFieldsProps) {
  return (
    <>
      <div className="field">
        <label htmlFor={`${idPrefix}-name`}>Nome</label>
        <input id={`${idPrefix}-name`} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required aria-describedby={`${idPrefix}-name-h`} />
        <p id={`${idPrefix}-name-h`} className="hint">Chi usa la chiave, ad esempio «Sito del Comune» o «Form iscrizioni».</p>
      </div>
      <div className="field">
        <label htmlFor={`${idPrefix}-origins`}>Origini ammesse</label>
        <textarea id={`${idPrefix}-origins`} value={origins} onChange={(e) => setOrigins(e.target.value)} rows={3} className="mono" aria-describedby={`${idPrefix}-origins-h`} />
        <p id={`${idPrefix}-origins-h`} className="hint">Una per riga, nella forma https://www.comune.example (senza percorso; lo «/» finale si toglie da solo).</p>
      </div>
      <div className="field field--check">
        <input id={`${idPrefix}-srv`} type="checkbox" checked={allowServer} onChange={(e) => setAllowServer(e.target.checked)} />
        <label htmlFor={`${idPrefix}-srv`}>Consenti l'uso da server (richieste senza header Origin)</label>
      </div>
    </>
  );
}

function CreateKeyForm({ onCreated }: { onCreated: (record: PublicKeyRecord, token: string) => void }) {
  const id = useId();
  const [name, setName] = useState('');
  const [origins, setOrigins] = useState('');
  const [allowServer, setAllowServer] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const { record, token } = await api<{ record: PublicKeyRecord; token: string }>('POST', '/public-keys', {
        name: name.trim(),
        origins: parseOrigins(origins),
        allowServer,
      });
      setName('');
      setOrigins('');
      setAllowServer(false);
      onCreated(record, token);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="panel form" onSubmit={submit} aria-labelledby={`${id}-t`}>
      <h2 id={`${id}-t`}>Nuova chiave</h2>
      <KeyFields idPrefix={id} {...{ name, setName, origins, setOrigins, allowServer, setAllowServer }} />
      {error && <Notice tone="error">{error}</Notice>}
      <div className="form__actions">
        <button type="submit" className="btn btn--primary" disabled={busy}>
          Crea chiave
        </button>
      </div>
    </form>
  );
}

function EditKeyDialog({ record, onClose, onSaved }: { record: PublicKeyRecord; onClose: () => void; onSaved: () => void }) {
  const id = useId();
  const [name, setName] = useState(record.name);
  const [origins, setOrigins] = useState(record.origins.join('\n'));
  const [allowServer, setAllowServer] = useState(record.allowServer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api('PATCH', `/public-keys/${record.id}`, { name: name.trim(), origins: parseOrigins(origins), allowServer });
      onSaved();
      onClose();
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };

  return (
    <Dialog title={`Modifica «${record.name}»`} onClose={onClose}>
      <form onSubmit={submit} className="form">
        <KeyFields idPrefix={id} {...{ name, setName, origins, setOrigins, allowServer, setAllowServer }} />
        {error && <Notice tone="error">{error}</Notice>}
        <div className="dialog__actions">
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            Annulla
          </button>
          <button type="submit" className="btn btn--primary" disabled={busy}>
            Salva modifiche
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function PublicKeys() {
  const canWrite = useCanWrite();
  const keys = useLoad<PublicKeyRecord[]>('/public-keys');
  const mode = useLoad<AccessModeView>('/access/mode');
  const [shown, setShown] = useState<{ name: string; token: string } | null>(null);
  const [editing, setEditing] = useState<PublicKeyRecord | null>(null);
  const [revoking, setRevoking] = useState<PublicKeyRecord | null>(null);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string }>();

  const reloadAll = () => {
    keys.reload();
    mode.reload();
  };

  const reveal = async (k: PublicKeyRecord) => {
    setNotice(undefined);
    try {
      const { token } = await api<{ token: string }>('GET', `/public-keys/${k.id}/reveal`);
      setShown({ name: k.name, token });
    } catch (err) {
      setNotice({ tone: 'error', text: messageOf(err) });
    }
  };

  const activeCount = keys.data?.filter((k) => k.status === 'active').length ?? 0;
  const lastActiveUnderEnforce = (k: PublicKeyRecord) => mode.data?.mode === 'enforce' && k.status === 'active' && Math.min(activeCount, mode.data.activeKeys) <= 1;

  return (
    <section className="page" aria-labelledby="page-title">
      <h1 id="page-title">Chiavi pubbliche</h1>
      <p className="lede">Ogni sito o form che legge i dati pubblici usa una propria chiave, inviata nell'header X-Api-Key, valida solo dalle origini indicate.</p>
      {canWrite && (
        <CreateKeyForm
          onCreated={(record, token) => {
            setShown({ name: record.name, token });
            reloadAll();
          }}
        />
      )}
      {notice && <Notice tone={notice.tone}>{notice.text}</Notice>}
      {keys.error && <Notice tone="error">{keys.error}</Notice>}
      {keys.data && keys.data.length === 0 && <p className="empty">Nessuna chiave. Creare per prima la chiave del sito del Comune.</p>}
      {keys.data && keys.data.length > 0 && (
        <div className="panel">
          <h2>Chiavi esistenti</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Nome</th>
                  <th scope="col">Id</th>
                  <th scope="col">Origini ammesse</th>
                  <th scope="col">Uso da server</th>
                  <th scope="col">Stato</th>
                  {canWrite && <th scope="col">Azioni</th>}
                </tr>
              </thead>
              <tbody>
                {keys.data.map((k) => (
                  <tr key={k.id} className={k.status === 'revoked' ? 'row--muted' : undefined}>
                    <td>{k.name}</td>
                    <td className="mono">{k.id}</td>
                    <td>
                      {k.origins.length === 0 ? (
                        <span className="muted">nessuna</span>
                      ) : (
                        <ul className="plain-list mono">
                          {k.origins.map((o) => (
                            <li key={o}>{o}</li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td>{k.allowServer ? 'Sì' : 'No'}</td>
                    <td>
                      <span className={`badge ${k.status === 'active' ? 'badge--ok' : 'badge--muted'}`}>{k.status === 'active' ? 'Attiva' : 'Revocata'}</span>
                    </td>
                    {canWrite && (
                      <td>
                        {k.status === 'active' && (
                          <div className="row-actions">
                            <button type="button" className="btn btn--small btn--secondary" onClick={() => reveal(k)} aria-label={`Mostra chiave ${k.name}`}>
                              Mostra chiave
                            </button>
                            <button type="button" className="btn btn--small btn--quiet" onClick={() => setEditing(k)} aria-label={`Modifica ${k.name}`}>
                              Modifica
                            </button>
                            <button type="button" className="btn btn--small btn--danger-quiet" onClick={() => setRevoking(k)} aria-label={`Revoca ${k.name}`}>
                              Revoca
                            </button>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {shown && <TokenDialog keyName={shown.name} token={shown.token} onClose={() => setShown(null)} />}
      {editing && <EditKeyDialog record={editing} onClose={() => setEditing(null)} onSaved={reloadAll} />}
      {revoking && (
        <ConfirmDialog
          title={`Revocare «${revoking.name}»?`}
          tone="danger"
          confirmLabel={lastActiveUnderEnforce(revoking) ? 'Revoca comunque' : 'Revoca chiave'}
          onClose={() => setRevoking(null)}
          onConfirm={async () => {
            await api('POST', `/public-keys/${revoking.id}/revoke`);
            setNotice({ tone: 'ok', text: `Chiave «${revoking.name}» revocata.` });
            reloadAll();
          }}
        >
          {lastActiveUnderEnforce(revoking) ? (
            <p className="warning-text">
              È l'ultima chiave attiva e la modalità di accesso è obbligatoria: dopo la revoca il sito del Comune e tutti i form riceveranno 401 e non mostreranno più l'elenco delle scuole.
            </p>
          ) : (
            <p>I client che usano questa chiave smetteranno di essere riconosciuti. La revoca non si può annullare: servirà una nuova chiave.</p>
          )}
        </ConfirmDialog>
      )}
    </section>
  );
}
