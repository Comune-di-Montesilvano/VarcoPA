import type { Request, Response } from 'express';
import { SESSION_ABSOLUTE_MS } from './admin-sessions.service.js';

export const ADMIN_COOKIE = 'vpa_admin';
/** Il cookie va solo alle API admin; nessun Domain (solo l'host che l'ha emesso). */
const ATTRIBUTES = 'Path=/api/admin; HttpOnly; Secure; SameSite=Strict';

export function setSessionCookie(res: Response, token: string): void {
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=${token}; Max-Age=${SESSION_ABSOLUTE_MS / 1000}; ${ATTRIBUTES}`);
}

export function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Max-Age=0; ${ATTRIBUTES}`);
}

/**
 * Valore del cookie di sessione, o undefined se assente. Piu' cookie con lo
 * stesso nome (es. uno impostato da un altro host del dominio) → undefined:
 * mai scegliere quale usare.
 */
export function readSessionCookie(req: Request): string | undefined {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return undefined;
  const values: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === ADMIN_COOKIE) values.push(part.slice(eq + 1).trim());
  }
  return values.length === 1 ? values[0] : undefined;
}
