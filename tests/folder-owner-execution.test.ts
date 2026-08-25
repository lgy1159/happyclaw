import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-owner-'));
vi.mock('../src/config.js', async () => ({
  STORE_DIR: path.join(tmp, 'db'),
  GROUPS_DIR: path.join(tmp, 'groups'),
  DATA_DIR: tmp,
}));

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const HOME_CWD = path.join(tmp, 'home-project');
const BOUND_CWD = path.join(tmp, 'bound-project');

let db: typeof import('../src/db.js');

beforeAll(async () => {
  fs.mkdirSync(path.join(tmp, 'db'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'groups'), { recursive: true });
  fs.mkdirSync(HOME_CWD, { recursive: true });
  fs.mkdirSync(BOUND_CWD, { recursive: true });
  db = await import('../src/db.js');
  db.initDatabase();

  // The shape this deployment actually has: a Home workspace, a second
  // workspace with its own folder, and channel bindings that were created
  // under Home's folder while routing elsewhere.
  db.setRegisteredGroup('web:home', {
    name: 'Home',
    folder: 'main',
    added_at: '2026-08-01T00:00:00.000Z',
    created_by: 'owner',
    is_home: true,
    executionMode: 'host',
    customCwd: HOME_CWD,
  });
  db.setRegisteredGroup('web:bound-workspace', {
    name: 'Bound workspace',
    folder: 'bound',
    added_at: '2026-08-02T00:00:00.000Z',
    created_by: 'owner',
    executionMode: 'host',
    customCwd: BOUND_CWD,
  });
  db.setRegisteredGroup('feishu:bound-chat', {
    name: 'Bound chat',
    folder: 'main', // created under Home's folder ...
    added_at: '2026-08-03T00:00:00.000Z',
    created_by: 'owner',
    target_main_jid: 'web:bound-workspace', // ... but routes elsewhere
  });
  db.setRegisteredGroup('feishu:home-chat', {
    name: 'Home chat',
    folder: 'main',
    added_at: '2026-08-04T00:00:00.000Z',
    created_by: 'owner',
    target_main_jid: 'web:home',
  });
});

describe('folder ownership', () => {
  test('a folder resolves to the workspace that owns it, not a binding', () => {
    expect(db.getFolderOwnerGroup('main')?.jid).toBe('web:home');
    expect(db.getFolderOwnerGroup('bound')?.jid).toBe('web:bound-workspace');
  });

  test('bindings sharing the folder do not become its owner', () => {
    // Four rows carry folder 'main'; only one of them runs an agent there.
    expect(db.getJidsByFolder('main')).toHaveLength(3);
    expect(db.getFolderOwnerGroup('main')?.customCwd).toBe(HOME_CWD);
  });

  test('a folder with no owning workspace resolves to nothing', () => {
    expect(db.getFolderOwnerGroup('no-such-folder')).toBeUndefined();
  });
});

describe('custom_cwd guard rail', () => {
  test('refuses to store a working directory on a channel binding', () => {
    // The field describes nothing where it sits, and any resolver that scans
    // rows by folder would hand it out as a root belonging to no agent.
    expect(() =>
      db.setRegisteredGroup('feishu:bound-chat', {
        name: 'Bound chat',
        folder: 'main',
        added_at: '2026-08-03T00:00:00.000Z',
        created_by: 'owner',
        target_main_jid: 'web:bound-workspace',
        executionMode: 'host',
        customCwd: BOUND_CWD,
      }),
    ).toThrowError(/Refusing to set custom_cwd on channel binding/);
  });

  test('the workspace that owns the folder may still set one', () => {
    expect(() =>
      db.setRegisteredGroup('web:bound-workspace', {
        name: 'Bound workspace',
        folder: 'bound',
        added_at: '2026-08-02T00:00:00.000Z',
        created_by: 'owner',
        executionMode: 'host',
        customCwd: BOUND_CWD,
      }),
    ).not.toThrow();
  });

  test('a binding may still be stored without a working directory', () => {
    expect(() =>
      db.setRegisteredGroup('feishu:bound-chat', {
        name: 'Bound chat renamed',
        folder: 'main',
        added_at: '2026-08-03T00:00:00.000Z',
        created_by: 'owner',
        target_main_jid: 'web:bound-workspace',
      }),
    ).not.toThrow();
  });
});
