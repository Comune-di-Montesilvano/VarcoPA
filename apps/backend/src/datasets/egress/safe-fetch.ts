import { promises as dns } from 'node:dns';
import { request, type RequestOptions } from 'node:https';
import { BlockList, isIP, isIPv4, isIPv6, type LookupFunction } from 'node:net';
import { cidrBlockList, InvalidCidrError, ipv6Groups } from '../../http/client-ip.js';

/**
 * Fetch in uscita per i connettori dati (spec §5.4.4). L'URL della fonte e'
 * scritto dall'admin: la richiesta stessa deve rifiutare destinazioni interne.
 *
 * - solo https, niente credenziali nell'URL;
 * - DNS risolto una volta, ogni indirizzo validato, connessione all'indirizzo
 *   validato (lookup fissato) mantenendo SNI e Host originali;
 * - redirect mai seguiti; limite di byte in streaming; timeout sull'intera
 *   richiesta (DNS + connessione + header + body);
 * - TLS di default di Node (OpenSSL >= 3.5 offre X25519MLKEM768, §5.4.1):
 *   nessun fallback applicativo, verifica del certificato sempre attiva;
 * - i messaggi d'errore non contengono mai il body remoto.
 */

/** `config`: `internalAllow` malformata (fail closed, nessuna richiesta parte). */
export type EgressReason =
  | 'scheme'
  | 'resolved_private'
  | 'redirect'
  | 'too_large'
  | 'timeout'
  | 'http_status'
  | 'network'
  | 'config';

export class EgressError extends Error {
  constructor(
    public readonly reason: EgressReason,
    message: string,
  ) {
    super(message);
    this.name = 'EgressError';
  }
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

export interface SafeFetchOptions {
  timeoutMs: number;
  maxBytes: number;
  /** CIDR interni ammessi (bootstrap `EGRESS_INTERNAL_ALLOW`): prevalgono sulla denylist. */
  internalAllow: string[];
  /** Header Accept; default: qualunque tipo. */
  accept?: string;
  /**
   * Risoluzione DNS; default `dns.promises.lookup(host, { all: true })`.
   * Iniettabile per i test: gli indirizzi ritornati sono comunque validati.
   */
  lookup?: (hostname: string) => Promise<readonly ResolvedAddress[]>;
  /**
   * SOLO PER TEST: CA aggiuntiva per il server HTTPS locale degli spec.
   * Sostituisce le root di sistema per quella richiesta ma la verifica del
   * certificato resta attiva. In produzione non va mai passata.
   */
  ca?: string | Buffer;
}

/** Default per la fonte MIUR. */
export const MIUR_FETCH_DEFAULTS = { timeoutMs: 60_000, maxBytes: 200 * 1024 * 1024 } as const;

const DENY_V4 = [
  '0.0.0.0/8', // "questa rete"
  '10.0.0.0/8',
  '100.64.0.0/10', // CGNAT
  '127.0.0.0/8',
  '169.254.0.0/16', // link-local, metadata cloud
  '172.16.0.0/12',
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // documentazione
  '192.168.0.0/16',
  '198.18.0.0/15', // benchmark
  '198.51.100.0/24', // documentazione
  '203.0.113.0/24', // documentazione
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // riservato + broadcast 255.255.255.255
];

// ::ffff:0:0/96 non e' qui: si valida l'IPv4 incorporato.
const DENY_V6 = [
  '::/96', // non specificato, loopback, IPv4-compatible deprecati
  '64:ff9b::/96', // NAT64
  '64:ff9b:1::/48', // NAT64 uso locale
  '2001:db8::/32', // documentazione
  'fc00::/7', // ULA
  'fe80::/10', // link-local
  'ff00::/8', // multicast
];

const denyList = (() => {
  const list = new BlockList();
  for (const cidr of DENY_V4) {
    const [addr = '', prefix = ''] = cidr.split('/');
    list.addSubnet(addr, Number(prefix), 'ipv4');
  }
  for (const cidr of DENY_V6) {
    const [addr = '', prefix = ''] = cidr.split('/');
    list.addSubnet(addr, Number(prefix), 'ipv6');
  }
  return list;
})();

/** IPv4 incorporato in ::ffff:a.b.c.d (in qualsiasi notazione), altrimenti undefined. */
function mappedIpv4(ipv6: string): string | undefined {
  const g = ipv6Groups(ipv6.toLowerCase());
  if (g.length !== 8 || g.slice(0, 5).some((x) => x !== 0) || g[5] !== 0xffff) return undefined;
  const hi = g[6] ?? 0;
  const lo = g[7] ?? 0;
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/** Allowlist interna; una voce malformata non allarga mai nulla: EgressError('config'). */
function allowList(internalAllow: readonly string[]): BlockList {
  try {
    return cidrBlockList(internalAllow);
  } catch (err) {
    if (err instanceof InvalidCidrError) {
      throw new EgressError('config', `EGRESS_INTERNAL_ALLOW: ${err.message}`);
    }
    throw err;
  }
}

/**
 * true se l'indirizzo non e' una destinazione ammessa: loopback, privato,
 * link-local, CGNAT, ULA, multicast, riservato, o testo non IP. Un match in
 * `internalAllow` prevale sulla denylist.
 */
export function isForbiddenAddress(ip: string, internalAllow: readonly string[]): boolean {
  const zone = ip.indexOf('%');
  const addr = zone === -1 ? ip : ip.slice(0, zone);
  const allow = allowList(internalAllow);
  if (isIPv4(addr)) return !allow.check(addr, 'ipv4') && denyList.check(addr, 'ipv4');
  if (!isIPv6(addr)) return true;
  const v4 = mappedIpv4(addr);
  if (v4 !== undefined) return isForbiddenAddress(v4, internalAllow);
  return !allow.check(addr, 'ipv6') && denyList.check(addr, 'ipv6');
}

interface Target {
  url: URL;
  hostname: string; // senza parentesi quadre per IPv6
}

function parseTarget(raw: string): Target {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EgressError('scheme', 'URL non valido');
  }
  if (url.protocol !== 'https:') throw new EgressError('scheme', 'solo https e ammesso');
  if (url.username !== '' || url.password !== '') throw new EgressError('scheme', "credenziali nell'URL non ammesse");
  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (hostname === '') throw new EgressError('scheme', 'host mancante');
  return { url, hostname };
}

/**
 * Validazione sincrona dell'URL di una fonte (anche al salvataggio da admin):
 * solo https, niente credenziali, host presente, niente IP letterali interni
 * salvo `internalAllow`. Porta: 443 di default o esplicita.
 */
export function validateSourceUrl(url: string, internalAllow: readonly string[] = []): void {
  allowList(internalAllow);
  const { hostname } = parseTarget(url);
  if (isIP(hostname) !== 0 && isForbiddenAddress(hostname, internalAllow)) {
    throw new EgressError('resolved_private', 'destinazione interna non ammessa');
  }
}

const defaultLookup = async (hostname: string): Promise<readonly ResolvedAddress[]> => dns.lookup(hostname, { all: true });

async function resolvePinned(hostname: string, opts: SafeFetchOptions): Promise<ResolvedAddress> {
  const family = isIP(hostname);
  const addresses: readonly ResolvedAddress[] =
    family !== 0
      ? [{ address: hostname, family }]
      : await (opts.lookup ?? defaultLookup)(hostname).catch((err: unknown) => {
          throw networkError(err, 'risoluzione DNS fallita');
        });
  const first = addresses[0];
  if (first === undefined) throw new EgressError('network', 'risoluzione DNS senza indirizzi');
  // Basta un indirizzo vietato: nessun tentativo sugli altri (DNS rebinding).
  if (addresses.some((a) => isForbiddenAddress(a.address, opts.internalAllow))) {
    throw new EgressError('resolved_private', 'destinazione interna non ammessa');
  }
  return first;
}

function pinnedLookup(pinned: ResolvedAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  };
}

/** Solo il codice d'errore (es. ECONNREFUSED, CERT_HAS_EXPIRED), mai testo remoto. */
function networkError(err: unknown, prefix: string): EgressError {
  if (err instanceof EgressError) return err;
  const code = (err as { code?: unknown } | null)?.code;
  const suffix = typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? ` (${code})` : '';
  return new EgressError('network', `${prefix}${suffix}`);
}

/** GET https verso una fonte esterna con le regole di §5.4.4; ritorna il body. */
export function safeFetch(url: string, opts: SafeFetchOptions): Promise<Buffer> {
  let target: Target;
  try {
    allowList(opts.internalAllow);
    target = parseTarget(url);
  } catch (err) {
    return Promise.reject(err as Error);
  }
  const { url: parsed, hostname } = target;

  return new Promise<Buffer>((resolve, reject) => {
    let done = false;
    let destroy: (() => void) | undefined;
    const finish = (err: EgressError | undefined, body?: Buffer): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        destroy?.();
        reject(err);
      } else {
        resolve(body ?? Buffer.alloc(0));
      }
    };
    const timer = setTimeout(() => finish(new EgressError('timeout', `timeout dopo ${opts.timeoutMs} ms`)), opts.timeoutMs);

    resolvePinned(hostname, opts).then(
      (pinned) => {
        if (done) return;
        const options: RequestOptions = {
          method: 'GET',
          protocol: 'https:',
          host: hostname,
          port: parsed.port === '' ? 443 : Number(parsed.port),
          path: `${parsed.pathname}${parsed.search}`,
          headers: { accept: opts.accept ?? '*/*', 'user-agent': 'VarcoPA' },
          // Nessun pool: una connessione riusata potrebbe puntare a un IP diverso.
          agent: false,
          lookup: pinnedLookup(pinned),
          // SNI non ammette IP letterali.
          ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
          ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
        };
        const req = request(options, (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            finish(new EgressError('redirect', `redirect HTTP ${status} non seguito`));
            return;
          }
          if (status < 200 || status >= 300) {
            finish(new EgressError('http_status', `risposta HTTP ${status}`));
            return;
          }
          const declared = Number(res.headers['content-length']);
          if (Number.isFinite(declared) && declared > opts.maxBytes) {
            finish(new EgressError('too_large', `risposta oltre ${opts.maxBytes} byte`));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > opts.maxBytes) finish(new EgressError('too_large', `risposta oltre ${opts.maxBytes} byte`));
            else chunks.push(chunk);
          });
          res.on('end', () => finish(undefined, Buffer.concat(chunks, total)));
          res.on('error', (err) => finish(networkError(err, 'risposta interrotta')));
          res.on('close', () => {
            if (!res.complete) finish(new EgressError('network', 'risposta interrotta'));
          });
        });
        destroy = () => req.destroy();
        req.on('error', (err) => finish(networkError(err, 'connessione fallita')));
        req.end();
      },
      (err: unknown) => finish(networkError(err, 'risoluzione DNS fallita')),
    );
  });
}
