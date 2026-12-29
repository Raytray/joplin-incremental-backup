import joplin from 'api';
import { ToastType } from 'api/types';
import { logger } from './logger';
import { parseRecord } from './result';
import { getSettings, parseLastBackup, setLastStaleWarning } from './settings';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The warning never fires sooner than this many backup intervals. */
export const STALE_WARNING_MIN_INTERVALS = 3;

/** The warning is shown at most once per this period. */
export const STALE_WARNING_REPEAT_MS = DAY_MS;

/** How long the warning toast stays up. */
const STALE_WARNING_TOAST_MS = 30 * 1000;

/**
 * Age of the last success at which to warn: the larger of `warningDays` and
 * `STALE_WARNING_MIN_INTERVALS` intervals, so a weekly schedule is not
 * flagged after three days. `null` when the warning is off (0 days, or no
 * automatic backups to fail).
 */
export function staleThresholdMs(warningDays: number, intervalMs: number): number | null {
  if (!(warningDays > 0) || !(intervalMs > 0)) return null;
  return Math.max(warningDays * DAY_MS, STALE_WARNING_MIN_INTERVALS * intervalMs);
}

export interface StaleCheckInput {
  /** Current time, in ms since the epoch. */
  now: number;
  /** Interval of automatic backups, in ms (0 = disabled). */
  intervalMs: number;
  warningDays: number;
  /** Persisted time of the last successful (or skipped-unchanged) backup. */
  lastBackup: string;
  /** Record of the most recent run (`lastBackupResultJson`). */
  lastBackupResultJson: string;
  /** When the warning was last shown (ISO time), or ''. */
  lastStaleWarning: string;
}

/** `ms` as whole days, e.g. "1 day" or "4 days". */
function formatDays(ms: number): string {
  const days = Math.floor(ms / DAY_MS);
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

/**
 * The warning to show, or `null`. Warns only while the latest run failed,
 * when the last success (or, if there never was one, the start of the
 * failure streak) is older than the threshold, and not within
 * `STALE_WARNING_REPEAT_MS` of the previous warning.
 */
export function staleBackupWarning(input: StaleCheckInput): string | null {
  const threshold = staleThresholdMs(input.warningDays, input.intervalMs);
  if (threshold === null) return null;

  const record = parseRecord(input.lastBackupResultJson);
  if (record?.status !== 'failed') return null;
  // The first failure of a streak toasts itself and may well be transient.
  if (typeof record.failingSince === 'string' && record.failingSince === record.startedAt) {
    return null;
  }

  // A warning time in the future (the clock went back) does not hold the next one off.
  const sinceWarning = input.now - (parseLastBackup(input.lastStaleWarning) ?? -Infinity);
  if (sinceWarning >= 0 && sinceWarning < STALE_WARNING_REPEAT_MS) return null;

  const lastSuccess = parseLastBackup(input.lastBackup);
  const failingSince =
    typeof record.failingSince === 'string' ? parseLastBackup(record.failingSince) : null;
  const since = lastSuccess ?? failingSince;
  if (since === null) return null;

  const age = input.now - since;
  if (age < threshold) return null;

  const error = typeof record.error === 'string' && record.error ? record.error : 'unknown error';
  const opening =
    lastSuccess !== null
      ? `No backup has succeeded for ${formatDays(age)} (last success: ${new Date(lastSuccess).toLocaleString()}).`
      : `No backup has ever succeeded; the first failure was ${formatDays(age)} ago.`;
  const sentence = /[.!?]$/.test(error) ? error : `${error}.`;
  return `${opening} Last error: ${sentence} See Tools > Incremental Backup > Show last backup result.`;
}

/**
 * Show the stale-backup warning if it is due, and remember when it was
 * shown. Called by the scheduler after a failed run: those retries run
 * quietly, so without this a backup that stays broken goes unnoticed.
 */
export async function warnIfBackupsStale(intervalMs: number, now: number): Promise<void> {
  const settings = await getSettings();
  const message = staleBackupWarning({
    now,
    intervalMs,
    warningDays: settings.staleWarningDays,
    lastBackup: settings.lastBackup,
    lastBackupResultJson: settings.lastBackupResultJson ?? '',
    lastStaleWarning: settings.lastStaleWarning,
  });
  if (message === null) return;

  logger.warn(message);
  await joplin.views.dialogs.showToast({
    message,
    type: ToastType.Error,
    duration: STALE_WARNING_TOAST_MS,
  });
  // Only once it is up: a warning that could not be shown is due again.
  await setLastStaleWarning(new Date(now).toISOString());
}
