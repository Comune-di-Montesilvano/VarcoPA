import { ConflictException, HttpException, NotFoundException } from '@nestjs/common';
import type { Request } from 'express';
import { PublicKeyInputError, PublicKeyNotFoundError, PublicKeyRevokedError } from '../access/public-keys.service.js';
import { DatasetVersionError } from '../datasets/dataset-versions.service.js';
import { AdminInputError, badRequest } from './admin-validation.js';

/** Dataset gestiti dalle API admin (fase 1: solo scuole); gli altri → 404. */
export const ADMIN_DATASETS: readonly string[] = ['scuole'];

export function assertDataset(dataset: string): string {
  if (!ADMIN_DATASETS.includes(dataset)) throw new NotFoundException();
  return dataset;
}

/** Utente della sessione (impostato da AdminAuthGuard), autore di audit e modifiche. */
export function actorOf(req: Request): string {
  const p = req.adminPrincipal;
  if (!p) throw new Error('adminPrincipal assente: route admin senza AdminAuthGuard');
  return p.username;
}

/** Errori di dominio noti → 400/404/409 con messaggio; il resto passa (500 generico). */
export function toHttpError(err: unknown): unknown {
  if (err instanceof HttpException) return err;
  if (err instanceof AdminInputError || err instanceof PublicKeyInputError) return badRequest(err.message);
  if (err instanceof PublicKeyNotFoundError) return new NotFoundException({ errore: err.message });
  if (err instanceof PublicKeyRevokedError) return new ConflictException({ errore: err.message });
  if (err instanceof DatasetVersionError) {
    return err.kind === 'not_found' ? new NotFoundException({ errore: err.message }) : new ConflictException({ errore: err.message });
  }
  return err;
}

/** Esegue `fn` traducendo gli errori di dominio in errori HTTP. */
export async function mapErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toHttpError(err);
  }
}
