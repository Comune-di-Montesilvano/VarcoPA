import type { ObservationAggregate } from '../api';
import { fmtDateTime, fmtInt, KIND_LABELS, SURFACE_LABELS } from '../format';

/** Valori registrati da client sconosciuti: solo testo, mai link. */
function Raw({ value }: { value: string }) {
  return value === '' ? <span className="muted">—</span> : <span className="mono cell-wrap">{value}</span>;
}

export function ObservationsTable({ items, caption, columns }: { items: ObservationAggregate[]; caption: string; columns: 'access' | 'legacy' }) {
  return (
    <table>
      <caption className="sr-only">{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Ultimo visto</th>
          {columns === 'access' && (
            <>
              <th scope="col">Superficie</th>
              <th scope="col">Tipo</th>
              <th scope="col" className="num">Status</th>
            </>
          )}
          <th scope="col">Path</th>
          <th scope="col">Origine</th>
          <th scope="col">Referer</th>
          <th scope="col">IP (troncato)</th>
          <th scope="col" className="num">Chiamate</th>
          {columns === 'legacy' && <th scope="col">Primo visto</th>}
        </tr>
      </thead>
      <tbody>
        {items.map((o) => (
          <tr key={`${o.surface}|${o.kind}|${o.status}|${o.keyId ?? ''}|${o.origin}|${o.referer}|${o.path}|${o.ipTrunc}`}>
            <td>{fmtDateTime(o.lastSeen)}</td>
            {columns === 'access' && (
              <>
                <td>{SURFACE_LABELS[o.surface] ?? o.surface}</td>
                <td>{KIND_LABELS[o.kind] ?? o.kind}</td>
                <td className="num">{o.status}</td>
              </>
            )}
            <td>
              <Raw value={o.path} />
            </td>
            <td>
              <Raw value={o.origin} />
            </td>
            <td>
              <Raw value={o.referer} />
            </td>
            <td>
              <Raw value={o.ipTrunc} />
            </td>
            <td className="num">{fmtInt(o.count)}</td>
            {columns === 'legacy' && <td>{fmtDateTime(o.firstSeen)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
