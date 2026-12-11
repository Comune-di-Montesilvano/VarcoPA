import { useId, useRef, useState } from 'react';
import { Dialog } from './Dialog';

interface TokenDialogProps {
  keyName: string;
  token: string;
  /** Il chiamante cancella il token dal proprio stato. */
  onClose: () => void;
}

/**
 * Mostra una chiave pubblica appena creata o rivelata, con copia e istruzioni
 * per form.io. Il token vive solo nello stato React del chiamante, che lo
 * azzera alla chiusura: mai in storage del browser.
 */
export function TokenDialog({ keyName, token, onClose }: TokenDialogProps) {
  const inputId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState<'ok' | 'manual' | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setCopied('ok');
    } catch {
      // Clipboard API assente (pagina non in contesto sicuro): testo selezionato da copiare a mano.
      input.current?.select();
      setCopied('manual');
    }
  };

  return (
    <Dialog title={`Chiave «${keyName}»`} onClose={onClose}>
      <div className="dialog__body">
        <label htmlFor={inputId}>Chiave pubblica</label>
        <div className="token">
          <input id={inputId} ref={input} className="token__value" readOnly value={token} onFocus={(e) => e.currentTarget.select()} spellCheck={false} />
          <button type="button" className="btn btn--primary" onClick={copy}>
            Copia
          </button>
        </div>
        <p className="token__feedback" role="status">
          {copied === 'ok' ? 'Chiave copiata negli appunti.' : copied === 'manual' ? 'Testo selezionato: premere Ctrl+C per copiarlo.' : ''}
        </p>
        <h3 className="dialog__subtitle">Configurazione in form.io</h3>
        <ol className="steps">
          <li>Aprire il componente Select del form e la scheda Data.</li>
          <li>
            Data Source Type: URL; Data Source URL: l'indirizzo pubblico dell'API seguito da <span className="mono">/public/scuole</span>.
          </li>
          <li>
            In Request Headers aggiungere l'header <code>X-Api-Key</code> con la chiave come valore.
          </li>
          <li>Salvare il form e verificare che l'elenco si carichi dal dominio del sito.</li>
        </ol>
        <p className="muted">
          La chiave non è un segreto: identifica il sito o il form che chiama. Non inserirla mai nell'URL (finirebbe nei log). Dopo la chiusura si può rileggerla con «Mostra chiave».
        </p>
      </div>
      <div className="dialog__actions">
        <button type="button" className="btn btn--primary" onClick={onClose}>
          Ho copiato la chiave, chiudi
        </button>
      </div>
    </Dialog>
  );
}
