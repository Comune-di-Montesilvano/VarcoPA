import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import {
  Body,
  Controller,
  Get,
  HttpException,
  Module,
  NotFoundException,
  Post,
  Req,
  Logger,
  type INestApplication,
} from '@nestjs/common';
import type { Request } from 'express';
import request from 'supertest';
import type { BootstrapConfig } from '../config/bootstrap-config.js';
import { Scope, Surface } from './surface.decorator.js';
import { createSurfaceApp } from './create-surface-app.js';
import type { RejectHook } from './hardening.js';

const cfg = { trustedProxyCidrs: ['127.0.0.1/32', '::1/128'] } as BootstrapConfig;
const untrustedCfg = { trustedProxyCidrs: [] as string[] } as BootstrapConfig;

@Surface('public')
@Controller('public')
class PublicCtl {
  @Get('ping') ping() {
    return { ok: true };
  }
  @Get('boom') boom(): never {
    throw new Error('segreto interno /app/src/x.ts');
  }
  @Get('missing') missing(): never {
    throw new NotFoundException('dettaglio interno');
  }
  @Get('custom') custom(): never {
    throw new HttpException({ errore: 'messaggio esplicito' }, 409);
  }
  @Get('ip') ip(@Req() req: Request) {
    return { ip: req.clientIp };
  }
}

@Surface('admin')
@Scope('admin:write')
@Controller('api/admin/echo')
class AdminEcho {
  @Post() echo(@Body() body: unknown) {
    return { body };
  }
  @Get() get() {
    return { ok: true };
  }
}

@Module({ controllers: [PublicCtl] })
class PublicModule {}

@Module({ controllers: [AdminEcho] })
class AdminModule {}

/** Invia una request line grezza, senza la normalizzazione del client HTTP. */
function rawRequest(server: Server, requestLine: string, method = 'GET'): Promise<{ status: number; text: string }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (c: string) => (data += c));
    socket.on('error', reject);
    socket.on('end', () => {
      const m = /^HTTP\/1\.1 (\d{3})/.exec(data);
      resolve({ status: m ? Number(m[1]) : 0, text: data });
    });
    socket.write(`${method} ${requestLine} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
  });
}

function expectSecurityHeaders(res: request.Response): void {
  expect(res.headers['x-content-type-options']).toBe('nosniff');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
  expect(res.headers['x-frame-options']).toBe('DENY');
  expect(res.headers['content-security-policy']).toBe("default-src 'none'");
}

describe('applyHardening (listener public)', () => {
  let app: INestApplication;
  let server: Server;
  const onReject = vi.fn<RejectHook>();

  beforeAll(async () => {
    app = await createSurfaceApp('public', [PublicModule], cfg, onReject);
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });
  afterAll(async () => app?.close());
  beforeEach(() => onReject.mockReset());

  it('GET dichiarato → 200 con header di sicurezza', async () => {
    const res = await request(server).get('/public/ping').expect(200, { ok: true });
    expectSecurityHeaders(res);
    expect(onReject).not.toHaveBeenCalled();
  });

  it('HEAD su public → 200', async () => request(server).head('/public/ping').expect(200));

  it('POST su public → 405', async () => {
    const res = await request(server).post('/public/ping').expect(405);
    expect(res.body).toEqual({ errore: expect.any(String) });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['allow']).toBe('GET, HEAD, OPTIONS');
    expectSecurityHeaders(res);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 405, 'method_not_allowed');
  });

  it('POST su /scuole.php → 405 notificato come legacy, con CORS *', async () => {
    const res = await request(server).post('/scuole.php?x=1').expect(405);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 405, 'legacy');
    onReject.mockReset();
    const other = await request(server).post('/public/scuole.php').expect(405);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 405, 'method_not_allowed');
  });

  it.each(['put', 'delete', 'patch'] as const)('%s su public → 405', async (m) => {
    await request(server)[m]('/public/ping').expect(405);
  });

  it('path non canonico → 400 JSON no-store', async () => {
    const res = await request(server).get('/public/%2e%2e/x').expect(400).expect('cache-control', 'no-store');
    expect(res.body).toEqual({ errore: expect.any(String) });
    expectSecurityHeaders(res);
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 400, 'bad_path');
  });

  it('path non canonico rifiutato prima del controllo metodo', async () => {
    await request(server).post('/public//ping').expect(400);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 400, 'bad_path');
  });

  it('il middleware vede la request-target grezza (Express non decodifica)', async () => {
    const res = await rawRequest(server, '/public/%2e%2e/ping');
    expect(res.status).toBe(400);
    const req = onReject.mock.calls[0]?.[0] as Request;
    expect(req.originalUrl).toBe('/public/%2e%2e/ping');
  });

  it.each(['/public/%01', '/public/%c0%ae', '/public/x#frag'])('request line grezza %s → 400 bad_path', async (target) => {
    const res = await rawRequest(server, target);
    expect(res.status).toBe(400);
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 400, 'bad_path');
  });

  it.each(['/public\\ping', '/public/./ping', '/public/%2fping', 'http://evil/public/ping', '/public/ping;x'])(
    'request line grezza %s → 400',
    async (target) => {
      const res = await rawRequest(server, target);
      expect(res.status).toBe(400);
      expect(res.text).toContain('"errore"');
    },
  );

  it('absolute-form: l\'URL grezzo arriva intatto al controllo', async () => {
    await rawRequest(server, 'http://evil/public/ping');
    const req = onReject.mock.calls[0]?.[0] as Request;
    expect(req.originalUrl).toBe('http://evil/public/ping');
  });

  it('path ignoto → 404 JSON no-store con onReject not_found', async () => {
    const res = await request(server).get('/public/nope').expect(404);
    expect(res.body).toEqual({ errore: expect.any(String) });
    expect(res.headers['cache-control']).toBe('no-store');
    expectSecurityHeaders(res);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 404, 'not_found');
  });

  it('404 lanciato da un controller non e\' un not_found di routing e non espone il messaggio', async () => {
    const res = await request(server).get('/public/missing').expect(404);
    expect(JSON.stringify(res.body)).not.toContain('dettaglio interno');
    expect(onReject).not.toHaveBeenCalled();
  });

  it('onReject riceve req.clientIp gia\' risolto anche su 400 e 405', async () => {
    await request(server).get('/public//ping').set('X-Forwarded-For', '198.51.100.7').expect(400);
    await request(server).post('/public/ping').set('X-Forwarded-For', '198.51.100.8').expect(405);
    const ips = onReject.mock.calls.map(([req]) => (req as Request).clientIp);
    expect(ips).toEqual(['198.51.100.7', '198.51.100.8']);
  });

  it('il log dei 5xx non contiene la query string', async () => {
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    try {
      await request(server).get('/public/boom?token=segreto-query').expect(500);
      const logged = spy.mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain('/public/boom');
      expect(logged).not.toContain('segreto-query');
    } finally {
      spy.mockRestore();
    }
  });

  it('errore non espone stack', async () => {
    const r = await request(server).get('/public/boom').expect(500);
    expect(JSON.stringify(r.body)).not.toMatch(/at .*\.ts/);
    expect(JSON.stringify(r.body)).not.toContain('segreto');
    expect(r.body).toEqual({ errore: expect.any(String) });
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('HttpException con { errore } esplicito → messaggio usato', async () => {
    const r = await request(server).get('/public/custom').expect(409);
    expect(r.body).toEqual({ errore: 'messaggio esplicito' });
  });

  it('clientIp: peer fidato → primo non fidato da destra in XFF', async () => {
    const r = await request(server).get('/public/ip').set('X-Forwarded-For', '6.6.6.6, 198.51.100.7').expect(200);
    expect(r.body).toEqual({ ip: '198.51.100.7' });
  });

  it('un onReject che lancia non altera la risposta', async () => {
    onReject.mockImplementationOnce(() => {
      throw new Error('hook rotto');
    });
    await request(server).post('/public/ping').expect(405);
  });
});

describe('applyHardening (peer non fidato, senza hook)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    app = await createSurfaceApp('public+private', [PublicModule], untrustedCfg);
  });
  afterAll(async () => app?.close());

  it('XFF ignorato se il peer non e\' fidato', async () => {
    const r = await request(app.getHttpServer()).get('/public/ip').set('X-Forwarded-For', '198.51.100.7').expect(200);
    expect(r.body.ip).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
    expect(r.body.ip).not.toBe('198.51.100.7');
  });

  it('public+private: stessa restrizione dei metodi di public', async () =>
    request(app.getHttpServer()).post('/public/ping').expect(405));

  it('rifiuti senza hook funzionano', async () => {
    await request(app.getHttpServer()).get('/public//ping').expect(400);
    await request(app.getHttpServer()).get('/public/nope').expect(404);
  });
});

describe('applyHardening (listener admin)', () => {
  let app: INestApplication;
  let server: Server;
  const onReject = vi.fn<RejectHook>();

  beforeAll(async () => {
    app = await createSurfaceApp('admin', [AdminModule], cfg, onReject);
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });
  afterAll(async () => app?.close());
  beforeEach(() => onReject.mockReset());

  it('POST consentito su admin', async () =>
    request(server).post('/api/admin/echo').send({ a: 1 }).expect(201, { body: { a: 1 } }));

  it('metodo non standard (TRACE) → 405', async () => {
    const res = await rawRequest(server, '/api/admin/echo', 'TRACE');
    expect(res.status).toBe(405);
    expect(onReject).toHaveBeenCalledWith(expect.anything(), 405, 'method_not_allowed');
  });

  it('body oltre 64kb → 413 JSON', async () => {
    const big = { s: 'x'.repeat(64 * 1024 + 1) };
    const res = await request(server).post('/api/admin/echo').send(big).expect(413);
    expect(res.body).toEqual({ errore: expect.any(String) });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('body sotto 64kb accettato', async () =>
    request(server).post('/api/admin/echo').send({ s: 'x'.repeat(60 * 1024) }).expect(201));

  it('JSON malformato → 400 senza dettagli del parser', async () => {
    const res = await request(server)
      .post('/api/admin/echo')
      .set('Content-Type', 'application/json')
      .send('{"a":')
      .expect(400);
    expect(res.body).toEqual({ errore: expect.any(String) });
    expect(JSON.stringify(res.body)).not.toMatch(/JSON|position|Unexpected/i);
  });
});
