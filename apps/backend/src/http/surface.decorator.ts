import { SetMetadata } from '@nestjs/common';
import { METHOD_METADATA, MODULE_PATH, PATH_METADATA } from '@nestjs/common/constants.js';
import type { Role } from '../config/bootstrap-config.js';

/** Ruolo dell'app Nest: un listener singolo, o public e private sulla stessa porta. */
export type SurfaceAppRole = Role | 'public+private';

export const SURFACE_METADATA: unique symbol = Symbol('varcopa:surface');
export const SCOPE_METADATA: unique symbol = Symbol('varcopa:scope');
/** Metadata per le route legacy (/scuole.php): unica eccezione al prefisso public/. */
export const LEGACY_ROUTE: unique symbol = Symbol('varcopa:legacy-route');
/** Path completi (case-sensitive) ammessi per un controller @LegacyRoute() (spec §5.3). */
export const LEGACY_ROUTE_PATHS: readonly string[] = ['/scuole.php', '/api/scuole.php'];

/** Scope admin senza sessione: solo login e logout (allowlist esatta qui sotto). */
export const ADMIN_ANONYMOUS_SCOPE = 'admin:anonymous';
/** Unici handler ammessi con ADMIN_ANONYMOUS_SCOPE: controller, metodo, path completo. */
export const ADMIN_ANONYMOUS_ROUTES: readonly { controller: string; method: string; path: string }[] = [
  { controller: 'AdminAuthController', method: 'login', path: '/api/admin/auth/login' },
  { controller: 'AdminAuthController', method: 'logout', path: '/api/admin/auth/logout' },
];

const ROLES: readonly Role[] = ['public', 'private', 'admin'];

export class SurfaceDeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SurfaceDeclarationError';
  }
}

/** Dichiara il listener su cui il controller puo' essere montato. Obbligatorio. */
export function Surface(role: Role): ClassDecorator {
  if (!ROLES.includes(role)) throw new SurfaceDeclarationError(`@Surface: ruolo non valido "${String(role)}"`);
  return SetMetadata(SURFACE_METADATA, role);
}

/** Scope richiesto (sul controller o sul singolo handler). Obbligatorio per private/admin. */
export function Scope(scope: string): ClassDecorator & MethodDecorator {
  if (typeof scope !== 'string' || scope.trim() === '') throw new SurfaceDeclarationError('@Scope: scope vuoto');
  return SetMetadata(SCOPE_METADATA, scope);
}

export function LegacyRoute(): ClassDecorator {
  return SetMetadata(LEGACY_ROUTE, true);
}

function allowedSurfaces(role: SurfaceAppRole): readonly Role[] {
  return role === 'public+private' ? ['public', 'private'] : [role];
}

/** Vista minima di una classe controller (evita il tipo Function). */
type ControllerClass = { readonly name: string; readonly prototype: object };

/** Path di route (controller o handler) senza "/" iniziali e finali. */
function routePaths(target: object): string[] {
  const raw: unknown = Reflect.getMetadata(PATH_METADATA, target);
  const paths = raw === undefined ? ['/'] : Array.isArray(raw) ? raw : [raw];
  return paths.map((p) => String(p).replace(/^\/+|\/+$/g, ''));
}

function joinPath(...parts: string[]): string {
  return '/' + parts.filter((p) => p !== '').join('/');
}

/** Handler di route del controller, inclusi quelli ereditati. */
function routeHandlers(controller: ControllerClass): { name: string; fn: object }[] {
  const out: { name: string; fn: object }[] = [];
  const seen = new Set<string>();
  for (
    let proto: object | null = controller.prototype;
    proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto) as object | null
  ) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || seen.has(name)) continue;
      seen.add(name);
      const fn: unknown = Object.getOwnPropertyDescriptor(proto, name)?.value;
      if (typeof fn === 'function' && Reflect.hasMetadata(METHOD_METADATA, fn)) out.push({ name, fn });
    }
  }
  return out;
}

function hasScope(target: object, own = false): boolean {
  const s: unknown = own ? Reflect.getOwnMetadata(SCOPE_METADATA, target) : Reflect.getMetadata(SCOPE_METADATA, target);
  return typeof s === 'string' && s.trim() !== '';
}

/** Il path deve essere il segmento `prefix` o stare sotto `prefix/` (mai "publicity"). */
function underSegment(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Default deny: ogni controller montato su un listener deve dichiarare quel ruolo.
 * La classe di sicurezza viene dai metadata propri della classe (mai ereditati);
 * il controllo sul path e' solo un vincolo aggiuntivo: public sotto public/
 * (salvo @LegacyRoute(), limitato all'allowlist esatta), private sotto private/.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export function assertSurfaceDeclarations(controllers: Function[], role: SurfaceAppRole): void {
  const allowed = allowedSurfaces(role);
  for (const ctl of controllers) {
    const name = ctl.name || '<anonimo>';
    const surface: unknown = Reflect.getOwnMetadata(SURFACE_METADATA, ctl);
    if (surface === undefined) throw new SurfaceDeclarationError(`${name}: manca @Surface(...)`);
    if (!allowed.includes(surface as Role)) {
      throw new SurfaceDeclarationError(`${name}: @Surface('${String(surface)}') non ammesso sul listener ${role}`);
    }
    const legacy = Reflect.getOwnMetadata(LEGACY_ROUTE, ctl) === true;
    if (legacy && surface !== 'public') {
      throw new SurfaceDeclarationError(`${name}: @LegacyRoute() ammesso solo su @Surface('public')`);
    }

    if (legacy) {
      const handlers = routeHandlers(ctl);
      if (handlers.length === 0) throw new SurfaceDeclarationError(`${name}: @LegacyRoute() senza route`);
      for (const base of routePaths(ctl)) {
        for (const h of handlers) {
          for (const sub of routePaths(h.fn)) {
            const full = joinPath(base, sub);
            if (!LEGACY_ROUTE_PATHS.includes(full)) {
              throw new SurfaceDeclarationError(`${name}: route legacy "${full}" non ammessa (solo ${LEGACY_ROUTE_PATHS.join(', ')})`);
            }
          }
        }
      }
    } else if (surface === 'public' || surface === 'private') {
      for (const p of routePaths(ctl)) {
        if (!underSegment(p, surface)) {
          throw new SurfaceDeclarationError(`${name}: path "/${p}" fuori da /${surface}`);
        }
      }
    }

    assertAnonymousScope(ctl, String(surface));

    if (surface === 'private' || surface === 'admin') {
      if (!hasScope(ctl, true)) {
        const handlers = routeHandlers(ctl);
        const missing = handlers.filter((h) => !hasScope(h.fn)).map((h) => h.name);
        if (handlers.length === 0 || missing.length > 0) {
          const detail = missing.length > 0 ? ` (handler: ${missing.join(', ')})` : '';
          throw new SurfaceDeclarationError(`${name}: @Surface('${surface}') richiede @Scope(...)${detail}`);
        }
      }
    }
  }
}

/**
 * ADMIN_ANONYMOUS_SCOPE salta sessione e ruolo: mai a livello di classe, solo
 * sugli handler (e sui path) di ADMIN_ANONYMOUS_ROUTES, solo su @Surface('admin').
 */
function assertAnonymousScope(ctl: ControllerClass, surface: string): void {
  const name = ctl.name || '<anonimo>';
  if (Reflect.getMetadata(SCOPE_METADATA, ctl) === ADMIN_ANONYMOUS_SCOPE) {
    throw new SurfaceDeclarationError(`${name}: @Scope('${ADMIN_ANONYMOUS_SCOPE}') non ammesso sulla classe`);
  }
  for (const h of routeHandlers(ctl)) {
    if (Reflect.getMetadata(SCOPE_METADATA, h.fn) !== ADMIN_ANONYMOUS_SCOPE) continue;
    const ok =
      surface === 'admin' &&
      routePaths(ctl).every((base) =>
        routePaths(h.fn).every((sub) =>
          ADMIN_ANONYMOUS_ROUTES.some((r) => r.controller === ctl.name && r.method === h.name && r.path === joinPath(base, sub)),
        ),
      );
    if (!ok) throw new SurfaceDeclarationError(`${name}.${h.name}: @Scope('${ADMIN_ANONYMOUS_SCOPE}') ammesso solo su login e logout admin`);
  }
}

/**
 * I controlli sul path valgono solo se il path dichiarato e' quello servito:
 * un path di modulo (RouterModule) lo sposterebbe, quindi l'avvio e' rifiutato.
 * Il prefisso globale non va verificato: createSurfaceApp non lo imposta e
 * nessun altro accede all'app prima di init().
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export function assertNoModulePaths(hosts: { controller: Function; module: Function }[]): void {
  for (const { controller, module } of hosts) {
    const keys: unknown[] = Reflect.getMetadataKeys(module);
    if (keys.some((k) => typeof k === 'string' && k.startsWith(MODULE_PATH))) {
      throw new SurfaceDeclarationError(
        `${controller.name || '<anonimo>'}: il modulo ${module.name || '<anonimo>'} ha un path di RouterModule (non ammesso)`,
      );
    }
  }
}
