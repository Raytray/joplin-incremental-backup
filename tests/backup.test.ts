import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastType } from '../api/types';

vi.mock('fs/promises', async () => {
  const memfs = await import('memfs');
  return { default: memfs.fs.promises, ...memfs.fs.promises };
});

import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import { vol } from 'memfs';
import joplin from '../src/__mocks__/joplin';
import {
  extractExportWarnings,
  isTransientExportError,
  LOCAL_STAGING_DIR_NAME,
  prepareBackupRoot,
  recoverBackupDirs,
  retryTransient,
  ROOT_MARKER_FILENAME,
  runBackup,
} from '../src/backup';
import {
  collectVaultInventory,
  digestPairs,
  fingerprintsEqual,
  getAllFolderIds,
  resolveExcludedFolderIds,
} from '../src/inventory';
import { describeWarnings, formatSeconds } from '../src/result';
import {
  ACTIVE_DIR_PREFIX,
  createStagingDirName,
  generateSnapshotName,
  LATEST_FILENAME,
  listStagingDirs,
  LOCK_FILENAME,
  resolveBackupRoot,
  resolveLastSnapshot,
  resolveUniqueSnapshotName,
  snapshotDirPath,
} from '../src/snapshots';
import { verifyBackup } from '../src/verify';
import { readManifest, MANIFEST_FILENAME } from '../src/manifest';
import { pruneSnapshots, VERIFY_LEASE_PREFIX } from '../src/retention';
import { logger } from '../src/logger';
import { mockState, resetMockJoplin } from '../src/__mocks__/joplin';

/** The fingerprint part of the inventory. */
const getChangeFingerprint = async (options?: Parameters<typeof collectVaultInventory>[0]) =>
  (await collectVaultInventory(options)).fingerprint;
import {
  buildSettings,
  MISSING_BACKUP_PATH_MESSAGE,
  SETTING_KEYS,
  SETTING_SECTION_NAME,
} from '../src/settings';

const BACKUP_ROOT = '/backups';
const PROFILE = 'default';

function sha256(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function setSettings(overrides: Record<string, unknown> = {}): void {
  mockState.values = {
    [SETTING_KEYS.backupPath]: BACKUP_ROOT,
    [SETTING_KEYS.backupRetention]: 5,
    [SETTING_KEYS.backupInterval]: 0,
    [SETTING_KEYS.onlyOnChange]: true,
    [SETTING_KEYS.lastBackup]: '',
    [SETTING_KEYS.lastSnapshot]: '',
    ...overrides,
  };
}

/** Simulate `exportFolders` by writing a fixed set of files into the target dir. */
function stubExport(files: Array<{ path: string; content: string }>): void {
  mockState.commandHandlers.exportFolders = async (
    _ids: unknown,
    _format: unknown,
    target: unknown,
  ) => {
    if (Array.isArray(target)) return;
    const dir = String(target);
    for (const file of files) {
      const destination = path.join(dir, file.path);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, file.content);
    }
  };
}

function setData(options: {
  notes?: Array<{ id: string; updated_time: number; parent_id?: string }>;
  folders?: Array<{ id: string; updated_time?: number; parent_id?: string; title?: string }>;
  resources?: Array<{ id: string; updated_time: number }>;
  tags?: Array<{ id: string; updated_time?: number }>;
  /** Tag id → ids of the notes carrying that tag. */
  noteTags?: Record<string, string[]>;
}): void {
  mockState.dataItems = {
    notes: options.notes ?? [],
    folders: options.folders ?? [{ id: 'folder-1' }],
    resources: options.resources ?? [],
    tags: options.tags ?? [],
  };
  for (const [tagId, noteIds] of Object.entries(options.noteTags ?? {})) {
    mockState.dataItems[`tags/${tagId}/notes`] = noteIds.map((id) => ({ id }));
  }
}

const FIXED_DATE = new Date('2026-01-02T03:04:05.000Z');

beforeEach(async () => {
  vol.reset();
  resetMockJoplin();
  await fs.mkdir(path.join(BACKUP_ROOT, PROFILE), { recursive: true });
  setSettings();
  setData({ notes: [{ id: 'n1', updated_time: 1000 }], folders: [] });
  stubExport([{ path: 'n1.md', content: 'hello' }]);
});

async function run(overrides: Record<string, unknown> = {}) {
  return runBackup({
    backupRoot: path.join(BACKUP_ROOT, PROFILE),
    now: FIXED_DATE,
    ...overrides,
  });
}

describe('pure helpers', () => {
  it('formats snapshot names in UTC', () => {
    expect(generateSnapshotName(new Date('2026-01-02T03:04:05.000Z'))).toBe('20260102T030405');
  });

  it('resolves the backup root with and without a profile', () => {
    expect(resolveBackupRoot('/tmp/backups/')).toBe('/tmp/backups');
    expect(resolveBackupRoot('/tmp/backups', 'work')).toBe('/tmp/backups/work');
    expect(resolveBackupRoot('/tmp/backups', '  ')).toBe('/tmp/backups');
  });

  it('compares fingerprints strictly, rejecting missing ones', () => {
    const a = {
      maxNoteUpdatedTime: 1,
      noteCount: 2,
      maxResourceUpdatedTime: 3,
      noteDigest: 'n',
      resourceDigest: 'r',
      folderDigest: 'f',
      tagDigest: 't',
      noteTagDigest: 'nt',
    };
    expect(fingerprintsEqual(a, { ...a })).toBe(true);
    expect(fingerprintsEqual(a, { ...a, noteCount: 3 })).toBe(false);
    expect(fingerprintsEqual(a, { ...a, folderDigest: 'f2' })).toBe(false);
    expect(fingerprintsEqual(a, { ...a, noteTagDigest: undefined })).toBe(false);
    expect(fingerprintsEqual(a, undefined)).toBe(false);
    expect(fingerprintsEqual(undefined, a)).toBe(false);
  });

  it('treats a legacy fingerprint (missing digests) as different', () => {
    const legacy = { maxNoteUpdatedTime: 1, noteCount: 2, maxResourceUpdatedTime: 3 };
    expect(fingerprintsEqual(legacy, { ...legacy })).toBe(false);
  });

  it('digestPairs is order-independent and sensitive to every pair', () => {
    const base = digestPairs([
      ['a', '1'],
      ['b', '2'],
    ]);
    expect(
      digestPairs([
        ['b', '2'],
        ['a', '1'],
      ]),
    ).toBe(base);
    expect(
      digestPairs([
        ['a', '1'],
        ['b', '3'],
      ]),
    ).not.toBe(base);
    expect(digestPairs([['a', '1']])).not.toBe(base);
  });

  it('detects transient export errors', () => {
    expect(isTransientExportError(new Error('database is locked'))).toBe(true);
    expect(isTransientExportError(Object.assign(new Error('x'), { code: 'EBUSY' }))).toBe(true);
    expect(isTransientExportError(new Error('permission denied'))).toBe(false);
  });
});

describe('staging directories', () => {
  it('creates a unique directory name per run', () => {
    const first = createStagingDirName(FIXED_DATE);
    const second = createStagingDirName(FIXED_DATE);

    expect(first).not.toBe(second);
    expect(first.startsWith(ACTIVE_DIR_PREFIX)).toBe(true);
    expect(first).toMatch(/^_joplin_active_\d{8}T\d{6}_\d+_[a-z0-9]+$/);
  });

  it('lists only staging directories', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.mkdir(path.join(root, createStagingDirName()), { recursive: true });
    await fs.mkdir(path.join(root, '20260102T030405'), { recursive: true });
    await fs.writeFile(path.join(root, 'latest.txt'), 'x');

    const staging = await listStagingDirs(root);

    expect(staging).toHaveLength(1);
    expect(staging[0].startsWith(ACTIVE_DIR_PREFIX)).toBe(true);
  });

  it('leaves no staging directory behind after a run', async () => {
    await run();

    expect(await listStagingDirs(path.join(BACKUP_ROOT, PROFILE))).toEqual([]);
  });
});

describe('recoverBackupDirs', () => {
  it('removes stale staging directories', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const stale = path.join(root, createStagingDirName());
    await fs.mkdir(stale, { recursive: true });
    await fs.writeFile(path.join(stale, 'leftover.md'), 'stale');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(stale, old, old);

    await recoverBackupDirs({ backupRoot: root });

    await expect(fs.stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps a staging directory that was touched recently', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const fresh = path.join(root, createStagingDirName());
    await fs.mkdir(fresh, { recursive: true });

    await recoverBackupDirs({ backupRoot: root });

    await expect(fs.stat(fresh)).resolves.toBeDefined();
  });

  it('keeps everything when another backup holds a fresh lock', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const staging = path.join(root, createStagingDirName());
    await fs.mkdir(staging, { recursive: true });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    await fs.utimes(staging, old, old);
    await fs.writeFile(path.join(root, LOCK_FILENAME), new Date().toISOString());

    await recoverBackupDirs({ backupRoot: root });

    await expect(fs.stat(staging)).resolves.toBeDefined();
    await expect(fs.stat(path.join(root, LOCK_FILENAME))).resolves.toBeDefined();
  });
});
describe('runBackup — clock went backwards', () => {
  it('keeps the new snapshot and points latest.txt at it', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    setSettings({ [SETTING_KEYS.backupRetention]: 1, [SETTING_KEYS.onlyOnChange]: false });
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await run({ now: new Date('2026-06-01T00:00:00.000Z') });
    const result = await run({ now: new Date('2026-01-01T00:00:00.000Z') });

    expect(result.snapshotName).toBe('20260101T000000');
    expect(await fs.readdir(root)).toContain('20260101T000000');
    expect(await fs.readdir(root)).not.toContain('20260601T000000');
    expect((await fs.readFile(path.join(root, LATEST_FILENAME), 'utf8')).trim()).toBe(
      '20260101T000000',
    );
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/clock may have gone backwards/));
    warn.mockRestore();
  });
});

describe('backup directory marker', () => {
  const root = path.join(BACKUP_ROOT, PROFILE);
  const markerPath = path.join(root, ROOT_MARKER_FILENAME);

  function initializedRoots(): unknown {
    return JSON.parse(String(mockState.values[SETTING_KEYS.initializedBackupRoots] ?? '[]'));
  }

  it('sets up a new directory: creates it, writes the marker and remembers it', async () => {
    const fresh = '/new-drive/joplin';

    await prepareBackupRoot(fresh, []);

    await expect(fs.stat(path.join(fresh, ROOT_MARKER_FILENAME))).resolves.toBeDefined();
    expect(initializedRoots()).toEqual([fresh]);
  });

  it('adopts an existing directory from before the marker existed', async () => {
    await fs.mkdir(path.join(root, '20260101T000000'), { recursive: true });

    await prepareBackupRoot(root, []);

    await expect(fs.stat(markerPath)).resolves.toBeDefined();
    expect(initializedRoots()).toEqual([root]);
  });

  it('accepts a directory that has its marker', async () => {
    await fs.writeFile(markerPath, '');

    await expect(prepareBackupRoot(root, [root])).resolves.toBeUndefined();
    expect(mockState.setValues).toEqual([]);
  });

  it('refuses a set-up directory that has vanished (unmounted drive) and creates nothing', async () => {
    const unmounted = '/mnt/usb/joplin';

    await expect(prepareBackupRoot(unmounted, [unmounted])).rejects.toThrow(/not available/);
    await expect(fs.stat(unmounted)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a set-up directory whose marker is gone (empty mount point)', async () => {
    await expect(prepareBackupRoot(root, [root])).rejects.toThrow(ROOT_MARKER_FILENAME);
    await expect(fs.stat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('runBackup records the failure and exports nothing when the drive is missing', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const unmounted = '/mnt/usb/joplin';
    setSettings({ [SETTING_KEYS.initializedBackupRoots]: JSON.stringify([unmounted]) });

    await expect(run({ backupRoot: unmounted })).rejects.toThrow(/not available/);

    expect(mockState.executedCommands).toHaveLength(0);
    await expect(fs.stat(unmounted)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(
      /failed — .*not available/,
    );
  });

  it('runBackup writes the marker on first use', async () => {
    await run();

    await expect(fs.stat(markerPath)).resolves.toBeDefined();
    expect(initializedRoots()).toEqual([root]);
  });

  it('recoverBackupDirs never creates a missing backup directory', async () => {
    const unmounted = '/mnt/usb/joplin';

    await recoverBackupDirs({ backupRoot: unmounted });

    await expect(fs.stat(unmounted)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('remembers a directory whose marker was created by hand', async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(markerPath, '');

    await prepareBackupRoot(root, []);

    expect(initializedRoots()).toEqual([root]);
  });

  it('then refuses that directory once its marker disappears', async () => {
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(markerPath, '');
    await prepareBackupRoot(root, []);
    await fs.rm(root, { recursive: true });

    const roots = initializedRoots() as string[];
    await expect(prepareBackupRoot(root, roots)).rejects.toThrow(/not available/);
    await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('treats other spellings of a set-up directory as the same directory', async () => {
    const unmounted = '/mnt/usb/joplin';

    for (const spelling of ['/mnt/usb//joplin', '/mnt/usb/./joplin', '/mnt/usb/x/../joplin']) {
      await expect(prepareBackupRoot(spelling, [unmounted])).rejects.toThrow(/not available/);
    }
    await expect(fs.stat(unmounted)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('on the first run after upgrading, refuses to create a missing directory', async () => {
    const unmounted = '/mnt/usb/joplin';
    await fs.mkdir('/mnt/usb', { recursive: true }); // empty mount point

    await expect(prepareBackupRoot(unmounted, [], true)).rejects.toThrow(/does not exist/);

    await expect(fs.stat(unmounted)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(initializedRoots()).toEqual([]);
  });

  it('on the first run after upgrading, still adopts the existing directory', async () => {
    await fs.mkdir(path.join(root, '20260101T000000'), { recursive: true });

    await prepareBackupRoot(root, [], true);

    await expect(fs.stat(markerPath)).resolves.toBeDefined();
    expect(initializedRoots()).toEqual([root]);
  });

  it('runBackup refuses a missing directory when backups predate any recorded one', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const unmounted = '/mnt/usb/joplin';
    setSettings({ [SETTING_KEYS.lastBackup]: '2026-01-01T00:00:00.000Z' });

    await expect(run({ backupRoot: unmounted })).rejects.toThrow(/does not exist/);

    expect(mockState.executedCommands).toHaveLength(0);
    await expect(fs.stat(unmounted)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('unset backup directory', () => {
  beforeEach(() => {
    setSettings({ [SETTING_KEYS.backupPath]: '' });
  });

  it('runBackup fails with a user-facing error and exports nothing', async () => {
    await expect(runBackup()).rejects.toThrow(MISSING_BACKUP_PATH_MESSAGE);
    expect(mockState.executedCommands).toHaveLength(0);
  });

  it('verifyBackup fails with a user-facing error', async () => {
    await expect(verifyBackup()).rejects.toThrow(MISSING_BACKUP_PATH_MESSAGE);
  });

  it('recoverBackupDirs is a quiet no-op', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await expect(recoverBackupDirs()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('records the failure so "Show last backup result" and a toast report it', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await expect(runBackup()).rejects.toThrow(MISSING_BACKUP_PATH_MESSAGE);

    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(
      /failed — .*No backup directory is set/,
    );
    const record = JSON.parse(String(mockState.values[SETTING_KEYS.lastBackupResultJson]));
    expect(record).toMatchObject({ status: 'failed', error: MISSING_BACKUP_PATH_MESSAGE });
    expect(mockState.toastMessages.some((message) => /Backup failed/.test(message))).toBe(true);
  });

  it('records the failure without a toast when quiet', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await expect(runBackup({ quiet: true })).rejects.toThrow(MISSING_BACKUP_PATH_MESSAGE);

    const record = JSON.parse(String(mockState.values[SETTING_KEYS.lastBackupResultJson]));
    expect(record).toMatchObject({ status: 'failed', error: MISSING_BACKUP_PATH_MESSAGE });
    expect(mockState.toastMessages.some((message) => /Backup failed/.test(message))).toBe(false);
  });
});

describe('relative backup directory', () => {
  beforeEach(() => {
    setSettings({ [SETTING_KEYS.backupPath]: 'relative/backups' });
  });

  it('runBackup refuses it and creates nothing in the working directory', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await expect(runBackup()).rejects.toThrow(/not an absolute path/);
    expect(mockState.executedCommands).toHaveLength(0);
    await expect(fs.stat('relative')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recoverBackupDirs leaves it alone', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await recoverBackupDirs();
    expect(warn).not.toHaveBeenCalled();
    await expect(fs.stat('relative')).rejects.toMatchObject({ code: 'ENOENT' });
    warn.mockRestore();
  });
});

describe('runBackup — setup failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses when free space is below the minFreeSpaceMb setting', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const MIB = 1024 * 1024;
    vi.spyOn(fs, 'statfs').mockImplementation((async () => ({
      bsize: 1,
      bavail: 500 * MIB,
    })) as unknown as typeof fs.statfs);

    // 500 MiB free: fine for a 100 MiB minimum, not for 600 MiB.
    setSettings({ [SETTING_KEYS.minFreeSpaceMb]: 600 });
    await expect(run()).rejects.toThrow(/Not enough free disk space/);

    setSettings({ [SETTING_KEYS.minFreeSpaceMb]: 100 });
    await expect(run()).resolves.toMatchObject({ status: 'success' });
  });

  it('uses the 1 GiB default when the setting is unset', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const MIB = 1024 * 1024;
    vi.spyOn(fs, 'statfs').mockImplementation((async () => ({
      bsize: 1,
      bavail: 900 * MIB,
    })) as unknown as typeof fs.statfs);
    await expect(run()).rejects.toThrow(/Not enough free disk space/);
  });

  it('records a disk-space failure before the lock is taken', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    await expect(run({ minFreeBytes: Number.MAX_SAFE_INTEGER })).rejects.toThrow(
      /Not enough free disk space/,
    );
    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(/failed/);
  });

  it('does not record lock contention as a failure of the running backup', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.writeFile(path.join(root, LOCK_FILENAME), new Date().toISOString());

    await expect(run()).rejects.toMatchObject({ code: 'EEXIST' });
    expect(mockState.values[SETTING_KEYS.lastBackupResult]).toBeUndefined();
  });
});

describe('getChangeFingerprint', () => {
  it('reads notes, resources, notebooks and tags at the same time', async () => {
    setData({ notes: [{ id: 'n1', updated_time: 1 }], folders: [] });
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realGet = joplin.data.get.bind(joplin.data);
    const get = vi.spyOn(joplin.data, 'get').mockImplementation(async (resource, query) => {
      started.push(String(resource));
      await gate;
      return realGet(resource, query);
    });
    const fingerprint = getChangeFingerprint({ includeNoteTags: false });
    try {
      await vi.waitFor(() => expect(started).toHaveLength(4));
      expect(new Set(started)).toEqual(new Set(['notes', 'resources', 'folders', 'tags']));
    } finally {
      release();
      await fingerprint.catch(() => undefined);
      get.mockRestore();
    }
  });

  it('waits for the other reads to finish before reporting a failed one', async () => {
    setData({ notes: [{ id: 'n1', updated_time: 1 }], folders: [] });
    const finished: string[] = [];
    const realGet = joplin.data.get.bind(joplin.data);
    const get = vi.spyOn(joplin.data, 'get').mockImplementation(async (resource, query) => {
      if (String(resource) === 'resources') throw new Error('database is locked');
      await new Promise((resolve) => setTimeout(resolve, 10));
      const result = await realGet(resource, query);
      finished.push(String(resource));
      return result;
    });
    try {
      await expect(getChangeFingerprint({ includeNoteTags: false })).rejects.toThrow(
        'database is locked',
      );
      expect(new Set(finished)).toEqual(new Set(['notes', 'folders', 'tags']));
    } finally {
      get.mockRestore();
    }
  });

  it('collects note, resource, notebook and tag counts and times', async () => {
    setData({
      notes: [
        { id: 'n1', updated_time: 100 },
        { id: 'n2', updated_time: 500 },
      ],
      resources: [
        { id: 'r1', updated_time: 42 },
        { id: 'r2', updated_time: 900 },
      ],
      folders: [
        { id: 'f1', updated_time: 7 },
        { id: 'f2', updated_time: 70 },
      ],
      tags: [{ id: 't1', updated_time: 33 }],
      noteTags: { t1: ['n1'] },
    });

    const fingerprint = await getChangeFingerprint();
    expect(fingerprint).toEqual({
      maxNoteUpdatedTime: 500,
      noteCount: 2,
      maxResourceUpdatedTime: 900,
      noteDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      resourceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      folderDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      tagDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      noteTagDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('leaves out note-tag links (and their queries) when asked to', async () => {
    setData({ tags: [{ id: 't1' }], noteTags: { t1: ['n1'] } });
    const get = vi.spyOn(joplin.data, 'get');
    try {
      const fingerprint = await getChangeFingerprint({ includeNoteTags: false });
      expect(fingerprint.noteTagDigest).toBeUndefined();
      expect(get.mock.calls.some(([dataPath]) => (dataPath as string[]).length > 1)).toBe(false);
    } finally {
      get.mockRestore();
    }
  });

  it('produces an order-independent note-tag digest', async () => {
    setData({
      tags: [{ id: 't1' }, { id: 't2' }],
      noteTags: { t1: ['n1', 'n2'], t2: ['n3'] },
    });
    const a = await getChangeFingerprint();

    setData({
      tags: [{ id: 't2' }, { id: 't1' }],
      noteTags: { t1: ['n2', 'n1'], t2: ['n3'] },
    });
    const b = await getChangeFingerprint();

    expect(a.noteTagDigest).toBe(b.noteTagDigest);
  });

  it('paginates across multiple pages', async () => {
    mockState.dataPageLimit = 2;
    setData({
      notes: [
        { id: 'n1', updated_time: 1 },
        { id: 'n2', updated_time: 2 },
        { id: 'n3', updated_time: 3 },
        { id: 'n4', updated_time: 4 },
        { id: 'n5', updated_time: 5 },
      ],
    });

    const fingerprint = await getChangeFingerprint();
    expect(fingerprint.noteCount).toBe(5);
    expect(fingerprint.maxNoteUpdatedTime).toBe(5);
  });
});

describe('excluded notebooks', () => {
  const folders = [
    { id: 'work', title: 'Work', parent_id: '' },
    { id: 'archive', title: 'Archive', parent_id: 'work' },
    { id: 'old', title: 'Old', parent_id: 'archive' },
    { id: 'scratch', title: 'Scratch', parent_id: '' },
    { id: 'archive2', title: 'Archive', parent_id: 'scratch' },
  ];

  it('resolves titles, paths and sub-notebooks, ignoring case', () => {
    const ids = (excluded: string[]) =>
      [
        ...resolveExcludedFolderIds(
          folders.map((f) => ({ id: f.id, title: f.title, parentId: f.parent_id })),
          excluded,
        ),
      ].sort();
    expect(ids([])).toEqual([]);
    expect(ids(['scratch'])).toEqual(['archive2', 'scratch']);
    expect(ids(['WORK/archive'])).toEqual(['archive', 'old']);
    // A bare title matches wherever it sits in the tree.
    expect(ids(['Archive'])).toEqual(['archive', 'archive2', 'old']);
    expect(ids(['Nope'])).toEqual([]);
  });

  it('leaves excluded notebooks out of the export list', async () => {
    setData({ folders });
    await expect(getAllFolderIds(['Scratch', 'Work/Archive'])).resolves.toEqual(['work']);
    await expect(getAllFolderIds()).resolves.toHaveLength(5);
  });

  it('ignores excluded notes and notebooks in the fingerprint and counts', async () => {
    const notes = [
      { id: 'n1', updated_time: 10, parent_id: 'work' },
      { id: 'n2', updated_time: 99, parent_id: 'scratch' },
    ];
    setData({ folders, notes, tags: [{ id: 't1' }], noteTags: { t1: ['n1', 'n2'] } });
    const before = await collectVaultInventory({ excludedNotebooks: ['Scratch'] });
    expect(before.noteIds).toEqual(['n1']);
    expect(before.fingerprint.noteCount).toBe(1);
    expect(before.fingerprint.maxNoteUpdatedTime).toBe(10);
    expect(before.resourceCount).toBeNull();

    // Editing a note in the excluded notebook changes nothing.
    setData({
      folders,
      notes: [notes[0], { ...notes[1], updated_time: 500 }],
      tags: [{ id: 't1' }],
      noteTags: { t1: ['n1', 'n2'] },
    });
    const after = await collectVaultInventory({ excludedNotebooks: ['Scratch'] });
    expect(fingerprintsEqual(before.fingerprint, after.fingerprint)).toBe(true);

    // Without the exclusion it does.
    const all = await collectVaultInventory();
    expect(all.noteIds).toEqual(['n1', 'n2']);
    expect(all.resourceCount).toBe(0);
    expect(fingerprintsEqual(before.fingerprint, all.fingerprint)).toBe(false);
  });

  it('does not warn about excluded notes or attachments missing from the export', async () => {
    setData({
      folders,
      notes: [
        { id: 'n1', updated_time: 10, parent_id: 'work' },
        { id: 'n2', updated_time: 10, parent_id: 'scratch' },
      ],
      resources: [{ id: 'r1', updated_time: 1 }],
    });
    setSettings({ [SETTING_KEYS.excludedNotebooks]: 'Scratch' });
    const exportedIds: unknown[] = [];
    mockState.commandHandlers.exportFolders = async (ids, _format, target) => {
      exportedIds.push(ids);
      const dir = String(target);
      await fs.mkdir(dir, { recursive: true });
      for (const name of ['n1', 'work', 'archive', 'old']) {
        await fs.writeFile(path.join(dir, `${name}.md`), name);
      }
    };

    const result = await run();

    expect(exportedIds).toEqual([['work', 'archive', 'old']]);
    expect(result.status).toBe('success');
    expect(result.warnings).toEqual([]);
  });
});

describe('excluded notebooks inside a kept notebook', () => {
  const folders = [
    { id: 'work', title: 'Work', parent_id: '' },
    { id: 'archive', title: 'Archive', parent_id: 'work' },
  ];

  it('removes them from the export, since Joplin exports every sub-notebook', async () => {
    setData({
      folders,
      notes: [
        { id: 'n1', updated_time: 1, parent_id: 'work' },
        { id: 'n2', updated_time: 1, parent_id: 'archive' },
      ],
    });
    setSettings({ [SETTING_KEYS.excludedNotebooks]: 'Work / Archive' });
    // The stub exports the whole tree under "work", as Joplin does.
    stubExport(['work', 'archive', 'n1', 'n2'].map((id) => ({ path: `${id}.md`, content: id })));

    const result = await run();

    expect(result.status).toBe('success');
    expect(result.warnings).toEqual([]);
    const manifest = await readManifest(result.snapshotDir as string);
    expect(manifest?.files.map((f) => f.path).sort()).toEqual(['n1.md', 'work.md']);
  });

  it('warns about an entry that matches no notebook, and keeps checking attachments', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    setData({ folders, resources: [{ id: 'r1', updated_time: 1 }] });
    const inventory = await collectVaultInventory({ excludedNotebooks: ['Scrach'] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"Scrach"'));
    expect(inventory.resourceCount).toBe(1);
    expect(inventory.excludedItemIds).toEqual([]);
    warn.mockRestore();
  });
});

describe('getAllFolderIds', () => {
  it('returns every folder id', async () => {
    setData({ folders: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
    await expect(getAllFolderIds()).resolves.toEqual(['a', 'b', 'c']);
  });
});

describe('snapshot naming', () => {
  it('appends a suffix when the base name already exists', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const base = '20260102T030405';
    await fs.mkdir(path.join(root, base), { recursive: true });
    await fs.mkdir(path.join(root, `${base}-2`), { recursive: true });

    await expect(resolveUniqueSnapshotName(root, base)).resolves.toBe(`${base}-3`);
  });

  it('skips a name taken by a file or a dangling symlink, not only a directory', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const base = '20260102T030405';
    await fs.writeFile(path.join(root, base), 'stray file');
    await fs.symlink(path.join(root, 'nowhere'), path.join(root, `${base}-2`));

    await expect(resolveUniqueSnapshotName(root, base)).resolves.toBe(`${base}-3`);
  });

  it('uses the base name when free', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    await expect(resolveUniqueSnapshotName(root, '20260102T030405')).resolves.toBe(
      '20260102T030405',
    );
  });
});

describe('resolveLastSnapshot', () => {
  it('prefers the explicitly requested snapshot', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.mkdir(path.join(root, '20260101T000000'), { recursive: true });
    await fs.mkdir(path.join(root, '20260102T000000'), { recursive: true });
    await fs.writeFile(path.join(root, LATEST_FILENAME), '20260102T000000');

    await expect(resolveLastSnapshot(root, '20260101T000000')).resolves.toBe('20260101T000000');
  });

  it('falls back to latest.txt then the newest directory', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.mkdir(path.join(root, '20260101T000000'), { recursive: true });
    await fs.mkdir(path.join(root, '20260102T000000'), { recursive: true });

    await expect(resolveLastSnapshot(root)).resolves.toBe('20260102T000000');

    await fs.writeFile(path.join(root, LATEST_FILENAME), '20260101T000000');
    await expect(resolveLastSnapshot(root)).resolves.toBe('20260101T000000');
  });

  it('returns null when there are no snapshots', async () => {
    await expect(resolveLastSnapshot(path.join(BACKUP_ROOT, PROFILE))).resolves.toBeNull();
  });
});

describe('retryTransient', () => {
  it('retries transient errors then succeeds', async () => {
    let attempts = 0;
    const result = await retryTransient(async () => {
      attempts += 1;
      if (attempts < 3) throw new Error('database is locked');
      return 'ok';
    }, 5);

    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });

  it('does not retry non-transient errors', async () => {
    let attempts = 0;
    await expect(
      retryTransient(async () => {
        attempts += 1;
        throw new Error('fatal');
      }, 5),
    ).rejects.toThrow('fatal');
    expect(attempts).toBe(1);
  });
});

describe('runBackup — happy path', () => {
  it('creates a snapshot, manifest, and latest.txt', async () => {
    const result = await run();

    expect(result.status).toBe('success');
    expect(result.snapshotName).toBe('20260102T030405');
    expect(result.fileCount).toBe(1);

    const snapshotDir = snapshotDirPath(path.join(BACKUP_ROOT, PROFILE), '20260102T030405');
    const manifest = await readManifest(snapshotDir);
    expect(manifest?.fileCount).toBe(1);
    expect(manifest?.files).toEqual([{ path: 'n1.md', size: 5, sha256: sha256('hello') }]);

    await expect(
      fs.readFile(path.join(BACKUP_ROOT, PROFILE, LATEST_FILENAME), 'utf8'),
    ).resolves.toBe('20260102T030405');

    expect(mockState.values[SETTING_KEYS.lastSnapshot]).toBe('20260102T030405');
    expect(mockState.values[SETTING_KEYS.lastBackup]).toBe(FIXED_DATE.toISOString());
  });

  it('cleans the staging dir and releases the lock afterwards', async () => {
    await run();

    const root = path.join(BACKUP_ROOT, PROFILE);
    expect(await listStagingDirs(root)).toEqual([]);
    await expect(fs.stat(path.join(root, LOCK_FILENAME))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('prunes to the retention limit', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    for (const name of ['20251201T000000', '20251202T000000', '20251203T000000']) {
      await fs.mkdir(path.join(root, name), { recursive: true });
    }
    setSettings({ [SETTING_KEYS.backupRetention]: 2 });

    await run();

    // Retention 2 keeps the two newest: the pre-existing 20251203 plus the new one.
    const snapshots = (await fs.readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^\d{8}T/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    expect(snapshots).toEqual(['20251203T000000', '20260102T030405']);
  });
});

describe('runBackup — skipIfBackedUpAfter', () => {
  const SEEN = Date.parse('2026-01-01T00:00:00.000Z');

  it('skips without touching the result when a newer backup was recorded', async () => {
    const newer = new Date(SEEN + 60 * 1000).toISOString();
    setSettings({ [SETTING_KEYS.lastBackup]: newer, [SETTING_KEYS.lastBackupResult]: 'previous' });

    const result = await run({ skipIfBackedUpAfter: SEEN });

    expect(result.status).toBe('skipped');
    expect(result.supersededBy).toBe(SEEN + 60 * 1000);
    expect(result.snapshotName).toBeUndefined();
    expect(mockState.values[SETTING_KEYS.lastBackup]).toBe(newer);
    expect(mockState.values[SETTING_KEYS.lastBackupResult]).toBe('previous');
    const root = path.join(BACKUP_ROOT, PROFILE);
    expect(await listStagingDirs(root)).toEqual([]);
    await expect(fs.stat(path.join(root, LOCK_FILENAME))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('skips instead of recording a setup failure when a newer backup was recorded', async () => {
    setSettings({
      [SETTING_KEYS.lastBackup]: new Date(SEEN + 60 * 1000).toISOString(),
      [SETTING_KEYS.lastBackupResult]: 'previous',
    });

    const result = await run({
      skipIfBackedUpAfter: SEEN,
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    });

    expect(result.status).toBe('skipped');
    expect(mockState.values[SETTING_KEYS.lastBackupResult]).toBe('previous');
  });

  it('still records a setup failure when no newer backup was recorded', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    setSettings({ [SETTING_KEYS.lastBackup]: new Date(SEEN).toISOString() });

    await expect(
      run({ skipIfBackedUpAfter: SEEN, minFreeBytes: Number.MAX_SAFE_INTEGER }),
    ).rejects.toThrow(/Not enough free disk space/);
    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(/failed/);
  });

  it('runs when lastBackup is unchanged', async () => {
    setSettings({ [SETTING_KEYS.lastBackup]: new Date(SEEN).toISOString() });

    const result = await run({ skipIfBackedUpAfter: SEEN });

    expect(result.status).toBe('success');
  });

  it('skips when a first backup appeared after "never backed up" was seen', async () => {
    setSettings({ [SETTING_KEYS.lastBackup]: new Date(SEEN).toISOString() });

    const result = await run({ skipIfBackedUpAfter: Number.NEGATIVE_INFINITY });

    expect(result.status).toBe('skipped');
  });
});

describe('runBackup — onlyOnChange', () => {
  it('skips when the fingerprint is unchanged', async () => {
    const first = await run();
    expect(first.status).toBe('success');

    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('skipped');
    await expect(fs.stat(path.join(BACKUP_ROOT, PROFILE, '20260102T040000'))).rejects.toMatchObject(
      { code: 'ENOENT' },
    );
  });

  it('takes a new snapshot when a note is deleted (count changes)', async () => {
    await run();

    setData({ notes: [], folders: [{ id: 'folder-1' }] });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
    expect(second.snapshotName).toBe('20260102T040000');
  });

  it('takes a new snapshot when a resource changes', async () => {
    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      resources: [{ id: 'r1', updated_time: 10 }],
    });
    await run();

    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      resources: [{ id: 'r1', updated_time: 999 }],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
    expect(second.snapshotName).toBe('20260102T040000');
  });

  it('takes a new snapshot when a resource is deleted', async () => {
    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      resources: [
        { id: 'r1', updated_time: 10 },
        { id: 'r2', updated_time: 5 },
      ],
    });
    await run();

    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      resources: [{ id: 'r1', updated_time: 10 }],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('takes a new snapshot when a notebook is renamed', async () => {
    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [{ id: 'f1', updated_time: 1 }],
    });
    await run();

    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [{ id: 'f1', updated_time: 2 }],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('takes a new snapshot when a notebook is added', async () => {
    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [{ id: 'f1', updated_time: 1 }],
    });
    await run();

    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [
        { id: 'f1', updated_time: 1 },
        { id: 'f2', updated_time: 1 },
      ],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('takes a new snapshot when a tag is renamed', async () => {
    setData({ notes: [{ id: 'n1', updated_time: 1000 }], tags: [{ id: 't1', updated_time: 1 }] });
    await run();

    setData({ notes: [{ id: 'n1', updated_time: 1000 }], tags: [{ id: 't1', updated_time: 2 }] });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('takes a new snapshot when a note is tagged without other timestamps changing', async () => {
    const base = {
      notes: [{ id: 'n1', updated_time: 1000 }],
      tags: [{ id: 't1', updated_time: 1 }],
    };
    setData({ ...base, noteTags: { t1: [] } });
    await run();

    setData({ ...base, noteTags: { t1: ['n1'] } });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('skips when notebooks, tags and links are all unchanged', async () => {
    const data = {
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [{ id: 'f1', updated_time: 1 }],
      tags: [{ id: 't1', updated_time: 1 }],
      noteTags: { t1: ['n1'] },
    };
    setData(data);
    await run();

    setData(data);
    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('skipped');
  });

  it('takes one new snapshot when the stored fingerprint predates the newer fields', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const first = await run();
    const snapshotDir = snapshotDirPath(root, first.snapshotName!);

    const manifest = (await readManifest(snapshotDir))!;
    const { maxNoteUpdatedTime, noteCount, maxResourceUpdatedTime } = manifest.changeFingerprint;
    await fs.writeFile(
      path.join(snapshotDir, MANIFEST_FILENAME),
      JSON.stringify({
        ...manifest,
        changeFingerprint: { maxNoteUpdatedTime, noteCount, maxResourceUpdatedTime },
      }),
    );

    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });
    expect(second.status).toBe('success');

    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const third = await run({ now: new Date('2026-01-02T05:00:00.000Z') });
    expect(third.status).toBe('skipped');
  });

  it('takes a new snapshot when a synced edit arrives with an older timestamp', async () => {
    // n2 is the newest local edit; n1 was edited elsewhere earlier and syncs
    // in afterwards. Max time and count are unchanged, so only the digest
    // can notice.
    setData({
      notes: [
        { id: 'n1', updated_time: 100 },
        { id: 'n2', updated_time: 500 },
      ],
    });
    await run();

    setData({
      notes: [
        { id: 'n1', updated_time: 300 },
        { id: 'n2', updated_time: 500 },
      ],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('takes a new snapshot when a notebook rename syncs in with an older timestamp', async () => {
    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [
        { id: 'f1', updated_time: 1 },
        { id: 'f2', updated_time: 50 },
      ],
    });
    await run();

    setData({
      notes: [{ id: 'n1', updated_time: 1000 }],
      folders: [
        { id: 'f1', updated_time: 20 },
        { id: 'f2', updated_time: 50 },
      ],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('takes a new snapshot when one note is deleted and an older one imported', async () => {
    setData({
      notes: [
        { id: 'n1', updated_time: 1000 },
        { id: 'n2', updated_time: 10 },
      ],
    });
    await run();

    setData({
      notes: [
        { id: 'n1', updated_time: 1000 },
        { id: 'n3', updated_time: 5 },
      ],
    });
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

    expect(second.status).toBe('success');
  });

  it('always snapshots when the stored manifest has no fingerprint', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const first = await run();
    const snapshotDir = snapshotDirPath(root, first.snapshotName!);

    const manifest = await readManifest(snapshotDir);
    const { changeFingerprint: _dropped, ...legacy } = manifest!;
    await fs.writeFile(path.join(snapshotDir, MANIFEST_FILENAME), JSON.stringify(legacy));

    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });
    expect(second.status).toBe('success');
  });
});

describe('describeWarnings', () => {
  it('is empty when there are no warnings', () => {
    expect(describeWarnings([])).toBe('');
  });

  it('counts only exporter warnings as skipped items', () => {
    const text = describeWarnings([
      { kind: 'export', message: 'a' },
      { kind: 'export', message: 'b' },
    ]);
    expect(text).toMatch(/2 item\(s\) were skipped by the export/);
    expect(text).toMatch(/may be incomplete/);
  });

  it('lists the count and kind of each completeness warning', () => {
    const text = describeWarnings([
      { kind: 'completeness', message: 'long note text', summary: '3 note(s)' },
      { kind: 'completeness', message: 'long resource text', summary: '40 of 200 resource(s)' },
    ]);
    expect(text).not.toMatch(/skipped by the export/);
    expect(text).toMatch(/Missing from the export: 3 note\(s\), 40 of 200 resource\(s\)\./);
    expect(text).toMatch(/may be incomplete/);
  });

  it('mentions storage warnings without calling the snapshot incomplete', () => {
    const text = describeWarnings([{ kind: 'storage', message: 'no hardlinks' }]);
    expect(text).toMatch(/Deduplication was limited/);
    expect(text).toMatch(/1 warning\(s\)/);
    expect(text).not.toMatch(/may be incomplete/);
  });
});

describe('runBackup — success bookkeeping', () => {
  it('does not stat the exported files, and records their sizes from hashing', async () => {
    stubExport([
      { path: 'n1.md', content: 'hello' },
      { path: 'resources/r1', content: 'x'.repeat(70 * 1024) },
    ]);
    const stat = vi.spyOn(fs, 'stat');
    let result: Awaited<ReturnType<typeof run>>;
    let statted: string[];
    try {
      result = await run();
    } finally {
      // Read the calls first: mockRestore clears them.
      statted = stat.mock.calls.map(([p]) => String(p));
      stat.mockRestore();
    }

    expect(statted.filter((p) => p.endsWith('n1.md') || p.endsWith('r1'))).toEqual([]);
    const manifest = await readManifest(result!.snapshotDir!);
    expect(manifest?.files.map((f) => [f.path, f.size])).toEqual([
      ['n1.md', 5],
      ['resources/r1', 70 * 1024],
    ]);
  });

  it('still reports success when the result cannot be recorded', async () => {
    const realSetValue = joplin.settings.setValue.bind(joplin.settings);
    const setValue = vi
      .spyOn(joplin.settings, 'setValue')
      .mockImplementation(async (key: string, value: unknown) => {
        if (key === SETTING_KEYS.lastBackupResultJson && value !== '') {
          throw new Error('settings DB error');
        }
        return realSetValue(key, value);
      });
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const result = await run();
      expect(result.status).toBe('success');
    } finally {
      setValue.mockRestore();
    }

    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(/— success —/);
    expect(mockState.values[SETTING_KEYS.lastSnapshot]).toBeTruthy();
    expect(mockState.toastMessages.some((message) => /Backup failed/.test(message))).toBe(false);
  });

  it('records counts and only the first changed paths, keeping the full lists in the result', async () => {
    const files = Array.from({ length: 30 }, (_, i) => ({
      path: `n${i}.md`,
      content: `note ${i}`,
    }));
    stubExport(files);

    const result = await run();

    expect(result.changes?.added).toHaveLength(30);
    const record = JSON.parse(String(mockState.values[SETTING_KEYS.lastBackupResultJson]));
    expect(record.changes.addedCount).toBe(30);
    expect(record.changes.added).toHaveLength(20);
    expect(record.changes.added).toEqual(result.changes?.added.slice(0, 20));
    expect(record).toMatchObject({ status: 'success', warningCount: 0, warnings: [] });
  });

  it('reports the hardlink fallback as a warning without calling the snapshot incomplete', async () => {
    await run();

    const link = vi
      .spyOn(fs, 'link')
      .mockRejectedValue(Object.assign(new Error('not permitted'), { code: 'EPERM' }));
    try {
      stubExport([{ path: 'n1.md', content: 'hello' }]);
      setData({ notes: [{ id: 'n1', updated_time: 2000 }], folders: [] });
      const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

      expect(second.status).toBe('success');
      expect(second.warnings).toEqual([expect.stringMatching(/Hardlinks are not supported/)]);
      expect(second.message).not.toMatch(/skipped by the export/);
      expect(second.message).not.toMatch(/may be incomplete/);
      expect(second.message).toMatch(/Deduplication was limited/);
    } finally {
      link.mockRestore();
    }
  });

  it('reports per-file dedup failures as a storage warning', async () => {
    await run();

    const link = vi
      .spyOn(fs, 'link')
      .mockRejectedValue(Object.assign(new Error('i/o error'), { code: 'EIO' }));
    try {
      stubExport([{ path: 'n1.md', content: 'hello' }]);
      setData({ notes: [{ id: 'n1', updated_time: 2000 }], folders: [] });
      const second = await run({ now: new Date('2026-01-02T04:00:00.000Z') });

      expect(second.status).toBe('success');
      expect(second.warnings).toEqual([
        expect.stringMatching(/1 file\(s\) could not be deduplicated/),
      ]);
      expect(second.message).toMatch(/Deduplication was limited/);
      expect(second.message).not.toMatch(/may be incomplete/);
    } finally {
      link.mockRestore();
    }
  });

  it('persists lastBackup/lastSnapshot and logs completion exactly once', async () => {
    const info = vi.spyOn(logger, 'info');
    try {
      const result = await run();

      const writes = (key: string) => mockState.setValues.filter((entry) => entry.key === key);
      expect(writes(SETTING_KEYS.lastBackup)).toHaveLength(1);
      expect(writes(SETTING_KEYS.lastSnapshot)).toEqual([
        { key: SETTING_KEYS.lastSnapshot, value: result.snapshotName },
      ]);
      const completions = info.mock.calls.filter(
        ([message]) => typeof message === 'string' && message.startsWith('Backup complete'),
      );
      expect(completions).toHaveLength(1);
    } finally {
      info.mockRestore();
    }
  });
});

describe('runBackup — notifications for automatic backups', () => {
  const setLevel = (level: string) => {
    mockState.values[SETTING_KEYS.automaticBackupNotifications] = level;
  };
  /** One note in the database that the export leaves out: a completeness warning. */
  const withWarning = () =>
    setData({
      notes: [
        { id: 'n1', updated_time: 1000 },
        { id: 'n2', updated_time: 1000 },
      ],
      folders: [],
    });

  it('defaults to failures and warnings only', () => {
    expect(buildSettings()[SETTING_KEYS.automaticBackupNotifications].value).toBe('problems');
  });

  it('shows every toast on "all", as before', async () => {
    setLevel('all');
    await run({ automatic: true });
    expect(mockState.toastMessages[0]).toBe('Backup started…');
    expect(mockState.toastMessages[1]).toMatch(/^Backup complete/);

    mockState.toastMessages.length = 0;
    expect((await run({ automatic: true })).status).toBe('skipped');
    expect(mockState.toastMessages).toEqual([
      'Backup started…',
      expect.stringMatching(/^Backup skipped/),
    ]);
  });

  it('shows no routine toasts on "problems"', async () => {
    setLevel('problems');
    await run({ automatic: true });
    await run({ automatic: true }); // skipped: nothing changed
    expect(mockState.toastMessages).toEqual([]);
  });

  it('shows a warning toast for a backup with warnings on "problems"', async () => {
    setLevel('problems');
    withWarning();
    const result = await run({ automatic: true });
    expect(result.warnings).not.toEqual([]);
    expect(mockState.toastMessages).toEqual([expect.stringMatching(/^Backup complete.*warning/)]);
    // Not styled as a routine success: it is only shown because something is wrong.
    expect(mockState.toasts[0].type).not.toBe(ToastType.Success);
  });

  it('shows no failure toast on "none" when the backup directory is unusable', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    setLevel('none');
    mockState.values[SETTING_KEYS.backupPath] = '';
    await expect(runBackup({ automatic: true })).rejects.toThrow(MISSING_BACKUP_PATH_MESSAGE);
    expect(mockState.toastMessages).toEqual([]);
  });

  it('shows the failure toast on "problems"', async () => {
    setLevel('problems');
    stubExport([]);
    await expect(run({ automatic: true })).rejects.toThrow(/no files/);
    expect(mockState.toastMessages).toEqual([expect.stringMatching(/^Backup failed/)]);
  });

  it('keeps quiet retries quiet on "problems"', async () => {
    setLevel('problems');
    stubExport([]);
    await expect(run({ automatic: true, quiet: true })).rejects.toThrow(/no files/);
    expect(mockState.toastMessages).toEqual([]);
  });

  it('shows nothing on "none", but still records the result', async () => {
    setLevel('none');
    withWarning();
    await run({ automatic: true });
    stubExport([]);
    mockState.values[SETTING_KEYS.onlyOnChange] = false;
    await expect(run({ automatic: true })).rejects.toThrow(/no files/);
    expect(mockState.toastMessages).toEqual([]);
    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(/failed/);
  });

  it('ignores the setting for manual backups', async () => {
    setLevel('none');
    await run();
    expect(mockState.toastMessages[0]).toBe('Backup started…');
    expect(mockState.toastMessages[1]).toMatch(/^Backup complete/);
  });

  it('treats an unknown value as the default', async () => {
    setLevel('bogus');
    await run({ automatic: true });
    expect(mockState.toastMessages).toEqual([]);
  });
});

describe('runBackup — failures', () => {
  it('aborts before locking or snapshotting when disk space is insufficient', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);

    await expect(run({ minFreeBytes: Number.MAX_SAFE_INTEGER })).rejects.toThrow(
      /Not enough free disk space/,
    );

    // The gate runs before the lock is taken and before any export.
    await expect(fs.stat(path.join(root, LOCK_FILENAME))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listStagingDirs(root)).toEqual([]);
    expect(mockState.executedCommands.some((c) => c.name === 'exportFolders')).toBe(false);
  });

  it('errors and cleans up when the export produces no files', async () => {
    stubExport([]);

    await expect(run()).rejects.toThrow(/no files/);

    const root = path.join(BACKUP_ROOT, PROFILE);
    expect(await listStagingDirs(root)).toEqual([]);
    await expect(fs.stat(path.join(root, LOCK_FILENAME))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('shows neither the start nor the failure toast when quiet', async () => {
    stubExport([]);

    await expect(run({ quiet: true })).rejects.toThrow(/no files/);

    expect(mockState.toastMessages).toEqual([]);
    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(/failed/);
  });

  it('records a lock file that cannot be created (e.g. read-only drive) as a failure', async () => {
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, 'open').mockImplementation((async (
      file: Parameters<typeof fs.open>[0],
      flags?: Parameters<typeof fs.open>[1],
    ) => {
      if (String(file).endsWith(LOCK_FILENAME) && flags === 'wx') {
        throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
      }
      return realOpen(file, flags);
    }) as typeof fs.open);
    try {
      await expect(run()).rejects.toMatchObject({ code: 'EROFS' });
    } finally {
      open.mockRestore();
    }

    expect(String(mockState.values[SETTING_KEYS.lastBackupResult])).toMatch(
      /failed — .*read-only file system/,
    );
    expect(mockState.toastMessages.some((message) => /Backup failed/.test(message))).toBe(true);
  });

  it('fails immediately when the lock is already held', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.writeFile(path.join(root, LOCK_FILENAME), new Date().toISOString());

    await expect(run()).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('retries a transient export error then succeeds', async () => {
    let attempts = 0;
    mockState.commandHandlers.exportFolders = async (_ids, _format, target) => {
      attempts += 1;
      if (attempts === 1) throw new Error('database is locked');
      const dir = String(target);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'n1.md'), 'hello');
    };

    const result = await run({ exportRetries: 3 });
    expect(result.status).toBe('success');
    expect(attempts).toBe(2);
  });
});

describe('export warnings', () => {
  it('extractExportWarnings returns [] for non-object or missing warnings', () => {
    expect(extractExportWarnings(undefined)).toEqual([]);
    expect(extractExportWarnings(null)).toEqual([]);
    expect(extractExportWarnings('nope')).toEqual([]);
    expect(extractExportWarnings({})).toEqual([]);
    expect(extractExportWarnings({ warnings: 'not-an-array' })).toEqual([]);
  });

  it('extractExportWarnings keeps only string warnings', () => {
    expect(extractExportWarnings({ warnings: ['a', 1, null, 'b'] })).toEqual(['a', 'b']);
  });

  it('surfaces exporter warnings in the result and logs them', async () => {
    mockState.commandHandlers.exportFolders = async (_ids, _format, target) => {
      const dir = String(target);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'n1.md'), 'hello');
      return { warnings: ['This item is currently encrypted: note "x" and was not exported.'] };
    };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const result = await run();

    expect(result.status).toBe('success');
    expect(result.warnings).toEqual([
      'This item is currently encrypted: note "x" and was not exported.',
    ]);
    expect(result.message).toMatch(/may be incomplete/);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Export reported 1 warning'),
      expect.any(Array),
    );
    warn.mockRestore();
  });

  it('reports no warnings for a clean export', async () => {
    const result = await run();
    expect(result.warnings).toEqual([]);
    expect(result.message).not.toMatch(/incomplete/);
  });
});

describe('runBackup — collision', () => {
  it('does not clobber an existing snapshot of the same second', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const first = await run();
    expect(first.snapshotName).toBe('20260102T030405');

    // Force a content change so the second run is not skipped.
    setData({ notes: [{ id: 'n1', updated_time: 2000 }] });
    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const second = await run();

    expect(second.snapshotName).toBe('20260102T030405-2');
    await expect(fs.stat(snapshotDirPath(root, '20260102T030405'))).resolves.toBeTruthy();
    await expect(fs.stat(snapshotDirPath(root, '20260102T030405-2'))).resolves.toBeTruthy();
  });
});

describe('runBackup — version info', () => {
  it('stores the version from joplin.versionInfo()', async () => {
    await run();
    const manifest = await readManifest(
      snapshotDirPath(path.join(BACKUP_ROOT, PROFILE), '20260102T030405'),
    );
    expect(manifest?.joplinVersion).toBe('3.7.0');
  });

  it('falls back to an empty version when versionInfo throws', async () => {
    mockState.versionError = new Error('boom');
    await run();
    const manifest = await readManifest(
      snapshotDirPath(path.join(BACKUP_ROOT, PROFILE), '20260102T030405'),
    );
    expect(manifest?.joplinVersion).toBe('');
  });
});

describe('verifyBackup', () => {
  it('verifies a valid snapshot', async () => {
    await run();
    const result = await verifyBackup({ backupRoot: path.join(BACKUP_ROOT, PROFILE) });

    expect(result).toMatchObject({ ok: true, total: 1, matched: 1, mismatches: [] });
    expect(result.message).toMatch(/Verified/);
  });

  it('reports mismatches for a corrupted file', async () => {
    const first = await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.writeFile(path.join(snapshotDirPath(root, first.snapshotName!), 'n1.md'), 'tampered');

    const result = await verifyBackup({ backupRoot: root });

    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['n1.md']);
    expect(result.message).toMatch(/failed/);
  });

  it('reports a missing file as a mismatch', async () => {
    const first = await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.rm(path.join(snapshotDirPath(root, first.snapshotName!), 'n1.md'));

    const result = await verifyBackup({ backupRoot: root });
    expect(result.ok).toBe(false);
    expect(result.mismatches).toEqual(['n1.md']);
  });

  it('reports when there is nothing to verify', async () => {
    const result = await verifyBackup({ backupRoot: path.join(BACKUP_ROOT, PROFILE) });
    expect(result).toMatchObject({ ok: false, snapshotName: null });
  });

  it('warns about files the manifest does not list, without failing', async () => {
    const first = await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    const snapshotDir = snapshotDirPath(root, first.snapshotName!);
    await fs.writeFile(path.join(snapshotDir, 'stray.md'), 'not in the manifest');
    await fs.mkdir(path.join(snapshotDir, 'resources'), { recursive: true });
    await fs.writeFile(path.join(snapshotDir, 'resources', 'extra'), 'x');

    const result = await verifyBackup({ backupRoot: root });

    expect(result).toMatchObject({ ok: true, extraFiles: ['resources/extra', 'stray.md'] });
    expect(result.message).toMatch(/^Verified 1 files/);
    expect(result.message).toContain(
      '2 file(s) in the snapshot are not listed in its manifest:\nresources/extra\nstray.md',
    );
  });

  it('lists at most 10 extra files by name', async () => {
    const first = await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    const snapshotDir = snapshotDirPath(root, first.snapshotName!);
    for (let i = 0; i < 12; i++) {
      await fs.writeFile(path.join(snapshotDir, `stray${String(i).padStart(2, '0')}.md`), 'x');
    }

    const result = await verifyBackup({ backupRoot: root });

    expect(result.extraFiles).toHaveLength(12);
    expect(result.message).toContain('stray09.md\n… and 2 more');
    expect(result.message).not.toContain('stray10.md');
  });

  it('does not count the manifest as an extra file', async () => {
    await run();
    const result = await verifyBackup({ backupRoot: path.join(BACKUP_ROOT, PROFILE) });
    expect(result.extraFiles).toEqual([]);
    expect(result.message).not.toMatch(/Warning/);
  });

  it('keeps a backup from pruning the snapshot while it is being verified', async () => {
    const first = await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    let pruned: string[] | undefined;
    let leases: string[] = [];

    // While the file is being hashed, a backup commits a newer snapshot and
    // prunes at retention 1.
    const result = await verifyBackup({
      backupRoot: root,
      computeHash: async (filePath) => {
        leases = (await fs.readdir(root)).filter((name) => name.startsWith(VERIFY_LEASE_PREFIX));
        await fs.mkdir(path.join(root, '20991231T000000'));
        pruned = await pruneSnapshots(root, 1, '20991231T000000');
        return createHash('sha256')
          .update(await fs.readFile(filePath))
          .digest('hex');
      },
    });

    expect(leases).toHaveLength(1);
    expect(pruned).toEqual([]);
    expect(result).toMatchObject({ ok: true, snapshotName: first.snapshotName });
    // The lease is gone afterwards, so the next prune removes the snapshot.
    expect((await fs.readdir(root)).some((name) => name.startsWith(VERIFY_LEASE_PREFIX))).toBe(
      false,
    );
    await expect(pruneSnapshots(root, 1, '20991231T000000')).resolves.toEqual([first.snapshotName]);
  });

  it('releases the backup lock before hashing', async () => {
    await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    let lockHeld: boolean | undefined;

    await verifyBackup({
      backupRoot: root,
      computeHash: async () => {
        lockHeld = (await fs.readdir(root)).includes(LOCK_FILENAME);
        return '';
      },
    });

    expect(lockHeld).toBe(false);
    expect(await fs.readdir(root)).not.toContain(LOCK_FILENAME);
  });

  it('says a backup is in progress when the lock is held, and leases nothing', async () => {
    await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.writeFile(path.join(root, LOCK_FILENAME), new Date().toISOString());

    const result = await verifyBackup({ backupRoot: root });

    expect(result).toMatchObject({ ok: false, busy: true });
    expect(result.message).toMatch(/A backup is in progress/);
    expect((await fs.readdir(root)).some((name) => name.startsWith(VERIFY_LEASE_PREFIX))).toBe(
      false,
    );
  });

  it('still verifies a read-only backup drive, without a lease', async () => {
    await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    const realOpen = fs.open.bind(fs);
    const open = vi.spyOn(fs, 'open').mockImplementation((async (
      file: Parameters<typeof fs.open>[0],
      flags?: Parameters<typeof fs.open>[1],
    ) => {
      if (flags === 'wx') throw Object.assign(new Error('read-only'), { code: 'EROFS' });
      return realOpen(file, flags);
    }) as typeof fs.open);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const result = await verifyBackup({ backupRoot: root });
      expect(result.ok).toBe(true);
    } finally {
      open.mockRestore();
    }
  });

  it('still fails for a corrupted file', async () => {
    const first = await run();
    const root = path.join(BACKUP_ROOT, PROFILE);
    await fs.writeFile(path.join(snapshotDirPath(root, first.snapshotName!), 'n1.md'), 'tampered');

    const result = await verifyBackup({ backupRoot: root });

    expect(result.message).toMatch(/Verification failed/);
  });

  it('reports when the manifest is missing', async () => {
    const root = path.join(BACKUP_ROOT, PROFILE);
    const first = await run();
    await fs.rm(path.join(snapshotDirPath(root, first.snapshotName!), MANIFEST_FILENAME));

    const result = await verifyBackup({ backupRoot: root });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/manifest/);
  });
});

describe('settings section', () => {
  it('uses the documented section name', () => {
    expect(SETTING_SECTION_NAME).toBe('incrementalBackup');
  });
});

describe('runBackup — inventory and notebook list', () => {
  it('retries a transient error while reading the vault inventory', async () => {
    const get = vi.spyOn(joplin.data, 'get').mockRejectedValueOnce(new Error('database is locked'));
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const result = await run();
      expect(result.status).toBe('success');
    } finally {
      get.mockRestore();
    }
  });

  it('re-reads the notebook list before each export attempt', async () => {
    setData({ notes: [{ id: 'n1', updated_time: 1000 }], folders: [{ id: 'f-old' }] });
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const exportedWith: unknown[] = [];
    let attempt = 0;
    mockState.commandHandlers.exportFolders = async (ids, _format, target) => {
      attempt += 1;
      exportedWith.push(ids);
      if (attempt === 1) {
        // A notebook is created and another deleted while the first attempt runs.
        mockState.dataItems.folders = [{ id: 'f-new' }];
        throw new Error('database is locked');
      }
      const dir = String(target);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'n1.md'), 'hello');
      await fs.writeFile(path.join(dir, 'f-new.md'), 'folder');
    };

    const result = await run();

    expect(result.status).toBe('success');
    expect(exportedWith).toEqual([['f-old'], ['f-new']]);
    expect(result.warnings).toEqual([]);
  });
});

describe('runBackup — result timestamps', () => {
  const injected = new Date('2026-03-04T05:06:07.000Z');
  const injectedIso = injected.toISOString();
  const lastResult = () => String(mockState.values[SETTING_KEYS.lastBackupResult]);
  const lastRecord = () => JSON.parse(String(mockState.values[SETTING_KEYS.lastBackupResultJson]));

  it('uses the injected time for lastBackup and the success summary', async () => {
    await run({ now: injected });

    expect(mockState.values[SETTING_KEYS.lastBackup]).toBe(injectedIso);
    expect(lastResult()).toMatch(new RegExp(`^${injectedIso} — success`));
    expect(lastRecord().finishedAt).toBe(injectedIso);
  });

  it('uses the injected time for lastBackup and the skipped summary', async () => {
    await run();
    stubExport([{ path: 'n1.md', content: 'hello' }]);
    const second = await run({ now: injected });

    expect(second.status).toBe('skipped');
    expect(mockState.values[SETTING_KEYS.lastBackup]).toBe(injectedIso);
    expect(lastResult()).toBe(
      `Skipped (no changes) at ${injectedIso} — ${formatSeconds(second.durationMs!)}`,
    );
    expect(lastRecord().finishedAt).toBe(injectedIso);
  });

  it('uses the injected time for the failed summary', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    mockState.commandHandlers.exportFolders = async () => {
      throw new Error('boom');
    };

    await expect(run({ now: injected })).rejects.toThrow('boom');

    expect(lastResult()).toMatch(new RegExp(`^${injectedIso} — failed — .* — boom$`));
    expect(lastRecord().finishedAt).toBe(injectedIso);
  });
});

describe('runBackup — failure streak', () => {
  const lastRecord = () => JSON.parse(String(mockState.values[SETTING_KEYS.lastBackupResultJson]));
  const failExport = () => {
    mockState.commandHandlers.exportFolders = async () => {
      throw new Error('boom');
    };
  };

  it('records when a failure streak started, and keeps it across failures', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    failExport();
    const first = new Date('2026-03-04T05:06:07.000Z');
    await expect(run({ now: first })).rejects.toThrow('boom');
    const streakStart = lastRecord().failingSince;
    expect(streakStart).toBe(lastRecord().startedAt);

    await expect(run({ now: new Date('2026-03-05T05:06:07.000Z') })).rejects.toThrow('boom');
    expect(lastRecord().failingSince).toBe(streakStart);
  });

  it('starts a new streak after a success', async () => {
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    mockState.values[SETTING_KEYS.lastBackupResultJson] = JSON.stringify({
      status: 'failed',
      failingSince: '2020-01-01T00:00:00.000Z',
      error: 'old',
    });
    await run();
    expect(lastRecord().status).toBe('success');

    // Export again (instead of skipping as unchanged) so the run reaches the export.
    mockState.values[SETTING_KEYS.onlyOnChange] = false;
    failExport();
    await expect(run()).rejects.toThrow('boom');
    expect(lastRecord().failingSince).toBe(lastRecord().startedAt);
  });
});

describe('runBackup — local staging', () => {
  const LOCAL_ROOT = path.join(mockState.dataDir, LOCAL_STAGING_DIR_NAME);
  const SNAPSHOT_ROOT = path.join(BACKUP_ROOT, PROFILE);

  /** Directories `exportFolders` was asked to write into. */
  function exportTargets(): string[] {
    return mockState.executedCommands
      .filter((command) => command.name === 'exportFolders')
      .map((command) => String(command.args[2]));
  }

  /**
   * memfs reports one device for every path. Put the local staging root on
   * another one, as on a machine whose backup drive is a separate disk.
   */
  function putLocalRootOnOwnDevice(): void {
    const realStat = fs.stat.bind(fs) as (target: string) => Promise<{ dev: number }>;
    vi.spyOn(fs, 'stat').mockImplementation((async (target: string) => {
      const stats = await realStat(target);
      if (path.resolve(String(target)) === LOCAL_ROOT) stats.dev = Number(stats.dev) + 1;
      return stats;
    }) as unknown as typeof fs.stat);
  }

  beforeEach(() => {
    setSettings({ [SETTING_KEYS.stageLocally]: true, [SETTING_KEYS.onlyOnChange]: false });
    putLocalRootOnOwnDevice();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stages on the backup drive, without a warning, when both are on the same disk', async () => {
    vi.restoreAllMocks();
    const warn = vi.spyOn(logger, 'warn');

    const result = await run();

    expect(result.status).toBe('success');
    expect(result.stagedLocally).toBe(false);
    expect(path.dirname(exportTargets()[0])).toBe(SNAPSHOT_ROOT);
    expect(result.warnings).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to the backup drive, with a warning, when the local export fails', async () => {
    const writeFile = stubExportThatFailsUnder(LOCAL_ROOT);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const result = await run();

    expect(writeFile).toHaveBeenCalled();
    expect(result.status).toBe('success');
    expect(result.stagedLocally).toBe(false);
    expect(exportTargets().map((target) => path.dirname(target))).toEqual([
      LOCAL_ROOT,
      SNAPSHOT_ROOT,
    ]);
    expect(result.warnings).toEqual([expect.stringContaining('disk full')]);
    expect(await fs.readFile(path.join(result.snapshotDir!, 'n1.md'), 'utf8')).toBe('hello');
    expect(await fs.readdir(LOCAL_ROOT)).toEqual([]);
  });

  /** An export that fails with ENOSPC when written under `root`. */
  function stubExportThatFailsUnder(root: string) {
    const attempt = vi.fn();
    mockState.commandHandlers.exportFolders = async (
      _ids: unknown,
      _format: unknown,
      target: unknown,
    ) => {
      const dir = String(target);
      if (dir.startsWith(root)) {
        attempt();
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      await fs.writeFile(path.join(dir, 'n1.md'), 'hello');
    };
    return attempt;
  }

  it('exports into the plugin data directory and writes the snapshot to the backup drive', async () => {
    const result = await run();

    expect(result.status).toBe('success');
    expect(result.stagedLocally).toBe(true);
    const [target] = exportTargets();
    expect(path.dirname(target)).toBe(LOCAL_ROOT);
    expect(path.basename(target).startsWith(ACTIVE_DIR_PREFIX)).toBe(true);
    expect(await fs.readFile(path.join(result.snapshotDir!, 'n1.md'), 'utf8')).toBe('hello');
    const manifest = await readManifest(result.snapshotDir!);
    expect(manifest?.files).toEqual([{ path: 'n1.md', size: 5, sha256: sha256('hello') }]);
    // Nothing is left behind locally or on the backup drive.
    expect(await fs.readdir(LOCAL_ROOT)).toEqual([]);
    expect(await listStagingDirs(SNAPSHOT_ROOT)).toEqual([]);
  });

  it('hardlinks unchanged files and copies only changed ones from the local export', async () => {
    stubExport([
      { path: 'n1.md', content: 'hello' },
      { path: 'n2.md', content: 'v1' },
    ]);
    const first = await run();

    stubExport([
      { path: 'n1.md', content: 'hello' },
      { path: 'n2.md', content: 'v2' },
    ]);
    const copySpy = vi.spyOn(fs, 'copyFile');
    const second = await run({ now: new Date('2026-01-03T00:00:00.000Z') });

    expect(second).toMatchObject({ hardlinked: 1, unchanged: 1, stagedLocally: true });
    expect(second.changes?.modified).toEqual(['n2.md']);
    expect(copySpy.mock.calls.map(([source]) => path.basename(String(source)))).toEqual(['n2.md']);
    const [linked, original] = await Promise.all([
      fs.stat(path.join(second.snapshotDir!, 'n1.md')),
      fs.stat(path.join(first.snapshotDir!, 'n1.md')),
    ]);
    expect(linked.ino).toBe(original.ino);
    expect(await fs.readFile(path.join(second.snapshotDir!, 'n2.md'), 'utf8')).toBe('v2');
  });

  it('stages on the backup drive, with a warning, when the local folder cannot be used', async () => {
    const blocker = '/not-a-directory';
    await fs.writeFile(blocker, '');
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const result = await run({ localStagingRoot: path.join(blocker, 'staging') });

    expect(result.status).toBe('success');
    expect(result.stagedLocally).toBe(false);
    expect(path.dirname(exportTargets()[0])).toBe(SNAPSHOT_ROOT);
    expect(result.warnings).toEqual([
      expect.stringContaining('could not be staged on this computer'),
    ]);
    expect(result.message).toContain('could not be staged locally');
    expect(await fs.readFile(path.join(result.snapshotDir!, 'n1.md'), 'utf8')).toBe('hello');
  });

  it('stages on the backup drive when the local disk lacks room for the previous snapshot', async () => {
    const first = await run();
    expect(first.stagedLocally).toBe(true);

    // Room for the minimum free space everywhere, but not for another copy
    // of the vault on the local disk.
    const MIB = 1024 * 1024;
    vi.spyOn(fs, 'statfs').mockImplementation((async (target: string) => ({
      bsize: 1,
      bavail: String(target).startsWith(LOCAL_ROOT) ? 2 * MIB : 1024 * MIB,
    })) as unknown as typeof fs.statfs);
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    // The previous snapshot is 5 bytes: 1 MiB + 5 B fits, so use a minimum
    // that leaves less than the snapshot's size spare.
    const second = await run({
      now: new Date('2026-01-03T00:00:00.000Z'),
      minFreeBytes: 2 * MIB - 2,
    });

    expect(second.stagedLocally).toBe(false);
    expect(path.dirname(exportTargets()[1])).toBe(SNAPSHOT_ROOT);
  });

  it('does not stage locally when the setting is off', async () => {
    setSettings({ [SETTING_KEYS.stageLocally]: false, [SETTING_KEYS.onlyOnChange]: false });

    const result = await run();

    expect(result.stagedLocally).toBe(false);
    expect(path.dirname(exportTargets()[0])).toBe(SNAPSHOT_ROOT);
  });

  it('removes the local export when the run fails', async () => {
    vi.spyOn(fs, 'copyFile').mockRejectedValue(
      Object.assign(new Error('no space'), { code: 'ENOSPC' }),
    );
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    await expect(run()).rejects.toThrow('no space');

    expect(await fs.readdir(LOCAL_ROOT)).toEqual([]);
    expect(await listStagingDirs(SNAPSHOT_ROOT)).toEqual([]);
  });

  it('recoverBackupDirs clears local staging left by a crash, even with the setting off', async () => {
    setSettings({ [SETTING_KEYS.stageLocally]: false });
    const leftover = path.join(LOCAL_ROOT, createStagingDirName());
    await fs.mkdir(leftover, { recursive: true });
    await fs.writeFile(path.join(leftover, 'n1.md'), 'partial');
    await fs.writeFile(path.join(LOCAL_ROOT, 'unrelated.txt'), 'keep');

    await recoverBackupDirs({ backupRoot: SNAPSHOT_ROOT });

    expect(await fs.readdir(LOCAL_ROOT)).toEqual(['unrelated.txt']);
  });
});
