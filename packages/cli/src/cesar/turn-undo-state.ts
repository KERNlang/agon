import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

export type PreState =
  | { kind: 'absent' }
  | { kind: 'file'; hash: string; mode: number; uid: number; gid: number; pendingBytes?: Buffer }
  | { kind: 'unavailable'; reason: string; signature: string };

export type DiskState = { kind: 'absent' } | { kind: 'file'; hash: string; size: number; mode: number; uid: number; gid: number } | { kind: 'other' };

export const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export function readDiskState(realPath: string, expectedSize?: number): DiskState {
  try {
    const stat = lstatSync(realPath);
    if (!stat.isFile()) return { kind: 'other' };
    const hash = expectedSize !== undefined && expectedSize !== stat.size ? '' : sha256(readFileSync(realPath));
    return { kind: 'file', hash, size: stat.size, mode: stat.mode & 0o7777, uid: stat.uid, gid: stat.gid };
  } catch (error: any) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? { kind: 'absent' } : { kind: 'other' };
  }
}

export function matchesPre(pre: PreState, state: DiskState): boolean {
  if (pre.kind === 'absent') return state.kind === 'absent';
  return pre.kind === 'file' && state.kind === 'file' && state.hash === pre.hash && state.mode === pre.mode && state.uid === pre.uid && state.gid === pre.gid;
}

export function driftSince(post: DiskState, current: DiskState): string | null {
  if (current.kind === 'absent') return post.kind === 'absent' ? null : 'deleted since the turn';
  if (post.kind !== 'file' || current.kind !== 'file' || post.size !== current.size || post.hash !== current.hash) return 'changed since the turn';
  return post.mode === current.mode && post.uid === current.uid && post.gid === current.gid ? null : 'permissions or owner changed since the turn';
}
