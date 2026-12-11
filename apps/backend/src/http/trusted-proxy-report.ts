import type { BootstrapConfig } from '../config/bootstrap-config.js';

export interface StartupLogLine {
  level: 'log' | 'warn';
  message: string;
}

/**
 * Righe di log all'avvio sulla fiducia nei proxy (spec §5.4.5). Con
 * TRUSTED_PROXY_CIDRS vuoto l'IP del client e' il peer TCP: dietro il proxy
 * esterno (e dietro il nginx della console) e' lo stesso per tutti, quindi
 * rate limit, blocco dei login e statistiche per IP collassano su un solo
 * bucket. In production e' un avviso esplicito per ciascun listener.
 */
export function trustedProxyReport(cfg: Pick<BootstrapConfig, 'nodeEnv' | 'trustedProxyCidrs'>): StartupLogLine[] {
  const cidrs = cfg.trustedProxyCidrs;
  const lines: StartupLogLine[] = [
    {
      level: 'log',
      message:
        cidrs.length === 0
          ? 'proxy fidati (TRUSTED_PROXY_CIDRS): nessuno, X-Forwarded-For ignorato: IP del client = peer TCP'
          : `proxy fidati (TRUSTED_PROXY_CIDRS): ${cidrs.length} CIDR [${cidrs.join(', ')}], X-Forwarded-For letto solo da questi peer`,
    },
  ];
  if (cidrs.length === 0 && cfg.nodeEnv === 'production') {
    lines.push(
      {
        level: 'warn',
        message:
          '*** ATTENZIONE listener pubblico: TRUSTED_PROXY_CIDRS vuoto. Dietro il proxy esterno tutti i client hanno lo stesso IP: ' +
          'il rate limit per IP (/24) diventa un unico limite per tutto il sito e le statistiche per IP non distinguono i client. ' +
          'Impostare il peer del proxy (docs/cutover-scuole.md, passo 0) prima del passo 3 del cutover. ***',
      },
      {
        level: 'warn',
        message:
          '*** ATTENZIONE listener admin: TRUSTED_PROXY_CIDRS vuoto. Tutti gli admin arrivano dal nginx della console con lo stesso IP: ' +
          'il blocco dei login per IP vale per tutti insieme. Aggiungere la subnet della rete del compose (docs/cutover-scuole.md, passo 0). ***',
      },
    );
  }
  return lines;
}
