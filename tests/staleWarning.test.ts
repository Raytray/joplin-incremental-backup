import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastType } from '../api/types';
import joplin, { mockState, resetMockJoplin } from '../src/__mocks__/joplin';
import {
  DEFAULT_STALE_WARNING_DAYS,
  normalizeStaleWarningDays,
  SETTING_KEYS,
} from '../src/settings';
import {
  STALE_WARNING_REPEAT_MS,
  staleBackupWarning,
  staleThresholdMs,
  warnIfBackupsStale,
} from '../src/staleWarning';
import type { StaleCheckInput } from '../src/staleWarning';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-03-10T12:00:00.000Z');

function failedRecord(error = 'drive missing', failingSince?: string): string {
  return JSON.stringify({
    status: 'failed',
    startedAt: new Date(NOW - 1000).toISOString(),
    finishedAt: new Date(NOW).toISOString(),
    durationMs: 1000,
    error,
    ...(failingSince ? { failingSince } : {}),
  });
}

function input(overrides: Partial<StaleCheckInput> = {}): StaleCheckInput {
  return {
    now: NOW,
    intervalMs: 24 * HOUR,
    warningDays: DEFAULT_STALE_WARNING_DAYS,
    lastBackup: new Date(NOW - 4 * DAY).toISOString(),
    lastBackupResultJson: failedRecord(),
    lastStaleWarning: '',
    ...overrides,
  };
}

describe('staleThresholdMs', () => {
  it('is the larger of the configured days and three intervals', () => {
    expect(staleThresholdMs(3, 24 * HOUR)).toBe(3 * DAY);
    expect(staleThresholdMs(3, 1 * HOUR)).toBe(3 * DAY);
    expect(staleThresholdMs(3, 7 * DAY)).toBe(21 * DAY);
    expect(staleThresholdMs(30, 24 * HOUR)).toBe(30 * DAY);
  });

  it('is null (off) for 0 days or when automatic backups are disabled', () => {
    expect(staleThresholdMs(0, 24 * HOUR)).toBeNull();
    expect(staleThresholdMs(3, 0)).toBeNull();
  });
});

describe('staleBackupWarning', () => {
  it('warns when backups keep failing and the last success is older than the threshold', () => {
    const message = staleBackupWarning(input());
    // Short enough for a toast: the error itself is left to "Show last backup result".
    expect(message).toBe(
      'No backup has succeeded for 4 days. See Tools > Incremental Backup > Show last backup result.',
    );
  });

  it('does not warn before the threshold', () => {
    expect(
      staleBackupWarning(input({ lastBackup: new Date(NOW - 2 * DAY).toISOString() })),
    ).toBeNull();
  });

  it('does not warn when the last run did not fail', () => {
    const success = JSON.stringify({ status: 'success', changes: {}, warnings: [] });
    expect(staleBackupWarning(input({ lastBackupResultJson: success }))).toBeNull();
    expect(staleBackupWarning(input({ lastBackupResultJson: '' }))).toBeNull();
    expect(staleBackupWarning(input({ lastBackupResultJson: 'not json' }))).toBeNull();
  });

  it('warns at most once per repeat period', () => {
    const recent = new Date(NOW - STALE_WARNING_REPEAT_MS + HOUR).toISOString();
    expect(staleBackupWarning(input({ lastStaleWarning: recent }))).toBeNull();
    const old = new Date(NOW - STALE_WARNING_REPEAT_MS).toISOString();
    expect(staleBackupWarning(input({ lastStaleWarning: old }))).not.toBeNull();
  });

  it('measures from the start of the failure streak when no backup ever succeeded', () => {
    const since = new Date(NOW - 5 * DAY).toISOString();
    const message = staleBackupWarning(
      input({ lastBackup: '', lastBackupResultJson: failedRecord('boom', since) }),
    );
    expect(message).toBe(
      'No backup has ever succeeded; the first failure was 5 days ago. See Tools > Incremental Backup > Show last backup result.',
    );

    expect(
      staleBackupWarning(
        input({
          lastBackup: '',
          lastBackupResultJson: failedRecord('boom', new Date(NOW - DAY).toISOString()),
        }),
      ),
    ).toBeNull();
  });

  it('says "1 day", not "1 days"', () => {
    const lastBackup = new Date(NOW - 30 * HOUR).toISOString();
    const message = staleBackupWarning(input({ warningDays: 1, intervalMs: HOUR, lastBackup }));
    expect(message).toContain('for 1 day.');
  });

  it('waits for a second failure, counted from the record so it survives restarts', () => {
    const startedAt = new Date(NOW - 1000).toISOString();
    const first = input({ lastBackupResultJson: failedRecord('boom', startedAt) });
    expect(staleBackupWarning(first)).toBeNull();
    const earlier = new Date(NOW - HOUR).toISOString();
    const second = input({ lastBackupResultJson: failedRecord('boom', earlier) });
    expect(staleBackupWarning(second)).not.toBeNull();
  });

  it('keeps the default for a blank threshold instead of turning the warning off', () => {
    expect(normalizeStaleWarningDays('')).toBe(DEFAULT_STALE_WARNING_DAYS);
    expect(normalizeStaleWarningDays(null)).toBe(DEFAULT_STALE_WARNING_DAYS);
    expect(normalizeStaleWarningDays(0)).toBe(0);
  });

  it('does not warn without any reference time', () => {
    expect(staleBackupWarning(input({ lastBackup: '' }))).toBeNull();
  });

  it('does not warn about a lastBackup in the future', () => {
    expect(
      staleBackupWarning(input({ lastBackup: new Date(NOW + 10 * DAY).toISOString() })),
    ).toBeNull();
  });

  it('is off when the threshold is off', () => {
    expect(staleBackupWarning(input({ warningDays: 0 }))).toBeNull();
    expect(staleBackupWarning(input({ intervalMs: 0 }))).toBeNull();
  });
});

describe('warnIfBackupsStale', () => {
  beforeEach(() => {
    resetMockJoplin();
    mockState.values = {
      [SETTING_KEYS.backupPath]: '/backups',
      [SETTING_KEYS.staleWarningDays]: 3,
      [SETTING_KEYS.lastBackup]: new Date(NOW - 4 * DAY).toISOString(),
      [SETTING_KEYS.lastBackupResultJson]: failedRecord(),
    };
  });

  it('shows an error toast and records when it warned', async () => {
    await warnIfBackupsStale(DAY, NOW);

    expect(mockState.showToastCalls).toHaveLength(1);
    expect(mockState.showToastCalls[0]).toMatchObject({ type: ToastType.Error });
    expect(mockState.showToastCalls[0].message).toContain('No backup has succeeded');
    expect(mockState.values[SETTING_KEYS.lastStaleWarning]).toBe(new Date(NOW).toISOString());
  });

  it('shows even when notifications for automatic backups are off', async () => {
    mockState.values[SETTING_KEYS.automaticBackupNotifications] = 'none';
    await warnIfBackupsStale(DAY, NOW);
    expect(mockState.showToastCalls).toHaveLength(1);
  });

  it('does not count a warning that could not be shown', async () => {
    vi.spyOn(joplin.views.dialogs, 'showToast').mockRejectedValueOnce(new Error('no window'));
    await expect(warnIfBackupsStale(DAY, NOW)).rejects.toThrow('no window');
    expect(mockState.values[SETTING_KEYS.lastStaleWarning]).toBeUndefined();
  });

  it('does not warn twice within the repeat period', async () => {
    await warnIfBackupsStale(DAY, NOW);
    await warnIfBackupsStale(DAY, NOW + HOUR);
    expect(mockState.showToastCalls).toHaveLength(1);
    await warnIfBackupsStale(DAY, NOW + STALE_WARNING_REPEAT_MS);
    expect(mockState.showToastCalls).toHaveLength(2);
  });

  it('does nothing when backups are not stale', async () => {
    mockState.values[SETTING_KEYS.lastBackup] = new Date(NOW - DAY).toISOString();
    await warnIfBackupsStale(DAY, NOW);
    expect(mockState.showToastCalls).toHaveLength(0);
    expect(mockState.values[SETTING_KEYS.lastStaleWarning]).toBeUndefined();
  });
});
