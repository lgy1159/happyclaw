import path from 'path';
import type { WorkspaceRootKind } from './db.js';

/**
 * A workspace has two roots and they are not interchangeable.
 *
 * `state` is `GROUPS_DIR/<folder>`: downloads, IPC, logs, session state — and
 * the entire workspace for a non-host group. `execution` is a host group's
 * `custom_cwd`, the directory the agent actually works in.
 *
 * A relative path on its own does not say which root it came from. Persisting
 * it without that identity let a delivery retry resolve it under the other
 * root and send a same-named but different file, with every containment check
 * passing — "succeeded, wrong subject". These helpers keep the root identity
 * attached from the moment a path is recorded to the moment it is replayed.
 */
export interface WorkspaceRoot {
  kind: WorkspaceRootKind;
  path: string;
}

/** True when `absPath` is `root` itself or sits underneath it, lexically. */
export function isLexicallyInside(absPath: string, root: string): boolean {
  return absPath === root || absPath.startsWith(root + path.sep);
}

/**
 * Express an absolute path relative to whichever root contains it, and report
 * that root. Falls back to the first root so a caller always gets a usable
 * pair; the fallback keeps the historical behaviour for paths that belong to
 * neither root, which containment checks reject later anyway.
 */
export function relativeToWorkspaceRoot(
  roots: readonly WorkspaceRoot[],
  absPath: string,
): { filePath: string; rootKind: WorkspaceRootKind } {
  for (const root of roots) {
    if (isLexicallyInside(absPath, root.path)) {
      return {
        filePath: path.relative(root.path, absPath),
        rootKind: root.kind,
      };
    }
  }
  const fallback = roots[0];
  if (!fallback) {
    throw new Error('Workspace has no roots');
  }
  return {
    filePath: path.relative(fallback.path, absPath),
    rootKind: fallback.kind,
  };
}

export type PersistedPathFailure =
  | 'root_not_configured'
  | 'left_workspace'
  | 'unavailable';

export class PersistedWorkspacePathError extends Error {
  constructor(
    readonly failure: PersistedPathFailure,
    message: string,
  ) {
    super(message);
    this.name = 'PersistedWorkspacePathError';
  }
}

/**
 * Resolve a persisted relative path against the root it was recorded under.
 *
 * Deliberately single-root: there is no fallback to the other root. A payload
 * whose root is gone fails loudly rather than resending from a directory it
 * never referred to.
 *
 * `rootKind` is undefined for payloads written before the root was recorded;
 * those resolve against the state root, which is what replay used before host
 * mode existed.
 */
export function resolvePersistedWorkspacePath(
  roots: readonly WorkspaceRoot[],
  rootKind: WorkspaceRootKind | undefined,
  filePath: string,
  isRealpathInside: (target: string, root: string) => boolean,
): string {
  const kind = rootKind ?? 'state';
  const root = roots.find((candidate) => candidate.kind === kind);
  if (!root) {
    throw new PersistedWorkspacePathError(
      'root_not_configured',
      `Persisted notification ${kind} root is no longer configured`,
    );
  }
  const resolved = path.resolve(root.path, filePath);
  if (!isLexicallyInside(resolved, root.path)) {
    throw new PersistedWorkspacePathError(
      'left_workspace',
      'Persisted notification path left its workspace',
    );
  }
  if (!isRealpathInside(resolved, root.path)) {
    throw new PersistedWorkspacePathError(
      'unavailable',
      'Persisted notification file is unavailable',
    );
  }
  return resolved;
}
