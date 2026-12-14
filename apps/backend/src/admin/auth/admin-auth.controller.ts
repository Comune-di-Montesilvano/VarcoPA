import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Logger,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ObservationsService } from '../../access/observations.service.js';
import { RateLimitService } from '../../access/rate-limit.service.js';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { truncateIp } from '../../http/client-ip.js';
import { Scope, Surface } from '../../http/surface.decorator.js';
import { AppSettingsService } from '../../settings/app-settings.service.js';
import { BOOTSTRAP_CONFIG } from '../../shared/shared.module.js';
import { AdminAuditService } from '../audit/admin-audit.service.js';
import { ADMIN_SCOPES } from './admin-scopes.js';
import { clearSessionCookie, readSessionCookie, setSessionCookie } from './admin-cookie.js';
import type { AdminPrincipal } from './admin-principal.js';
import { AdminSessionsService } from './admin-sessions.service.js';
import { markRealAuthSeen } from './auth-mode-lock.js';
import { LdapService, LdapUnavailableError } from './ldap.service.js';
import { appVersion } from '../../http/app-version.js';

export const LOGIN_OPTIONS: unique symbol = Symbol('varcopa:admin-login-options');
export interface LoginOptions {
  /**
   * Durata minima di un login fallito: utente ignoto e password errata
   * rispondono dopo lo stesso tempo (il percorso LDAP dell'utente ignoto e'
   * piu' breve: niente bind utente).
   */
  loginFailureFloorMs: number;
}

/** 5 tentativi falliti per 15 minuti, per username e per IP (troncato). */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_WINDOW_SEC = 15 * 60;
const MAX_USERNAME = 256;
const MAX_PASSWORD = 1024;
/** Solo caratteri stampabili: lo username finisce in audit e nelle chiavi di rate limit. */
const USERNAME_FORMAT = /^\P{Cc}+$/u;

const AUDIT_TARGET = 'admin_session';
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, Math.max(0, ms)));

function safeTruncateIp(ip: string | undefined): string {
  try {
    return truncateIp(ip ?? '');
  } catch {
    return '';
  }
}

function parseCredentials(body: unknown): { username: string; password: string } {
  const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const { username, password } = b;
  if (
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    username.trim() === '' ||
    username.length > MAX_USERNAME ||
    password.length > MAX_PASSWORD ||
    !USERNAME_FORMAT.test(username)
  ) {
    throw new BadRequestException();
  }
  return { username: username.trim(), password };
}

/**
 * Login, logout e utente corrente del listener admin (spec §5.4.6). Il
 * controllo di Origin, sessione e ruolo e' di AdminAuthGuard.
 */
@Surface('admin')
@Controller('api/admin/auth')
export class AdminAuthController {
  private readonly logger = new Logger('AdminAuthController');
  private realAuthMarked = false;

  constructor(
    private readonly ldap: LdapService,
    private readonly sessions: AdminSessionsService,
    private readonly audit: AdminAuditService,
    private readonly rateLimit: RateLimitService,
    private readonly observations: ObservationsService,
    private readonly settings: AppSettingsService,
    @Inject(BOOTSTRAP_CONFIG) private readonly cfg: BootstrapConfig,
    @Inject(LOGIN_OPTIONS) private readonly options: LoginOptions,
  ) {}

  @Post('login')
  @HttpCode(200)
  @Scope(ADMIN_SCOPES.anonymous)
  async login(@Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<AdminPrincipal & { version: string }> {
    const started = Date.now();
    let credentials: { username: string; password: string };
    try {
      credentials = parseCredentials(body);
    } catch (err) {
      this.observations.recordRejection(req, 400, 'bad_request', 'admin');
      throw err;
    }
    const { username, password } = credentials;
    const ipTrunc = safeTruncateIp(req.clientIp);
    // Bucket per utente sull'input (minuscolo, senza spazi): il nome canonico si
    // conosce solo dopo la ricerca LDAP. Alias dello stesso utente (mario,
    // mario@comune.example) hanno bucket distinti; il bucket per IP li limita
    // comunque insieme.
    const buckets = [`login:user:${username.trim().toLowerCase()}`, `login:ip:${ipTrunc}`];

    // Il tentativo si conta prima di verificarlo (atomico: richieste concorrenti
    // non superano il limite) e si annulla se non e' un fallimento: contano
    // solo i tentativi falliti.
    const slots = await Promise.all(buckets.map((b) => this.rateLimit.acquire(b, LOGIN_MAX_FAILURES, LOGIN_WINDOW_SEC)));
    const releaseAll = () => Promise.all(slots.map((s) => s.release()));
    if (slots.some((s) => !s.allowed)) {
      await releaseAll();
      this.observations.recordRejection(req, 429, 'rate_limited', 'admin');
      res.setHeader('Retry-After', String(this.rateLimit.retryAfter(LOGIN_WINDOW_SEC)));
      throw new HttpException({ errore: 'troppi tentativi di accesso, riprovare piu\' tardi' }, 429);
    }

    let principal: AdminPrincipal | null;
    try {
      principal = await this.ldap.authenticate(username, password);
    } catch (err) {
      await releaseAll();
      if (err instanceof LdapUnavailableError) {
        this.logger.error(err.message);
        throw new ServiceUnavailableException();
      }
      throw err;
    }

    if (!principal) {
      // Stesso percorso per utente ignoto e password errata: nessuna enumerazione.
      // Il tempo minimo vale anche se l'audit fallisce (500, ma dopo lo stesso tempo).
      try {
        this.observations.recordRejection(req, 401, 'login_failed', 'admin');
        await this.audit.log({ actor: username, action: 'auth.login_failed', target: AUDIT_TARGET, after: { ip: ipTrunc } });
      } finally {
        await sleep(started + this.options.loginFailureFloorMs - Date.now());
      }
      throw new UnauthorizedException({ errore: 'credenziali non valide' });
    }

    await releaseAll();
    if (!this.cfg.ldap.mock) await this.markRealAuth();
    // Session fixation: una sessione gia' presente viene revocata, il token e' sempre nuovo.
    const previous = readSessionCookie(req);
    if (previous !== undefined) await this.sessions.revoke(previous);
    const token = await this.sessions.create(principal);
    await this.audit.log({ actor: principal.username, action: 'auth.login', target: AUDIT_TARGET, after: { role: principal.role, ip: ipTrunc } });
    setSessionCookie(res, token);
    return { username: principal.username, role: principal.role, version: appVersion() };
  }

  @Post('logout')
  @HttpCode(204)
  @Scope(ADMIN_SCOPES.anonymous)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    // Anche senza sessione valida (scaduta, revocata): il cookie si cancella sempre.
    const token = readSessionCookie(req);
    const principal = token === undefined ? null : await this.sessions.resolve(token);
    if (token !== undefined && principal) {
      await this.sessions.revoke(token);
      await this.audit.log({ actor: principal.username, action: 'auth.logout', target: AUDIT_TARGET });
    }
    clearSessionCookie(res);
  }

  @Get('me')
  @Scope(ADMIN_SCOPES.read)
  me(@Req() req: Request): AdminPrincipal & { version: string } {
    const p = req.adminPrincipal as AdminPrincipal;
    return { username: p.username, role: p.role, version: appVersion() };
  }

  /** Lock del mock LDAP (auth-mode-lock): errori registrati, mai bloccanti per il login. */
  private async markRealAuth(): Promise<void> {
    if (this.realAuthMarked) return;
    try {
      await markRealAuthSeen(this.settings);
      this.realAuthMarked = true;
    } catch (err) {
      this.logger.error(`system.authRealSeen non scritto: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
