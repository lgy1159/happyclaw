import fs from 'fs';
import path from 'path';
import type { WorkspaceRootKind } from './db.js';

/**
 * The directory an agent for this group actually works out of.
 *
 * Must mirror how container-runner derives the runner cwd: a host-mode agent
 * works out of its custom_cwd, everything else out of the state root. Keeping
 * one implementation matters more than it looks — the roots being decided
 * independently in each module is how paths ended up anchored to the wrong
 * one in the first place.
 */
export function resolveExecutionRoot(
  stateRoot: string,
  group: { executionMode?: string | null; customCwd?: string | null } | undefined,
): string {
  const customCwd = group?.customCwd?.trim();
  if (
    group?.executionMode !== 'host' ||
    !customCwd ||
    !path.isAbsolute(customCwd)
  ) {
    return stateRoot;
  }
  try {
    // container-runner realpaths the cwd before handing it to the runner, so
    // a symlinked project dir must resolve identically on both sides.
    return fs.realpathSync(customCwd);
  } catch {
    return stateRoot;
  }
}

/**
 * How an inbound attachment should be named so the agent can open it.
 *
 * Downloads always land under the state root, whatever the execution mode.
 * That is deliberate — inbound files are workspace state, not project content,
 * and writing them into a user's project directory is not acceptable. But a
 * host-mode agent's cwd is its custom_cwd, so the state-relative path that
 * goes into the message text (`[文件: downloads/...]`) resolves to nothing
 * there: the file exists and the agent cannot reach it.
 *
 * When the two roots coincide (container and default host workspaces) the
 * relative form is already openable and stays, so nothing about those
 * messages changes.
 */
export function agentVisibleAttachmentPath(
  stateRoot: string,
  executionRoot: string,
  absPath: string,
): string {
  if (path.resolve(executionRoot) === path.resolve(stateRoot)) {
    return path.relative(stateRoot, absPath).replace(/\\/g, '/');
  }
  return absPath;
}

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

export type PersistedPathFailure =
  | 'root_not_configured'
  | 'left_workspace'
  | 'unavailable'
  | 'unrooted';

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
 * Express an absolute path relative to whichever root contains it, and report
 * that root. Falls back to the first root so a caller always gets a usable
 * pair; the fallback keeps the historical behaviour for paths that belong to
 * neither root, which containment checks reject later anyway.
 */
export function relativeToWorkspaceRoot(
  roots: readonly WorkspaceRoot[],
  absPath: string,
): { filePath: string; workspaceRootKind: WorkspaceRootKind } {
  for (const root of roots) {
    if (isLexicallyInside(absPath, root.path)) {
      return {
        filePath: path.relative(root.path, absPath),
        workspaceRootKind: root.kind,
      };
    }
  }
  // No fallback root. Relativising against roots[0] regardless produced a
  // `../../..` escape string carrying a root label that was known to be wrong
  // at the moment it was written, which replay then rejected as leaving the
  // workspace -- turning a producer-side bug into a permanent delivery failure
  // with a misleading cause. Refuse to mint an identity we cannot vouch for.
  throw new PersistedWorkspacePathError(
    'unrooted',
    `Path is not inside any root of this workspace: ${absPath}`,
  );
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
