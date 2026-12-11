import { SetMetadata } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import type { Role } from '../config/bootstrap-config.js';

/** Ruolo dell'app Nest: un listener singolo, o public e private sulla stessa porta. */
export type SurfaceAppRole = Role | 'public+private';

export const SURFACE_METADATA: unique symbol = Symbol('varcopa:surface');
export const SCOPE_METADATA: unique symbol = Symbol('varcopa:scope');
/** Metadata per le route legacy (/scuole.php): unica eccezione al prefisso public/. */
export const LEGACY_ROUTE: unique symbol = Symbol('varcopa:legacy-route');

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

function controllerPaths(controller: ControllerClass): string[] {
  const raw: unknown = Reflect.getMetadata(PATH_METADATA, controller);
  const paths = raw === undefined ? ['/'] : Array.isArray(raw) ? raw : [raw];
  return paths.map((p) => String(p).replace(/^\/+|\/+$/g, ''));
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

function hasScope(target: object): boolean {
  const s: unknown = Reflect.getMetadata(SCOPE_METADATA, target);
  return typeof s === 'string' && s.trim() !== '';
}

/**
 * Default deny: ogni controller montato su un listener deve dichiarare quel ruolo.
 * La classe di sicurezza viene dai metadata; il controllo sul path e' solo un
 * vincolo aggiuntivo per public (prefisso public/ salvo @LegacyRoute()).
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export function assertSurfaceDeclarations(controllers: Function[], role: SurfaceAppRole): void {
  const allowed = allowedSurfaces(role);
  for (const ctl of controllers) {
    const name = ctl.name || '<anonimo>';
    const surface: unknown = Reflect.getMetadata(SURFACE_METADATA, ctl);
    if (surface === undefined) throw new SurfaceDeclarationError(`${name}: manca @Surface(...)`);
    if (!allowed.includes(surface as Role)) {
      throw new SurfaceDeclarationError(`${name}: @Surface('${String(surface)}') non ammesso sul listener ${role}`);
    }
    const legacy = Reflect.getMetadata(LEGACY_ROUTE, ctl) === true;
    if (legacy && surface !== 'public') {
      throw new SurfaceDeclarationError(`${name}: @LegacyRoute() ammesso solo su @Surface('public')`);
    }

    if (surface === 'public' && !legacy) {
      for (const p of controllerPaths(ctl)) {
        if (p !== 'public' && !p.startsWith('public/')) {
          throw new SurfaceDeclarationError(`${name}: path "/${p}" fuori da /public senza @LegacyRoute()`);
        }
      }
    }

    if (surface === 'private' || surface === 'admin') {
      if (!hasScope(ctl)) {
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
