import { describe, expect, test } from 'vitest';
import path from 'path';
import {
  PersistedWorkspacePathError,
  relativeToWorkspaceRoot,
  resolvePersistedWorkspacePath,
  type WorkspaceRoot,
} from '../src/workspace-roots.js';

const STATE = '/data/groups/fleetdeck';
const EXEC = '/home/fddeploy/fleetdeck';

// Order matters: the state root is listed first, which is exactly what made
// the old "try each root, keep whichever has the file" resolution pick the
// wrong one.
const ROOTS: WorkspaceRoot[] = [
  { kind: 'state', path: STATE },
  { kind: 'execution', path: EXEC },
];

/** Stands in for the real realpath containment check. */
const existsUnder =
  (...present: string[]) =>
  (target: string, root: string) =>
    present.includes(target) &&
    (target === root || target.startsWith(root + path.sep));

describe('workspace root identity', () => {
  test('records the execution root for a file the agent produced', () => {
    expect(relativeToWorkspaceRoot(ROOTS, `${EXEC}/report.pdf`)).toEqual({
      filePath: 'report.pdf',
      rootKind: 'execution',
    });
  });

  test('records the state root for an inbound download', () => {
    expect(
      relativeToWorkspaceRoot(ROOTS, `${STATE}/downloads/feishu/a.jpg`),
    ).toEqual({
      filePath: path.join('downloads', 'feishu', 'a.jpg'),
      rootKind: 'state',
    });
  });

  test('a same-named file under both roots still replays from its own root', () => {
    // The regression this exists for: report.pdf exists under both roots with
    // different contents. The first delivery sent the execution copy; replay
    // used to try the state root first, find a file by that name, and send it
    // instead -- every containment check green, different file delivered.
    const persisted = relativeToWorkspaceRoot(ROOTS, `${EXEC}/report.pdf`);
    const resolved = resolvePersistedWorkspacePath(
      ROOTS,
      persisted.rootKind,
      persisted.filePath,
      existsUnder(`${STATE}/report.pdf`, `${EXEC}/report.pdf`),
    );
    expect(resolved).toBe(`${EXEC}/report.pdf`);
  });

  test('does not fall back to the other root when its own copy is gone', () => {
    // Deliberate: a missing file must fail, not silently resend a same-named
    // file from the root this payload never referred to.
    expect(() =>
      resolvePersistedWorkspacePath(
        ROOTS,
        'execution',
        'report.pdf',
        existsUnder(`${STATE}/report.pdf`),
      ),
    ).toThrowError(/file is unavailable/);
  });

  test('payloads without a recorded root resolve against the state root', () => {
    const resolved = resolvePersistedWorkspacePath(
      ROOTS,
      undefined,
      'report.pdf',
      existsUnder(`${STATE}/report.pdf`, `${EXEC}/report.pdf`),
    );
    expect(resolved).toBe(`${STATE}/report.pdf`);
  });

  test('fails loudly when the recorded root is no longer configured', () => {
    // Host mode switched off, or custom_cwd removed.
    let caught: unknown;
    try {
      resolvePersistedWorkspacePath(
        [{ kind: 'state', path: STATE }],
        'execution',
        'report.pdf',
        existsUnder(`${STATE}/report.pdf`),
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PersistedWorkspacePathError);
    expect((caught as PersistedWorkspacePathError).failure).toBe(
      'root_not_configured',
    );
  });

  test('rejects a path escaping the root it was recorded under', () => {
    expect(() =>
      resolvePersistedWorkspacePath(
        ROOTS,
        'execution',
        '../../etc/passwd',
        () => true,
      ),
    ).toThrowError(/left its workspace/);
  });
});
