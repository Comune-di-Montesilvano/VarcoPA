// Vincoli del compose di produzione (docker-compose.yml, Podman rootless via
// Portainer). Gira con `node --test scripts/ci/test` (yaml in devDependencies di root).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../../../', import.meta.url));
// merge: true risolve le chiavi `<<` (ancore x-hardening, x-db-caps, ...).
const prod = parse(readFileSync(`${root}docker-compose.yml`, 'utf8'), { merge: true });
const services = Object.entries(prod.services);

const allVolumes = (c) =>
  Object.values(c.services).flatMap((s) => (s.volumes ?? []).map((v) => (typeof v === 'string' ? v : v.source ?? '')));
const allTmpfs = (c) =>
  Object.values(c.services).flatMap((s) => (s.tmpfs === undefined ? [] : [].concat(s.tmpfs)));
const allPorts = (c) => Object.values(c.services).flatMap((s) => s.ports ?? []);

const REGISTRY = 'ghcr.io/comune-di-montesilvano';

// --- Brief del task ---------------------------------------------------------

test('prod compose: nessun bind mount', () => assert.ok(allVolumes(prod).every(v => !v.startsWith('.') && !v.startsWith('/'))));
test('prod compose: postgres, redis e worker senza ports', () => ['postgres', 'redis', 'worker'].forEach(s => assert.equal(prod.services[s].ports, undefined)));
test('prod compose: backend pubblica una sola porta, legata a PUBLISH_ADDR', () => assert.deepEqual(prod.services.backend.ports, ['${PUBLISH_ADDR:-127.0.0.1}:${PUBLIC_PORT_HOST:-20001}:8080']));
test('prod compose: tmpfs senza uid=/gid=', () => assert.ok(allTmpfs(prod).every(t => !/uid=|gid=/.test(t))));
test('prod compose: no-new-privileges ovunque', () => Object.values(prod.services).forEach(s => assert.ok(s.security_opt?.includes('no-new-privileges:true'))));

// --- Vincoli aggiuntivi -----------------------------------------------------

test('prod compose: servizi attesi', () => {
  assert.deepEqual(Object.keys(prod.services).sort(), ['backend', 'frontend-admin', 'postgres', 'redis', 'worker']);
});

test('prod compose: la porta admin (8081) non e\' mai pubblicata', () => {
  for (const p of allPorts(prod)) {
    const spec = typeof p === 'string' ? p : `${p.published}:${p.target}`;
    assert.doesNotMatch(spec, /8081/, `porta pubblicata: ${spec}`);
  }
  assert.equal(prod.services.backend.environment.ADMIN_PORT, '8081');
});

test('prod compose: frontend-admin pubblica solo ADMIN_PUBLISH_ADDR:ADMIN_PORT_HOST:8080', () => {
  assert.deepEqual(prod.services['frontend-admin'].ports, ['${ADMIN_PUBLISH_ADDR:-127.0.0.1}:${ADMIN_PORT_HOST:-20002}:8080']);
  // Il nginx della console raggiunge il listener admin sulla rete interna.
  assert.equal(prod.services['frontend-admin'].environment.ADMIN_PORT, '8081');
});

test('prod compose: ogni servizio read_only, cap_drop ALL, restart unless-stopped', () => {
  for (const [name, s] of services) {
    assert.equal(s.read_only, true, `${name}: read_only`);
    assert.deepEqual(s.cap_drop, ['ALL'], `${name}: cap_drop`);
    assert.equal(s.restart, 'unless-stopped', `${name}: restart`);
  }
});

test('prod compose: tmpfs sempre con mode= (podman)', () => {
  const tmpfs = allTmpfs(prod);
  assert.ok(tmpfs.length > 0);
  for (const t of tmpfs) assert.match(t, /:(.*,)?mode=\d+/, `tmpfs senza mode=: ${t}`);
});

test('prod compose: immagini applicative da ghcr con tag da env, terze parti per digest', () => {
  const backendImage = `${REGISTRY}/varcopa-backend:\${IMAGE_TAG:-latest}`;
  assert.equal(prod.services.backend.image, backendImage);
  assert.equal(prod.services.worker.image, backendImage);
  assert.equal(prod.services['frontend-admin'].image, `${REGISTRY}/varcopa-frontend-admin:\${IMAGE_TAG:-latest}`);
  for (const s of ['postgres', 'redis']) assert.match(prod.services[s].image, /@sha256:[0-9a-f]{64}$/);
});

test('prod compose: nessun build:', () => {
  for (const [name, s] of services) assert.equal(s.build, undefined, `${name}: build`);
});

test('prod compose: worker con ROLE=worker, stop_grace_period 2m, stessa config del backend', () => {
  const { backend, worker } = prod.services;
  assert.equal(worker.environment.ROLE, 'worker');
  assert.equal(worker.stop_grace_period, '2m');
  const { ROLE: _role, ...workerEnv } = worker.environment;
  assert.deepEqual(workerEnv, backend.environment);
});

test('prod compose: NODE_ENV production, porte interne fisse', () => {
  for (const s of ['backend', 'worker']) {
    const env = prod.services[s].environment;
    assert.equal(env.NODE_ENV, 'production');
    assert.equal(env.PUBLIC_PORT, '8080');
    assert.equal(env.PRIVATE_PORT, '');
  }
});

test('prod compose: segreti solo da .env, mai con un default', () => {
  const env = prod.services.backend.environment;
  for (const name of ['APP_ENCRYPTION_KEYS', 'ADMIN_SESSION_KEY', 'LDAP_BIND_PASSWORD']) {
    assert.match(env[name], new RegExp(`^\\$\\{${name}(:-)?\\}$`), `${name}: ${env[name]}`);
  }
  assert.match(prod.services.postgres.environment.POSTGRES_PASSWORD, /^\$\{POSTGRES_PASSWORD\}$/);
  assert.match(env.DATABASE_URL, /\$\{POSTGRES_PASSWORD\}@/);
  // Nessun proxy fidato di default (XFF ignorato finche' non configurato).
  assert.match(env.TRUSTED_PROXY_CIDRS, /^\$\{TRUSTED_PROXY_CIDRS(:-)?\}$/);
});

test('prod compose: LDAP_CA_FILE punta al volume ldap_ca, vuota solo se esplicitamente impostata', () => {
  const env = prod.services.backend.environment;
  assert.equal(env.LDAP_CA_FILE, '${LDAP_CA_FILE-/run/varcopa/ldap-ca/ca.pem}');
  assert.ok(prod.services.backend.volumes.some((v) => String(v.source ?? v).startsWith('ldap_ca') || v.target === '/run/varcopa/ldap-ca'));
  for (const name of ['LDAP_ADMIN_GROUP', 'LDAP_VIEWER_GROUP', 'LDAP_USER_DOMAIN']) {
    assert.equal(env[name], `\${${name}:-}`, name);
  }
});

test('prod compose: healthcheck del backend su GET /public/healthz interno', () => {
  const hc = prod.services.backend.healthcheck;
  assert.ok(hc, 'healthcheck mancante');
  assert.match(hc.test.join(' '), /http:\/\/127\.0\.0\.1:8080\/public\/healthz/);
  for (const s of ['postgres', 'redis', 'frontend-admin']) assert.ok(prod.services[s].healthcheck, `${s}: healthcheck`);
});

test('prod compose: rete dati internal, postgres e redis solo li\'', () => {
  assert.equal(prod.networks['varcopa-data']?.internal, true);
  for (const s of ['postgres', 'redis']) assert.deepEqual(prod.services[s].networks, ['varcopa-data'], s);
  const onData = services.filter(([, s]) => (s.networks ?? []).includes('varcopa-data')).map(([n]) => n).sort();
  assert.deepEqual(onData, ['backend', 'postgres', 'redis', 'worker']);
});

test('prod compose: TLS autofirmato della console facoltativo, certificato persistente, healthcheck interno', () => {
  const fa = prod.services['frontend-admin'];
  assert.equal(fa.environment.ADMIN_TLS_SELF_SIGNED_HOSTS, '${ADMIN_TLS_SELF_SIGNED_HOSTS:-}');
  assert.deepEqual(fa.volumes, ['admin_tls:/var/lib/varcopa-admin-tls']);
  assert.equal(prod.volumes.admin_tls.name, 'varcopa-admin-tls');
  // Healthcheck su un listener solo interno in http: vale anche con la porta 8080 in TLS.
  assert.deepEqual(fa.healthcheck.test, ['CMD', 'wget', '-q', '--spider', 'http://127.0.0.1:8079/healthz']);
});

test('prod compose: frontend-admin solo sulla rete app condivisa con il backend', () => {
  assert.deepEqual(prod.services['frontend-admin'].networks, ['varcopa-net']);
  assert.ok(prod.services.backend.networks.includes('varcopa-net'));
  assert.notEqual(prod.networks['varcopa-net']?.internal, true);
  const onApp = services.filter(([, s]) => (s.networks ?? []).includes('varcopa-net')).map(([n]) => n).sort();
  assert.deepEqual(onApp, ['backend', 'frontend-admin']);
});

test('prod compose: frontend-admin parte dopo il backend healthy', () => {
  assert.deepEqual(prod.services['frontend-admin'].depends_on, { backend: { condition: 'service_healthy' } });
});
