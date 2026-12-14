import 'reflect-metadata';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { Controller, Get, Module, Post, Put, Req, type INestApplication } from '@nestjs/common';
import type { Request } from 'express';
import ldapjs from 'ldapjs';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { AccessRuntime } from '../../access/access-runtime.js';
import type { BootstrapConfig } from '../../config/bootstrap-config.js';
import { SecretBox } from '../../crypto/secret-box.js';
import { createTempDatabase } from '../../database/test-db.js';
import { ENTITIES, MIGRATIONS } from '../../database/schema.list.js';
import { createSurfaceApp } from '../../http/create-surface-app.js';
import { Scope, Surface } from '../../http/surface.decorator.js';
import { SharedModule } from '../../shared/shared.module.js';
import { requireTestDatabaseUrl } from '../../test-support/test-database-url.js';
import { AdminAuthModule } from './admin-auth.module.js';

const ADMIN_ORIGIN = 'https://admin.varcopa.example';

const cfg = {
  nodeEnv: 'test',
  adminOrigin: ADMIN_ORIGIN,
  sessionKey: Buffer.alloc(48, 3),
  // Il peer di supertest e' loopback: XFF stabilisce l'IP client di ogni test.
  trustedProxyCidrs: ['127.0.0.0/8', '::1/128'],
  ldap: { url: 'mock', mock: true, bindDn: '', bindPassword: '', baseDn: '', groupRoles: {}, caFile: null, userDomain: null },
} as unknown as BootstrapConfig;

/** Controller di sola prova per la guardia (le route admin reali arrivano con Task 14). */
@Surface('admin')
@Controller('api/admin/test-guard')
class GuardProbeController {
  @Get()
  @Scope('admin:read')
  read(@Req() req: Request) {
    return { ok: true, who: req.adminPrincipal };
  }
  @Post()
  @Scope('admin:write')
  create() {
    return { ok: true };
  }
  @Put()
  @Scope('admin:write')
  replace() {
    return { ok: true };
  }
  @Post('read-post')
  @Scope('admin:read')
  readPost() {
    return { ok: true };
  }
  @Get('ignoto')
  @Scope('admin:boh')
  unknownScope() {
    return { ok: true };
  }
}
@Module({ controllers: [GuardProbeController] })
class GuardProbeModule {}

interface ObsRow {
  surface: string;
  kind: string;
  status: number;
  path: string;
  ip_trunc: string;
}

describe('autenticazione admin (Postgres, LDAP mock)', () => {
  let ds: DataSource;
  let drop: () => Promise<void>;
  let runtime: AccessRuntime;
  let app: INestApplication;
  let ipSeq = 0;
  let ip: string;

  const http = () => request(app.getHttpServer());
  const login = (username: unknown, password: unknown, origin: string | null = ADMIN_ORIGIN) => {
    const r = http().post('/api/admin/auth/login').set('X-Forwarded-For', ip);
    if (origin !== null) r.set('Origin', origin);
    return r.send({ username, password });
  };
  const cookieOf = (res: request.Response): string => {
    const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
    return (raw?.[0] ?? '').split(';')[0] ?? '';
  };
  const agentAs = async (role: 'admin' | 'viewer') => {
    const cookie = cookieOf(await login(role, role).expect(200));
    return {
      cookie,
      get: (path: string) => http().get(path).set('Cookie', cookie).set('X-Forwarded-For', ip),
      post: (path: string) => http().post(path).set('Cookie', cookie).set('X-Forwarded-For', ip),
      put: (path: string) => http().put(path).set('Cookie', cookie).set('X-Forwarded-For', ip),
    };
  };
  const lastObservation = async (): Promise<ObsRow | undefined> => {
    await runtime.observations.flush();
    return ((await ds.query('select * from access_observations order by last_seen desc, id desc limit 1')) as ObsRow[])[0];
  };

  beforeAll(async () => {
    const tmp = await createTempDatabase(requireTestDatabaseUrl(), 'adm');
    drop = tmp.drop;
    ds = await new DataSource({ type: 'postgres', url: tmp.url, entities: ENTITIES, migrations: MIGRATIONS, synchronize: false }).initialize();
    await ds.runMigrations();
  });
  afterAll(async () => {
    try {
      await ds?.destroy();
    } finally {
      await drop?.();
    }
  });

  beforeEach(async () => {
    // Runtime e app nuovi per test: contatori di rate limit isolati; IP client diverso (/24) per test.
    ip = `10.0.${++ipSeq}.7`;
    await ds.query('delete from access_observations');
    await ds.query('delete from admin_audit');
    runtime = new AccessRuntime({
      dataSource: ds,
      secretBox: new SecretBox(new Map([['k1', Buffer.alloc(32, 9)]]), 'k1'),
      redis: null,
      subscriber: null,
    });
    await runtime.start();
    app = await createSurfaceApp(
      'admin',
      [SharedModule.forRoot({ config: cfg, dataSource: ds, access: runtime }), AdminAuthModule.register({ loginFailureFloorMs: 0 }), GuardProbeModule],
      cfg,
      { onReject: runtime.onReject('admin') },
    );
  });
  afterEach(async () => {
    await app?.close();
    await runtime?.close();
  });

  describe('login', () => {
    it('login mock ok → cookie HttpOnly Secure SameSite=Strict', async () => {
      const r = await login('admin', 'admin').expect(200);
      const setCookie = (r.headers['set-cookie'] as unknown as string[])[0] ?? '';
      expect(setCookie).toMatch(/HttpOnly.*Secure.*SameSite=Strict/i);
      expect(setCookie).toMatch(/^vpa_admin=[A-Za-z0-9_-]{43};/);
      expect(setCookie).toContain('Path=/api/admin');
      expect(setCookie).not.toMatch(/Domain=/i);
      expect(r.body).toEqual({ username: 'admin', role: 'admin', version: 'dev' });
      expect(r.headers['cache-control']).toBe('no-store');
    });

    it('GET /me restituisce solo username, ruolo e versione dell\'applicazione', async () => {
      const viewer = await agentAs('viewer');
      const r = await viewer.get('/api/admin/auth/me').expect(200);
      expect(r.body).toEqual({ username: 'viewer', role: 'viewer', version: 'dev' });
      expect(r.headers['cache-control']).toBe('no-store');
    });

    it('login senza Origin admin → 403 (anche il login e\' una mutazione)', async () => {
      await login('admin', 'admin', null).expect(403);
      await login('admin', 'admin', 'https://evil.example').expect(403);
    });

    it('body non valido → 400 { errore }, registrato come rifiuto admin', async () => {
      const r = await login(42, 'admin').expect(400);
      expect(r.body).toEqual({ errore: expect.any(String) });
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'bad_request', status: 400 });
      await login('admin', ['admin']).expect(400);
      await login('a'.repeat(300), 'admin').expect(400);
      await login('ad\nmin', 'admin').expect(400);
    });

    it('utente ignoto e password errata: stessa risposta (nessuna enumerazione)', async () => {
      const a = await login('admin', 'x').expect(401);
      const b = await login('nessuno', 'x').expect(401);
      const c = await login('admin', '').expect(401);
      expect(a.body).toEqual({ errore: expect.any(String) });
      expect(b.body).toEqual(a.body);
      expect(c.body).toEqual(a.body);
      expect(a.headers['set-cookie']).toBeUndefined();
      expect(a.headers['cache-control']).toBe('no-store');
    });

    it('login fallito registrato come rifiuto admin', async () => {
      await login('admin', 'x');
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'login_failed', status: 401, ip_trunc: `${ip.split('.').slice(0, 3).join('.')}.0/24` });
    });

    it('login, fallimenti e logout in audit, mai la password', async () => {
      await login('admin', 'password-sbagliata').expect(401);
      const admin = await agentAs('admin');
      await admin.post('/api/admin/auth/logout').set('Origin', ADMIN_ORIGIN).expect(204);
      const rows = (await ds.query('select actor, action, target, after from admin_audit order by id')) as { actor: string; action: string }[];
      expect(rows.map((r) => [r.actor, r.action])).toEqual([
        ['admin', 'auth.login_failed'],
        ['admin', 'auth.login'],
        ['admin', 'auth.logout'],
      ]);
      expect(JSON.stringify(rows)).not.toContain('password-sbagliata');
      expect(JSON.stringify(rows)).not.toContain(admin.cookie.split('=')[1]);
    });

    it('sesto tentativo fallito → 429', async () => {
      for (let i = 0; i < 5; i++) await login('admin', 'x').expect(401);
      const r = await login('admin', 'x').expect(429);
      expect(r.body).toEqual({ errore: expect.any(String) });
      expect(Number(r.headers['retry-after'])).toBeGreaterThan(0);
      // Bloccato anche con la password giusta, finche' la finestra non scade.
      await login('admin', 'admin').expect(429);
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'rate_limited', status: 429 });
    });

    it('limite per IP: 5 fallimenti con username diversi → il sesto e\' 429', async () => {
      for (let i = 0; i < 5; i++) await login(`utente${i}`, 'x').expect(401);
      await login('viewer', 'viewer').expect(429);
    });

    it('limite per username indipendente dall\'IP e dalle maiuscole', async () => {
      for (let i = 0; i < 5; i++) {
        ip = `10.200.${i}.1`;
        await login(i % 2 ? 'ADMIN' : 'admin', 'x').expect(401);
      }
      ip = '10.201.0.1';
      await login('Admin', 'admin').expect(429);
    });

    it('tentativi concorrenti: mai oltre 5 verifiche per finestra', async () => {
      const results = await Promise.all(Array.from({ length: 12 }, () => login('admin', 'x')));
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 401)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(7);
    });

    it('LDAP irraggiungibile → 503 { errore }, il tentativo non consuma il limite', async () => {
      const realCfg = {
        ...cfg,
        ldap: { url: 'ldap://127.0.0.1:1', mock: false, bindDn: 'cn=svc', bindPassword: 'svc', baseDn: 'dc=x', groupRoles: {}, caFile: null, userDomain: null },
      } as BootstrapConfig;
      const down = await createSurfaceApp(
        'admin',
        [SharedModule.forRoot({ config: realCfg, dataSource: ds, access: runtime }), AdminAuthModule.register({ loginFailureFloorMs: 0 })],
        realCfg,
      );
      try {
        for (let i = 0; i < 7; i++) {
          const r = await request(down.getHttpServer())
            .post('/api/admin/auth/login')
            .set('Origin', ADMIN_ORIGIN)
            .set('X-Forwarded-For', ip)
            .send({ username: 'mario', password: 'pw-segreta' })
            .expect(503);
          expect(r.body).toEqual({ errore: expect.any(String) });
        }
        expect(await runtime.settings.get('system.authRealSeen')).toBe(false);
      } finally {
        await down.close();
      }
    });

    it('i login riusciti non consumano il limite', async () => {
      for (let i = 0; i < 7; i++) await login('admin', 'admin').expect(200);
    });

    it('nuovo login con cookie esistente: la sessione precedente viene revocata', async () => {
      const admin = await agentAs('admin');
      const r = await http().post('/api/admin/auth/login').set('Cookie', admin.cookie).set('Origin', ADMIN_ORIGIN).set('X-Forwarded-For', ip).send({ username: 'admin', password: 'admin' }).expect(200);
      expect(cookieOf(r)).not.toBe(admin.cookie);
      await admin.get('/api/admin/auth/me').expect(401);
    });

    it('il login mock non imposta system.authRealSeen', async () => {
      await login('admin', 'admin').expect(200);
      expect(await runtime.settings.get('system.authRealSeen')).toBe(false);
    });
  });

  describe('logout e sessioni', () => {
    it('logout revoca la sessione e cancella il cookie', async () => {
      const admin = await agentAs('admin');
      const r = await admin.post('/api/admin/auth/logout').set('Origin', ADMIN_ORIGIN).expect(204);
      const cleared = (r.headers['set-cookie'] as unknown as string[])[0] ?? '';
      expect(cleared).toMatch(/^vpa_admin=;/);
      expect(cleared).toMatch(/Max-Age=0/);
      await admin.get('/api/admin/auth/me').expect(401);
    });

    it('logout senza sessione valida: 204, cookie cancellato, nessun audit; Origin comunque richiesta', async () => {
      const r = await http().post('/api/admin/auth/logout').set('Origin', ADMIN_ORIGIN).set('Cookie', `vpa_admin=${'A'.repeat(43)}`).expect(204);
      expect(((r.headers['set-cookie'] as unknown as string[])[0] ?? '')).toMatch(/^vpa_admin=;.*Max-Age=0/);
      await http().post('/api/admin/auth/logout').set('Origin', ADMIN_ORIGIN).expect(204);
      expect(await ds.query('select 1 from admin_audit')).toHaveLength(0);
      const admin = await agentAs('admin');
      await admin.post('/api/admin/auth/logout').expect(403);
      await admin.get('/api/admin/auth/me').expect(200);
    });

    it('senza cookie, cookie ignoto o malformato → 401 { errore }', async () => {
      const r = await http().get('/api/admin/auth/me').expect(401);
      expect(r.body).toEqual({ errore: expect.any(String) });
      await http().get('/api/admin/auth/me').set('Cookie', `vpa_admin=${'A'.repeat(43)}`).expect(401);
      await http().get('/api/admin/auth/me').set('Cookie', 'vpa_admin=%%%').expect(401);
      await http().get('/api/admin/test-guard').expect(401);
    });

    it('due cookie vpa_admin (ambiguo) → 401', async () => {
      const admin = await agentAs('admin');
      await http().get('/api/admin/auth/me').set('Cookie', `${admin.cookie}; vpa_admin=${'B'.repeat(43)}`).expect(401);
    });

    it('accesso senza sessione registrato come rifiuto admin', async () => {
      await http().get('/api/admin/test-guard').set('X-Forwarded-For', ip).expect(401);
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'no_key', status: 401, path: '/api/admin/test-guard' });
    });
  });

  describe('guardia: ruoli e Origin', () => {
    it('viewer puo\' leggere', async () => {
      const viewer = await agentAs('viewer');
      const r = await viewer.get('/api/admin/test-guard').expect(200);
      expect(r.body).toEqual({ ok: true, who: { username: 'viewer', role: 'viewer' } });
    });

    it('viewer non può mutare', async () => {
      const viewer = await agentAs('viewer');
      await viewer.post('/api/admin/test-guard').set('Origin', ADMIN_ORIGIN).send({}).expect(403);
      await viewer.put('/api/admin/test-guard').set('Origin', ADMIN_ORIGIN).send({}).expect(403);
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'forbidden_role', status: 403, path: '/api/admin/test-guard' });
    });

    it('admin muta con Origin admin', async () => {
      const admin = await agentAs('admin');
      await admin.post('/api/admin/test-guard').set('Origin', ADMIN_ORIGIN).send({}).expect(201);
      await admin.put('/api/admin/test-guard').set('Origin', ADMIN_ORIGIN).send({}).expect(200);
    });

    it('mutazione senza Origin admin → 403', async () => {
      const admin = await agentAs('admin');
      await admin.put('/api/admin/test-guard').send({}).expect(403);
      await admin.post('/api/admin/test-guard').set('Origin', 'https://evil.example').send({}).expect(403);
      await admin.post('/api/admin/test-guard').set('Origin', `${ADMIN_ORIGIN}/`).send({}).expect(403);
      // Anche con scope di sola lettura: il metodo decide il controllo Origin.
      await admin.post('/api/admin/test-guard/read-post').send({}).expect(403);
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'origin_not_allowed', status: 403 });
    });

    it('scope sconosciuto → 403 (default deny)', async () => {
      const admin = await agentAs('admin');
      await admin.get('/api/admin/test-guard/ignoto').expect(403);
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'forbidden_role', status: 403, path: '/api/admin/test-guard/ignoto' });
    });
  });

  describe('LDAP reale (server ldapjs in processo, ldap:// solo nei test)', () => {
    const BASE = 'dc=comune,dc=example';
    const SVC_DN = 'cn=svc,dc=comune,dc=example';
    const ADMIN_GROUP = 'cn=varcopa-admin,ou=gruppi,dc=comune,dc=example';
    const USER_DN = 'cn=mario rossi,ou=utenti,dc=comune,dc=example';
    const PASSWORDS: Record<string, string> = { [SVC_DN]: 'svc-pass', [USER_DN]: 'giusta' };
    const ENTRIES = [
      {
        dn: USER_DN,
        // Nomi di attributo con il case di AD: filter.matches() di ldapjs li confronta esatti.
        attributes: { objectClass: 'person', sAMAccountName: 'mario', userPrincipalName: 'mario@comune.example', memberOf: [ADMIN_GROUP] },
      },
    ];
    let server: ldapjs.Server;
    let ldapApp: INestApplication;
    let url = '';
    const binds: string[] = [];
    const norm = (dn: unknown) => String(dn).replace(/,\s+/g, ',').toLowerCase();
    const ldapLogin = (username: string, password: string) =>
      request(ldapApp.getHttpServer())
        .post('/api/admin/auth/login')
        .set('Origin', ADMIN_ORIGIN)
        .set('X-Forwarded-For', ip)
        .send({ username, password });

    beforeAll(async () => {
      server = ldapjs.createServer();
      server.bind(BASE, (req: { dn: unknown; credentials: string }, res: { end(): void }, next: (err?: unknown) => void) => {
        const dn = norm(req.dn);
        binds.push(dn);
        const pw = req.credentials;
        if (PASSWORDS[dn] === undefined || PASSWORDS[dn] !== pw) return next(new ldapjs.InvalidCredentialsError());
        res.end();
        return next();
      });
      type SearchRes = { attributes: string[]; send(entry: { dn: string; attributes: object }): void; end(): void };
      server.search(BASE, (req: ldapjs.SearchRequest, res: SearchRes, next: () => void) => {
        // Il server ldapjs 3 confronta i nomi richiesti (memberOf) con quelli dell'entry in minuscolo
        // e scarterebbe tutto: lista vuota = tutti gli attributi (limite del solo server di test).
        res.attributes = [];
        for (const e of ENTRIES) if (req.filter.matches(e.attributes)) res.send({ dn: e.dn, attributes: { ...e.attributes } });
        res.end();
        next();
      });
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
      url = server.url;
    });
    afterAll(async () => {
      await new Promise<void>((ok) => (server ? server.close(() => ok()) : ok()));
    });
    beforeEach(async () => {
      const ldapCfg = {
        ...cfg,
        ldap: { url, mock: false, bindDn: SVC_DN, bindPassword: 'svc-pass', baseDn: BASE, groupRoles: { [ADMIN_GROUP]: 'admin' }, caFile: null, userDomain: null },
      } as BootstrapConfig;
      ldapApp = await createSurfaceApp(
        'admin',
        [SharedModule.forRoot({ config: ldapCfg, dataSource: ds, access: runtime }), AdminAuthModule.register({ loginFailureFloorMs: 0 })],
        ldapCfg,
        { onReject: runtime.onReject('admin') },
      );
    });
    afterEach(async () => {
      await ldapApp?.close();
    });

    it('login riuscito: principal con il nome canonico della directory; marker authRealSeen scritto', async () => {
      const r = await ldapLogin('mario@comune.example', 'giusta').expect(200);
      expect(r.body).toEqual({ username: 'mario', role: 'admin', version: 'dev' });
      const audit = (await ds.query(`select actor from admin_audit where action = 'auth.login'`)) as { actor: string }[];
      expect(audit).toEqual([{ actor: 'mario' }]);
      expect(await runtime.settings.get('system.authRealSeen')).toEqual(expect.any(String));
      await ds.query(`delete from app_settings where key = 'system.authRealSeen'`);
    });

    it('password errata → 401 (non 503), registrata; il sesto tentativo → 429', async () => {
      binds.length = 0;
      const wrong = await ldapLogin('mario', 'sbagliata').expect(401);
      // L'utente e' stato trovato e la password verificata con un bind sul suo DN.
      expect(binds).toEqual([SVC_DN, USER_DN]);
      const unknown = await ldapLogin('nessuno', 'sbagliata').expect(401);
      // Nessuna enumerazione: stessa risposta per utente esistente e ignoto.
      expect(unknown.body).toEqual(wrong.body);
      expect(wrong.body).toEqual({ errore: expect.any(String) });
      expect(await lastObservation()).toMatchObject({ surface: 'admin', kind: 'login_failed', status: 401 });
      const audit = (await ds.query(`select actor from admin_audit where action = 'auth.login_failed' order by id`)) as { actor: string }[];
      expect(audit.map((a) => a.actor)).toEqual(['mario', 'nessuno']);
      for (let i = 0; i < 3; i++) await ldapLogin('mario', 'sbagliata').expect(401);
      // 5 fallimenti dallo stesso IP: i posti restano contati.
      await ldapLogin('mario', 'giusta').expect(429);
    });
  });
});
