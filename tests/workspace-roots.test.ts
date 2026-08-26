import { describe, expect, test } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  PersistedWorkspacePathError,
  agentVisibleAttachmentPath,
  relativeToWorkspaceRoot,
  resolveExecutionRoot,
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
      workspaceRootKind: 'execution',
    });
  });

  test('records the state root for an inbound download', () => {
    expect(
      relativeToWorkspaceRoot(ROOTS, `${STATE}/downloads/feishu/a.jpg`),
    ).toEqual({
      filePath: path.join('downloads', 'feishu', 'a.jpg'),
      workspaceRootKind: 'state',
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
      persisted.workspaceRootKind,
      persisted.filePath,
      existsUnder(`${STATE}/report.pdf`, `${EXEC}/report.pdf`),
    );
    expect(resolved).toBe(`${EXEC}/report.pdf`);
  });

  test('refuses to label a path that belongs to no root', () => {
    // Relativising against roots[0] regardless used to mint a `../../..`
    // escape string tagged 'state' -- an identity known to be false when it
    // was written, which replay then rejected with a misleading cause.
    let caught: unknown;
    try {
      relativeToWorkspaceRoot(ROOTS, '/somewhere/else/report.pdf');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PersistedWorkspacePathError);
    expect((caught as PersistedWorkspacePathError).failure).toBe('unrooted');
  });

  test('the persisted key survives JSON round-trip into replay', () => {
    // The regression this exists for: the producer spread `{filePath, rootKind}`
    // into a payload whose schema calls the field `workspaceRootKind`. Spread
    // does not trigger excess-property checks and the field is optional, so it
    // typechecked, serialised under the wrong key, and replay silently fell
    // back to the state root -- the exact behaviour the fix was meant to end.
    // A pure-function test cannot see this; only crossing the serialisation
    // boundary can.
    const payload = {
      kind: 'im_file' as const,
      targetJid: 'feishu:chat',
      workspaceFolder: 'fleetdeck',
      fileName: 'report.pdf',
      ...relativeToWorkspaceRoot(ROOTS, `${EXEC}/report.pdf`),
    };
    const revived = JSON.parse(JSON.stringify(payload)) as typeof payload;

    expect(Object.keys(revived)).toContain('workspaceRootKind');
    expect(revived.workspaceRootKind).toBe('execution');

    const resolved = resolvePersistedWorkspacePath(
      ROOTS,
      revived.workspaceRootKind,
      revived.filePath,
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

describe('execution root', () => {
  test('a non-host group works out of the state root', () => {
    expect(
      resolveExecutionRoot(STATE, { executionMode: 'container', customCwd: EXEC }),
    ).toBe(STATE);
  });

  test('a host group with no custom_cwd works out of the state root', () => {
    expect(resolveExecutionRoot(STATE, { executionMode: 'host' })).toBe(STATE);
  });

  test('a relative custom_cwd is refused rather than resolved', () => {
    expect(
      resolveExecutionRoot(STATE, { executionMode: 'host', customCwd: 'project' }),
    ).toBe(STATE);
  });

  test('an unreadable custom_cwd falls back to the state root', () => {
    expect(
      resolveExecutionRoot(STATE, {
        executionMode: 'host',
        customCwd: '/nonexistent-custom-cwd-for-test',
      }),
    ).toBe(STATE);
  });

  test('a host custom_cwd is resolved through symlinks', () => {
    // container-runner realpaths the cwd, so both sides must agree on the
    // target of a symlinked project directory.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hcw-roots-'));
    const real = path.join(base, 'real-project');
    const link = path.join(base, 'linked-project');
    fs.mkdirSync(real);
    fs.symlinkSync(real, link);
    try {
      expect(
        resolveExecutionRoot(STATE, { executionMode: 'host', customCwd: link }),
      ).toBe(fs.realpathSync(real));
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('inbound attachment path', () => {
  const download = `${STATE}/downloads/feishu/2026-08-25/report.pdf`;

  test('stays relative when the agent already works out of the state root', () => {
    expect(agentVisibleAttachmentPath(STATE, STATE, download)).toBe(
      'downloads/feishu/2026-08-25/report.pdf',
    );
  });

  test('becomes absolute when the agent works elsewhere', () => {
    // The regression: downloads land under the state root whatever the
    // execution mode, so a host agent whose cwd is custom_cwd cannot open the
    // state-relative form -- the file exists and is unreachable.
    expect(agentVisibleAttachmentPath(STATE, EXEC, download)).toBe(download);
  });
});
