const dateTime = new Intl.DateTimeFormat('it-IT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Rome' });
const integer = new Intl.NumberFormat('it-IT');

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : dateTime.format(d);
}

export function fmtInt(n: number | null | undefined): string {
  return n === null || n === undefined ? '—' : integer.format(n);
}

export const MODE_LABELS = { observe: 'Osservazione', enforce: 'Obbligatoria' } as const;

export const SURFACE_LABELS: Record<string, string> = { public: 'Pubblica', private: 'Privata', admin: 'Admin' };

export const KIND_LABELS: Record<string, string> = {
  no_key: 'Chiave mancante',
  unknown_key: 'Chiave ignota o revocata',
  origin_not_allowed: 'Origine non ammessa',
  bad_path: 'Path non valido',
  method_not_allowed: 'Metodo non ammesso',
  not_found: 'Indirizzo inesistente',
  rate_limited: 'Troppe richieste',
  login_failed: 'Login fallito',
  legacy: 'Chiamata legacy (scuole.php)',
  forbidden_role: 'Ruolo non autorizzato',
  bad_request: 'Richiesta non valida',
};
