import { BlockList, isIP, isIPv4, isIPv6 } from 'node:net';

/** "::ffff:a.b.c.d" (IPv4-mapped) → "a.b.c.d"; altri indirizzi invariati. */
function normalize(ip: string): string {
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return m?.[1] !== undefined && isIPv4(m[1]) ? m[1] : ip;
}

function withoutZone(ip: string): string {
  const i = ip.indexOf('%');
  return i === -1 ? ip : ip.slice(0, i);
}

/** CIDR malformato in una lista di configurazione (mai interpretato in modo permissivo). */
export class InvalidCidrError extends Error {
  constructor(public readonly cidr: string) {
    super(`CIDR non valido "${cidr}"`);
    this.name = 'InvalidCidrError';
  }
}

/**
 * Parsing stretto "indirizzo/prefisso": indirizzo IP valido, prefisso intero
 * presente ed entro 32/128. Un prefisso mancante non diventa mai /0.
 */
export function parseCidr(cidr: string): { addr: string; prefix: number; type: 'ipv4' | 'ipv6' } {
  const [addr = '', prefix, ...rest] = cidr.split('/');
  const family = isIP(addr);
  if (family === 0 || prefix === undefined || rest.length > 0 || !/^\d{1,3}$/.test(prefix)) {
    throw new InvalidCidrError(cidr);
  }
  const n = Number(prefix);
  if (n > (family === 4 ? 32 : 128)) throw new InvalidCidrError(cidr);
  return { addr, prefix: n, type: family === 4 ? 'ipv4' : 'ipv6' };
}

/**
 * BlockList per lista di CIDR (proxy fidati, egress); memorizzata perche' la
 * lista e' fissa per processo. Lancia InvalidCidrError su voci malformate.
 */
const blockLists = new WeakMap<readonly string[], BlockList>();

export function cidrBlockList(cidrs: readonly string[]): BlockList {
  let list = blockLists.get(cidrs);
  if (!list) {
    list = new BlockList();
    for (const cidr of cidrs) {
      const { addr, prefix, type } = parseCidr(cidr);
      try {
        list.addSubnet(addr, prefix, type);
      } catch {
        throw new InvalidCidrError(cidr);
      }
    }
    blockLists.set(cidrs, list);
  }
  return list;
}

function isTrusted(ip: string, list: BlockList): boolean {
  if (isIPv4(ip)) return list.check(ip, 'ipv4');
  const bare = withoutZone(ip);
  return isIPv6(bare) && list.check(bare, 'ipv6');
}

/**
 * IP del client (spec §5.4.5). Se il peer TCP non e' un proxy fidato, XFF e'
 * ignorato. Altrimenti si legge XFF da destra e si ritorna il primo indirizzo
 * non fidato; se sono tutti fidati, il piu' a sinistra. Una voce non valida
 * interrompe la lettura: si ritorna l'ultimo indirizzo valido incontrato
 * (scritto da un proxy fidato), mai un valore arbitrario del client.
 */
export function resolveClientIp(peer: string, xff: string | undefined, trustedCidrs: string[]): string {
  const peerIp = normalize(withoutZone(peer));
  if (trustedCidrs.length === 0) return peerIp;
  const list = cidrBlockList(trustedCidrs);
  if (!isTrusted(peerIp, list)) return peerIp;

  const hops = (xff ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  let candidate = peerIp;
  for (let i = hops.length - 1; i >= 0; i--) {
    // Zone id rimosso: la voce e' scritta dal client, mai copiarne il testo libero.
    const hop = normalize(withoutZone(hops[i] ?? ''));
    if (!isIPv4(hop) && !isIPv6(hop)) break;
    if (!isTrusted(hop, list)) return hop;
    candidate = hop;
  }
  return candidate;
}

/** Espande un IPv6 (senza zone) in 8 gruppi numerici. */
export function ipv6Groups(ip: string): number[] {
  let text = ip;
  // IPv4 incorporato nella coda ("::1.2.3.4"): convertito in due gruppi.
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (v4?.[1] !== undefined) {
    const [a = 0, b = 0, c = 0, d = 0] = v4[1].split('.').map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const parse = (s: string) => (s === '' ? [] : s.split(':').map((g) => parseInt(g, 16)));
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const zeros = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

/** Forma compressa RFC 5952: la sequenza di zeri piu' lunga (>= 2 gruppi) diventa "::". */
function formatIpv6(groups: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < groups.length; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < groups.length && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

/**
 * Unica forma in cui l'IP viene memorizzato: IPv4 → a.b.c.0/24, IPv6 → /48.
 * Lancia su input non valido (i chiamanti passano l'output di resolveClientIp).
 */
export function truncateIp(ip: string): string {
  const addr = normalize(withoutZone(ip.trim()));
  if (isIPv4(addr)) {
    const [a, b, c] = addr.split('.');
    return `${a}.${b}.${c}.0/24`;
  }
  if (isIPv6(addr)) {
    const groups = ipv6Groups(addr.toLowerCase());
    return `${formatIpv6([...groups.slice(0, 3), 0, 0, 0, 0, 0])}/48`;
  }
  throw new TypeError('truncateIp: indirizzo IP non valido');
}
