/** Vista minima di un'app Nest e del DataSource, per testare la chiusura in isolamento. */
interface Closable {
  close(): Promise<void>;
}
interface Destroyable {
  destroy(): Promise<void>;
}

/**
 * Chiusura unica del processo api: usata sia dal gestore dei segnali sia dal
 * percorso di avvio fallito. Idempotente (chiamate successive ritornano la
 * stessa promessa), chiude le app prima del pool DB e non lancia mai: gli
 * errori sono solo registrati, cosi' i chiamanti mantengono il proprio exit code.
 * `apps` e' letto al momento della chiusura (include le app create dopo).
 */
export function createCloseAll(
  apps: readonly Closable[],
  dataSource: Destroyable,
  logError: (message: string) => void,
): () => Promise<void> {
  let closing: Promise<void> | undefined;
  const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));
  return () =>
    (closing ??= (async () => {
      const results = await Promise.allSettled(apps.map((a) => a.close()));
      for (const r of results) {
        if (r.status === 'rejected') logError(`chiusura listener fallita: ${describe(r.reason)}`);
      }
      try {
        await dataSource.destroy();
      } catch (err) {
        logError(`chiusura DataSource fallita: ${describe(err)}`);
      }
    })());
}
