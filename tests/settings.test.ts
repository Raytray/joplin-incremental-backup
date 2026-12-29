import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clampRetention } from '../src/retention';
import {
  addInitializedBackupRoot,
  isKnownBackupRoot,
  buildSettings,
  getSettings,
  isSchedulerEnabled,
  nextTimeOfDayAfter,
  normalizeInterval,
  normalizeTimeOfDay,
  registerSettings,
  RETIRED_SETTING_KEYS,
  SETTING_KEYS,
  SETTING_SECTION_NAME,
  setLastBackup,
  setLastSnapshot,
  validateBackupPath,
  backupPathProblem,
  hasBackupPath,
  requireBackupPath,
  MISSING_BACKUP_PATH_MESSAGE,
} from '../src/settings';
import joplin, { mockState, resetMockJoplin } from '../src/__mocks__/joplin';
import { logger } from '../src/logger';

function registeredSettings(): Record<string, { public: boolean; value: unknown }> {
  return mockState.registeredSettings as Record<string, { public: boolean; value: unknown }>;
}

beforeEach(() => {
  resetMockJoplin();
});

describe('getSettings', () => {
  it('returns typed values from joplin.settings.value', async () => {
    mockState.values = {
      [SETTING_KEYS.backupPath]: '/tmp/backups',
      [SETTING_KEYS.backupRetention]: 3,
      [SETTING_KEYS.backupInterval]: 12,
      [SETTING_KEYS.onlyOnChange]: false,
      [SETTING_KEYS.stageLocally]: true,
      [SETTING_KEYS.minFreeSpaceMb]: 256,
      [SETTING_KEYS.excludedNotebooks]: ' Scratch, ,Work/Archive ',
      [SETTING_KEYS.backupTimeOfDay]: '2:30',
      [SETTING_KEYS.lastBackup]: '2026-01-01T00:00:00.000Z',
      [SETTING_KEYS.lastSnapshot]: '20260101T000000',
      [SETTING_KEYS.initializedBackupRoots]: '["/tmp/backups"]',
    };

    await expect(getSettings()).resolves.toEqual({
      backupPath: '/tmp/backups',
      backupRetention: 3,
      backupInterval: 12,
      backupTimeOfDay: '02:30',
      onlyOnChange: false,
      stageLocally: true,
      automaticBackupNotifications: 'problems',
      minFreeSpaceMb: 256,
      excludedNotebooks: ['Scratch', 'Work/Archive'],
      lastBackup: '2026-01-01T00:00:00.000Z',
      lastSnapshot: '20260101T000000',
      lastBackupResult: '',
      lastBackupResultJson: '',
      initializedBackupRoots: ['/tmp/backups'],
      staleWarningDays: 3,
      lastStaleWarning: '',
    });
  });

  it('reads malformed initialized backup roots as empty', async () => {
    for (const value of [undefined, '', 'not json', '{"a":1}']) {
      mockState.values = { [SETTING_KEYS.initializedBackupRoots]: value };
      expect((await getSettings()).initializedBackupRoots).toEqual([]);
    }
    mockState.values = { [SETTING_KEYS.initializedBackupRoots]: '["/a", 3, "/b"]' };
    expect((await getSettings()).initializedBackupRoots).toEqual(['/a', '/b']);
  });

  it('matches backup roots regardless of spelling', () => {
    expect(isKnownBackupRoot('/mnt/usb//joplin/', ['/mnt/usb/joplin'], 'linux')).toBe(true);
    expect(isKnownBackupRoot('/mnt/usb/./joplin', ['/mnt/usb/joplin'], 'linux')).toBe(true);
    expect(isKnownBackupRoot('/mnt/usb/Joplin', ['/mnt/usb/joplin'], 'linux')).toBe(false);
    expect(isKnownBackupRoot('e:/backups', ['E:\\Backups'], 'win32')).toBe(true);
    expect(isKnownBackupRoot('E:\\Backups\\', ['E:\\Backups'], 'win32')).toBe(true);
    expect(isKnownBackupRoot('F:\\Backups', ['E:\\Backups'], 'win32')).toBe(false);
  });

  it('records a new initialized root once, in resolved form', async () => {
    mockState.values = { [SETTING_KEYS.initializedBackupRoots]: '["/mnt/usb/joplin"]' };
    await addInitializedBackupRoot('/mnt/usb//joplin');
    expect(mockState.setValues).toEqual([]);

    await addInitializedBackupRoot('/mnt/other/./joplin');
    expect(JSON.parse(String(mockState.values[SETTING_KEYS.initializedBackupRoots]))).toEqual([
      '/mnt/usb/joplin',
      '/mnt/other/joplin',
    ]);
  });

  it('returns an empty backupPath instead of throwing when unset', async () => {
    mockState.values = { [SETTING_KEYS.backupPath]: '   ' };
    const settings = await getSettings();
    expect(settings.backupPath).toBe('');
    expect(hasBackupPath(settings)).toBe(false);
  });

  it('requireBackupPath throws a user-facing error only when unusable', () => {
    expect(() => requireBackupPath({ backupPath: '' })).toThrow(MISSING_BACKUP_PATH_MESSAGE);
    expect(() => requireBackupPath({ backupPath: 'relative' })).toThrow(/not an absolute path/);
    expect(requireBackupPath({ backupPath: '/tmp/backups' })).toBe('/tmp/backups');
  });

  it('returns a relative backupPath as-is (trimmed) instead of throwing', async () => {
    mockState.values = { [SETTING_KEYS.backupPath]: '  backups  ' };
    const settings = await getSettings();
    expect(settings.backupPath).toBe('backups');
    expect(hasBackupPath(settings)).toBe(false);
  });

  it('hasBackupPath and requireBackupPath agree on untrimmed input', () => {
    const padded = { backupPath: '  /x  ' };
    expect(hasBackupPath(padded)).toBe(false);
    expect(() => requireBackupPath(padded)).toThrow();
  });

  it('clamps retention to at least 1 and defaults on invalid input', async () => {
    mockState.values = {
      [SETTING_KEYS.backupPath]: '/tmp/backups',
      [SETTING_KEYS.backupRetention]: 0,
    };

    const settings = await getSettings();
    expect(settings.backupRetention).toBe(1);
    expect(clampRetention('not-a-number')).toBe(5);
  });
});

describe('scheduler interval', () => {
  it('is disabled when backupInterval is 0', () => {
    expect(isSchedulerEnabled(0)).toBe(false);
    expect(isSchedulerEnabled({ backupInterval: 0 })).toBe(false);
  });

  it('is enabled for a positive interval', () => {
    expect(isSchedulerEnabled(24)).toBe(true);
    expect(isSchedulerEnabled({ backupInterval: 1 })).toBe(true);
  });

  it('normalizes negative/invalid intervals', () => {
    expect(normalizeInterval(-5)).toBe(24);
    expect(normalizeInterval('nope')).toBe(24);
    expect(normalizeInterval(6)).toBe(6);
  });
});

describe('validateBackupPath', () => {
  it('throws the missing-directory message on an empty path', () => {
    expect(() => validateBackupPath('', 'linux')).toThrow(MISSING_BACKUP_PATH_MESSAGE);
  });

  it('rejects relative and untrimmed paths', () => {
    expect(() => validateBackupPath('backups', 'linux')).toThrow(/not an absolute path/);
    expect(() => validateBackupPath('./backups', 'linux')).toThrow(/not an absolute path/);
    expect(() => validateBackupPath('C:backups', 'win32')).toThrow(/not an absolute path/);
    expect(() => validateBackupPath('   ', 'linux')).toThrow(/not an absolute path/);
    expect(() => validateBackupPath(' /x ', 'linux')).toThrow(/not an absolute path/);
  });

  it('accepts absolute paths for the platform', () => {
    expect(backupPathProblem('/srv/backups', 'linux')).toBeNull();
    expect(backupPathProblem('D:\\backups', 'win32')).toBeNull();
    expect(backupPathProblem('\\\\server\\share\\backups', 'win32')).toBeNull();
  });

  it('warns on long Windows paths', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    validateBackupPath(`C:\\${'a'.repeat(200)}`, 'win32');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/Windows/);
    warn.mockRestore();
  });

  it('does not warn for short Windows paths or on other platforms', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    validateBackupPath('C:\\backups', 'win32');
    validateBackupPath('/this/is/a/very/long/path/'.concat('a'.repeat(200)), 'linux');

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('registerSettings', () => {
  it('registers the section and all settings with correct visibility', async () => {
    await registerSettings();

    expect(mockState.registeredSection?.name).toBe(SETTING_SECTION_NAME);

    const settings = registeredSettings();
    expect(settings[SETTING_KEYS.backupPath].public).toBe(true);
    expect(settings[SETTING_KEYS.backupRetention].public).toBe(true);
    expect(settings[SETTING_KEYS.backupInterval].public).toBe(true);
    expect(settings[SETTING_KEYS.onlyOnChange].public).toBe(true);
    expect(settings[SETTING_KEYS.stageLocally].public).toBe(true);
    expect(settings[SETTING_KEYS.lastBackup].public).toBe(false);
    expect(settings[SETTING_KEYS.lastSnapshot].public).toBe(false);
    expect(settings[SETTING_KEYS.lastBackupResult].public).toBe(false);
  });

  it('registers retired keys as hidden and clears values left by older versions', async () => {
    mockState.values.lastBackupSummary = 'old summary';
    mockState.values.lastBackupDetails = '{"old":true}';

    await registerSettings();

    const settings = registeredSettings();
    for (const key of RETIRED_SETTING_KEYS) {
      expect(settings[key].public).toBe(false);
    }
    expect(mockState.values.lastBackupSummary).toBe('');
    expect(mockState.values.lastBackupDetails).toBe('');
    // Keys with nothing stored are left alone.
    expect(mockState.setValues.map((entry) => entry.key).sort()).toEqual([
      'lastBackupDetails',
      'lastBackupSummary',
    ]);
  });

  it('does not fail startup when a retired setting cannot be cleared', async () => {
    mockState.values.lastRunResult = 'old';
    const setValue = vi
      .spyOn(joplin.settings, 'setValue')
      .mockRejectedValue(new Error('settings unavailable'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      await expect(registerSettings()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('lastRunResult'),
        expect.any(Error),
      );
    } finally {
      setValue.mockRestore();
      warn.mockRestore();
    }
  });

  it('buildSettings exposes the documented defaults', () => {
    const settings = buildSettings();
    expect(settings[SETTING_KEYS.backupPath].value).toBe('');
    expect(settings[SETTING_KEYS.backupRetention].value).toBe(5);
    expect(settings[SETTING_KEYS.backupInterval].value).toBe(24);
    expect(settings[SETTING_KEYS.onlyOnChange].value).toBe(true);
    expect(settings[SETTING_KEYS.stageLocally].value).toBe(false);
    expect(settings[SETTING_KEYS.minFreeSpaceMb].value).toBe(1024);
  });

  it('normalizes minFreeSpaceMb, falling back to 1024 for unusable values', async () => {
    for (const [stored, expected] of [
      [undefined, 1024],
      ['', 1024],
      ['abc', 1024],
      [-5, 1024],
      [0, 0],
      [512.9, 512],
      ['300', 300],
      [Number.MAX_SAFE_INTEGER, 1024 * 1024],
    ] as const) {
      mockState.values = { [SETTING_KEYS.minFreeSpaceMb]: stored };
      expect((await getSettings()).minFreeSpaceMb, String(stored)).toBe(expected);
    }
  });

  it('reads local staging as off unless it is explicitly on', async () => {
    for (const [stored, expected] of [
      [undefined, false],
      ['true', false],
      [true, true],
    ] as const) {
      mockState.values = { [SETTING_KEYS.stageLocally]: stored };
      expect((await getSettings()).stageLocally).toBe(expected);
    }
  });
});

describe('time of day', () => {
  it('normalizes valid values and rejects the rest', () => {
    expect(normalizeTimeOfDay('02:00')).toBe('02:00');
    expect(normalizeTimeOfDay(' 2:05 ')).toBe('02:05');
    expect(normalizeTimeOfDay('23:59')).toBe('23:59');
    for (const bad of ['', '24:00', '12:60', '2am', '12', '12:5', undefined, 5]) {
      expect(normalizeTimeOfDay(bad), String(bad)).toBe('');
    }
  });

  it('finds the first matching local time strictly after a moment', () => {
    const at = (h: number, m: number, day: number) => new Date(2026, 5, day, h, m).getTime();
    expect(nextTimeOfDayAfter(at(1, 0, 10), '02:00')).toBe(at(2, 0, 10));
    expect(nextTimeOfDayAfter(at(2, 0, 10), '02:00')).toBe(at(2, 0, 11));
    expect(nextTimeOfDayAfter(at(23, 0, 10), '02:00')).toBe(at(2, 0, 11));
  });

  it('warns when a configured time cannot be used', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    mockState.values = { [SETTING_KEYS.backupTimeOfDay]: '2pm' };
    expect((await getSettings()).backupTimeOfDay).toBe('');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('2pm'));
    warn.mockRestore();
  });

  it('is registered as a public text setting that is empty by default', () => {
    const item = buildSettings()[SETTING_KEYS.backupTimeOfDay];
    expect(item.value).toBe('');
    expect(item.public).toBe(true);
  });
});

describe('hidden state setters', () => {
  it('persists the last backup and snapshot values', async () => {
    await setLastBackup('2026-01-01T00:00:00.000Z');
    await setLastSnapshot('20260101T000000');

    expect(mockState.values[SETTING_KEYS.lastBackup]).toBe('2026-01-01T00:00:00.000Z');
    expect(mockState.values[SETTING_KEYS.lastSnapshot]).toBe('20260101T000000');
  });
});
