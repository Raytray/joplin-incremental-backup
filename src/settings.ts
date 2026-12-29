import path from 'path';
import joplin from 'api';
import { SettingItemSubType, SettingItemType } from 'api/types';
import type { SettingItem, SettingSection } from 'api/types';
import { logger } from './logger';
import { clampRetention, DEFAULT_RETENTION, MIN_RETENTION } from './retention';
import { DEFAULT_MIN_FREE_BYTES } from './platform';
import { resolveBackupRoot } from './snapshots';

export const SETTING_SECTION_NAME = 'incrementalBackup';

export const SETTING_KEYS = {
  backupPath: 'backupPath',
  backupRetention: 'backupRetention',
  backupInterval: 'backupInterval',
  backupTimeOfDay: 'backupTimeOfDay',
  onlyOnChange: 'onlyOnChange',
  stageLocally: 'stageLocally',
  automaticBackupNotifications: 'automaticBackupNotifications',
  staleWarningDays: 'staleWarningDays',
  minFreeSpaceMb: 'minFreeSpaceMb',
  excludedNotebooks: 'excludedNotebooks',
  lastBackup: 'lastBackup',
  lastSnapshot: 'lastSnapshot',
  // Human-readable summary of the most recent backup run, shown by
  // Tools > Show last backup result (not in Options).
  lastBackupResult: 'lastBackupResult',
  lastBackupResultJson: 'lastBackupResultJson',
  // JSON array of backup directories this plugin has set up (and marked).
  initializedBackupRoots: 'initializedBackupRoots',
  // When the "no backup has succeeded" warning was last shown (ISO time).
  lastStaleWarning: 'lastStaleWarning',
} as const;

export const DEFAULT_INTERVAL_HOURS = 24;
/** Default for "Warn when no backup has succeeded for (days)". */
export const DEFAULT_STALE_WARNING_DAYS = 3;
const MAX_STALE_WARNING_DAYS = 365;

/**
 * Which toasts an automatic backup shows:
 * - `all`: started, completed, skipped and failed.
 * - `problems`: only failures and backups that completed with warnings.
 * - `none`: no toasts (failures are still logged and recorded). The stale-backup
 *   warning ignores this setting (see `warnIfBackupsStale`).
 * Manual backups always show all of them.
 */
export type NotificationLevel = 'all' | 'problems' | 'none';
export const DEFAULT_NOTIFICATION_LEVEL: NotificationLevel = 'problems';
const NOTIFICATION_LEVEL_LABELS: Record<NotificationLevel, string> = {
  all: 'All',
  problems: 'Failures and warnings only',
  none: 'None',
};
export const BYTES_PER_MIB = 1024 * 1024;
/** Default for `minFreeSpaceMb`: the same threshold as `DEFAULT_MIN_FREE_BYTES`. */
export const DEFAULT_MIN_FREE_SPACE_MB = DEFAULT_MIN_FREE_BYTES / BYTES_PER_MIB;
export const MAX_MIN_FREE_SPACE_MB = 1024 * 1024; // 1 TiB

const WIN32_MAX_SAFE_PATH_LENGTH = 180;

export interface Settings {
  backupPath: string;
  backupRetention: number;
  backupInterval: number;
  /**
   * Local time (`HH:MM`) after which the daily automatic backup runs, or `''` to
   * back up every `backupInterval` hours instead.
   */
  backupTimeOfDay: string;
  onlyOnChange: boolean;
  /** Export to a local folder first and write only new or changed files to the backup directory. */
  stageLocally: boolean;
  /** Toasts for automatic backups (manual ones show them all). */
  automaticBackupNotifications: NotificationLevel;
  /** Days without a successful backup before warning; 0 turns the warning off. */
  staleWarningDays: number;
  /** Backups are refused when the backup drive has less than this much free space (MiB). */
  minFreeSpaceMb: number;
  /** Notebook titles or `Parent/Child` paths left out of backups, with their sub-notebooks. */
  excludedNotebooks: string[];
  lastBackup: string;
  lastSnapshot: string;
  lastBackupResult?: string;
  lastBackupResultJson?: string;
  /** Backup directories this plugin has set up before (see `prepareBackupRoot`). */
  initializedBackupRoots: string[];
  /** When the stale-backup warning was last shown (ISO time), or ''. */
  lastStaleWarning: string;
}

export function buildSettings(): Record<string, SettingItem> {
  return {
    [SETTING_KEYS.backupPath]: {
      value: '',
      type: SettingItemType.String,
      subType: SettingItemSubType.DirectoryPath,
      public: true,
      section: SETTING_SECTION_NAME,
      label: 'Backup directory',
      description: 'Absolute path where snapshots are stored.',
    },
    [SETTING_KEYS.backupRetention]: {
      value: DEFAULT_RETENTION,
      type: SettingItemType.Int,
      public: true,
      section: SETTING_SECTION_NAME,
      label: 'Snapshots to keep',
      description: 'Older snapshots are pruned after each successful backup (minimum 1).',
      minimum: MIN_RETENTION,
      maximum: 365,
      step: 1,
    },
    [SETTING_KEYS.backupInterval]: {
      value: DEFAULT_INTERVAL_HOURS,
      type: SettingItemType.Int,
      public: true,
      section: SETTING_SECTION_NAME,
      label: 'Auto-backup interval (hours)',
      description: 'Set to 0 to disable automatic backups.',
      minimum: 0,
      maximum: 8760,
      step: 1,
    },
    [SETTING_KEYS.backupTimeOfDay]: {
      value: '',
      type: SettingItemType.String,
      public: true,
      advanced: true,
      section: SETTING_SECTION_NAME,
      label: 'Auto-backup time of day (HH:MM)',
      description:
        'Optional, 24-hour local time such as 02:00. When set, automatic backups run once a ' +
        'day, at the first opportunity after that time (including when Joplin was closed at ' +
        'that time), instead of every N hours. The interval above must still be above 0.',
    },
    [SETTING_KEYS.onlyOnChange]: {
      value: true,
      type: SettingItemType.Bool,
      public: true,
      section: SETTING_SECTION_NAME,
      label: 'Only back up when something changed',
      description: 'Skip creating a snapshot when the data fingerprint is unchanged.',
    },
    [SETTING_KEYS.stageLocally]: {
      value: false,
      type: SettingItemType.Bool,
      public: true,
      advanced: true,
      section: SETTING_SECTION_NAME,
      label: 'Stage the export on this computer',
      description:
        'Export into a temporary folder in the Joplin profile first, then write only new or ' +
        'changed files to the backup directory. Saves time and wear on slow or flash backup ' +
        'drives, but needs free local space about the size of the vault. If the local folder ' +
        'cannot be used, the backup is staged on the backup drive as usual.',
    },
    [SETTING_KEYS.automaticBackupNotifications]: {
      value: DEFAULT_NOTIFICATION_LEVEL,
      type: SettingItemType.String,
      isEnum: true,
      options: NOTIFICATION_LEVEL_LABELS,
      public: true,
      section: SETTING_SECTION_NAME,
      label: 'Notifications for automatic backups',
      description:
        'Which notifications automatic backups show. Failures are always logged and shown by ' +
        'Tools > Incremental Backup > Show last backup result. Manual backups always notify, and the ' +
        'warning that no backup has succeeded for too long has its own setting.',
    },
    [SETTING_KEYS.staleWarningDays]: {
      value: DEFAULT_STALE_WARNING_DAYS,
      type: SettingItemType.Int,
      public: true,
      section: SETTING_SECTION_NAME,
      label: 'Warn when no backup has succeeded for (days)',
      description:
        'While automatic backups keep failing, show a warning at most once a day once the last ' +
        'successful backup is this old. Never sooner than three backup intervals. Set to 0 to ' +
        'turn the warning off.',
      minimum: 0,
      maximum: MAX_STALE_WARNING_DAYS,
      step: 1,
    },
    [SETTING_KEYS.minFreeSpaceMb]: {
      value: DEFAULT_MIN_FREE_SPACE_MB,
      type: SettingItemType.Int,
      public: true,
      advanced: true,
      section: SETTING_SECTION_NAME,
      label: 'Minimum free space on the backup drive (MB)',
      description:
        'A backup is refused when the backup drive has less free space than this. Lower it for ' +
        'small drives, raise it for large vaults. Set to 0 to turn the check off.',
      minimum: 0,
      maximum: MAX_MIN_FREE_SPACE_MB,
      step: 64,
    },
    [SETTING_KEYS.excludedNotebooks]: {
      value: '',
      type: SettingItemType.String,
      public: true,
      advanced: true,
      section: SETTING_SECTION_NAME,
      label: 'Notebooks to leave out of backups',
      description:
        'Comma-separated notebook names, such as "Scratch, Web Clips". Use Parent/Child to ' +
        'name a sub-notebook. Names are not case-sensitive, and sub-notebooks are left out ' +
        'too. Notes in these notebooks are not backed up, and changes to them do not trigger ' +
        'a backup. Attachments are still only exported when a backed-up note uses them.',
    },
    [SETTING_KEYS.lastBackup]: {
      value: '',
      type: SettingItemType.String,
      public: false,
      section: SETTING_SECTION_NAME,
      label: 'Last backup',
    },
    [SETTING_KEYS.lastSnapshot]: {
      value: '',
      type: SettingItemType.String,
      public: false,
      section: SETTING_SECTION_NAME,
      label: 'Last snapshot',
    },
    [SETTING_KEYS.lastBackupResult]: {
      value: '',
      type: SettingItemType.String,
      // Shown by Tools > Show last backup result, not as an editable field.
      public: false,
      section: SETTING_SECTION_NAME,
      label: 'Last backup result',
      description: 'Summary of the most recent backup run (start/finish/duration/changes).',
    },
    [SETTING_KEYS.lastBackupResultJson]: {
      value: '',
      type: SettingItemType.String,
      public: false,
      section: SETTING_SECTION_NAME,
      label: 'Last backup result (JSON)',
    },
    [SETTING_KEYS.initializedBackupRoots]: {
      value: '[]',
      type: SettingItemType.String,
      public: false,
      section: SETTING_SECTION_NAME,
      label: 'Initialized backup directories',
    },
    [SETTING_KEYS.lastStaleWarning]: {
      value: '',
      type: SettingItemType.String,
      public: false,
      section: SETTING_SECTION_NAME,
      label: 'Last stale-backup warning',
    },
  };
}

/**
 * Keys written by earlier versions that nothing reads any more. Joplin rejects
 * `setValue` on an unregistered key, so they are registered as hidden
 * placeholders purely so `clearRetiredSettings` can wipe values left in
 * existing profiles. Safe to drop once old installs have upgraded.
 */
export const RETIRED_SETTING_KEYS = [
  'lastRunResult',
  'lastBackupSummary',
  'lastBackupDetails',
  'lastBackupRun',
  'lastBackupRunResult',
] as const;

export function buildRetiredSettings(): Record<string, SettingItem> {
  const items: Record<string, SettingItem> = {};
  for (const key of RETIRED_SETTING_KEYS) {
    items[key] = {
      value: '',
      type: SettingItemType.String,
      public: false,
      section: SETTING_SECTION_NAME,
      label: `Retired (${key})`,
    };
  }
  return items;
}

/** Clear values stored under retired keys. Never fails startup. */
export async function clearRetiredSettings(): Promise<void> {
  for (const key of RETIRED_SETTING_KEYS) {
    try {
      const value = await joplin.settings.value(key);
      if (value !== undefined && value !== null && value !== '') {
        await joplin.settings.setValue(key, '');
      }
    } catch (error) {
      logger.warn(`Could not clear retired setting "${key}".`, error);
    }
  }
}

export async function registerSettings(): Promise<void> {
  const section: SettingSection = {
    name: SETTING_SECTION_NAME,
    label: 'Incremental Backup',
    iconName: 'fas fa-archive',
    description:
      'Deduplicated incremental snapshots using the native Raw export format. Unlock your profile (and let items finish decrypting) before backing up: Joplin skips still-encrypted items in the export.',
  };

  await joplin.settings.registerSection(SETTING_SECTION_NAME, section);
  await joplin.settings.registerSettings({ ...buildSettings(), ...buildRetiredSettings() });
  await clearRetiredSettings();
}

/** A stored notification level, or the default for anything unknown. */
export function normalizeNotificationLevel(value: unknown): NotificationLevel {
  return typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(NOTIFICATION_LEVEL_LABELS, value)
    ? (value as NotificationLevel)
    : DEFAULT_NOTIFICATION_LEVEL;
}

/**
 * A whole number from 0 to `max`; anything unusable, including a blank value
 * (which `Number` would read as 0, the "off" value), gives `fallback`.
 */
function wholeNumberSetting(value: unknown, fallback: number, max: number): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (value === '' || value === null || !Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

/** Days for the stale-backup warning. */
export function normalizeStaleWarningDays(value: unknown): number {
  return wholeNumberSetting(value, DEFAULT_STALE_WARNING_DAYS, MAX_STALE_WARNING_DAYS);
}

export function normalizeInterval(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_INTERVAL_HOURS;
  return Math.floor(parsed);
}

/** Parse `HH:MM` (24-hour, leading zero optional); `null` for anything else. */
export function parseTimeOfDay(value: unknown): { hours: number; minutes: number } | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

/** Canonical `HH:MM`, or `''` when unset or invalid (then the interval applies). */
export function normalizeTimeOfDay(value: unknown): string {
  const parsed = parseTimeOfDay(value);
  if (!parsed) return '';
  return `${String(parsed.hours).padStart(2, '0')}:${String(parsed.minutes).padStart(2, '0')}`;
}

/**
 * The first local `HH:MM` strictly after `afterMs`, in ms since the epoch.
 * Built from calendar fields, so it stays on the wall-clock time across DST.
 */
export function nextTimeOfDayAfter(afterMs: number, timeOfDay: string): number {
  const parsed = parseTimeOfDay(timeOfDay);
  if (!parsed) throw new Error(`Invalid time of day "${timeOfDay}".`);
  const candidate = new Date(afterMs);
  candidate.setHours(parsed.hours, parsed.minutes, 0, 0);
  if (candidate.getTime() <= afterMs) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(parsed.hours, parsed.minutes, 0, 0);
  }
  return candidate.getTime();
}

/** Split the `excludedNotebooks` setting into trimmed, non-empty entries. */
export function parseExcludedNotebooks(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
}

function readTimeOfDay(value: unknown): string {
  const normalized = normalizeTimeOfDay(value);
  if (!normalized && typeof value === 'string' && value.trim() !== '') {
    logger.warn(`Ignoring auto-backup time "${value}": use 24-hour HH:MM, such as 02:00.`);
  }
  return normalized;
}

/** Clamp a `minFreeSpaceMb` value; anything unusable falls back to the default. */
export function normalizeMinFreeSpaceMb(value: unknown): number {
  return wholeNumberSetting(value, DEFAULT_MIN_FREE_SPACE_MB, MAX_MIN_FREE_SPACE_MB);
}

export const MISSING_BACKUP_PATH_MESSAGE =
  'No backup directory is set. Choose one in Tools > Options > Incremental Backup.';

function isAbsoluteFor(platform: NodeJS.Platform, backupPath: string): boolean {
  return platform === 'win32'
    ? path.win32.isAbsolute(backupPath)
    : path.posix.isAbsolute(backupPath);
}

/**
 * Why `backupPath` cannot be used as a backup directory, or `null` when it
 * can. This is the single definition of a usable path: it must be set and
 * absolute (a relative path would resolve against Joplin's working
 * directory). Paths are expected to be trimmed already — `getSettings` does
 * that — so surrounding whitespace counts as unusable here.
 */
export function backupPathProblem(
  backupPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!backupPath) return MISSING_BACKUP_PATH_MESSAGE;
  if (backupPath !== backupPath.trim() || !isAbsoluteFor(platform, backupPath)) {
    return (
      `Backup directory "${backupPath}" is not an absolute path. ` +
      'Choose a full path in Tools > Options > Incremental Backup.'
    );
  }
  return null;
}

/** Throw a user-facing error when `backupPath` is unusable; warn on long Windows paths. */
export function validateBackupPath(
  backupPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const problem = backupPathProblem(backupPath, platform);
  if (problem) throw new Error(problem);

  if (platform === 'win32' && backupPath.length > WIN32_MAX_SAFE_PATH_LENGTH) {
    logger.warn(
      `Backup path is ${backupPath.length} characters long; Windows may fail to create long paths (safe limit ~${WIN32_MAX_SAFE_PATH_LENGTH}).`,
    );
  }
}

/** True when a usable backup directory is configured. */
export function hasBackupPath(settings: Pick<Settings, 'backupPath'>): boolean {
  return backupPathProblem(settings.backupPath) === null;
}

/** Return the configured backup directory, or throw a user-facing error when it is unusable. */
export function requireBackupPath(settings: Pick<Settings, 'backupPath'>): string {
  validateBackupPath(settings.backupPath);
  return settings.backupPath;
}

export async function getSettings(): Promise<Settings> {
  const values = await joplin.settings.values(Object.values(SETTING_KEYS));

  const rawBackupPath = values[SETTING_KEYS.backupPath];
  // The only place the path is normalized. An unset or invalid path is a
  // normal state (e.g. a fresh install), not an error here: callers that need
  // a directory check it with `requireBackupPath`.
  const backupPath = typeof rawBackupPath === 'string' ? rawBackupPath.trim() : '';

  return {
    backupPath,
    backupRetention: clampRetention(values[SETTING_KEYS.backupRetention]),
    backupInterval: normalizeInterval(values[SETTING_KEYS.backupInterval]),
    backupTimeOfDay: readTimeOfDay(values[SETTING_KEYS.backupTimeOfDay]),
    onlyOnChange: values[SETTING_KEYS.onlyOnChange] !== false,
    stageLocally: values[SETTING_KEYS.stageLocally] === true,
    automaticBackupNotifications: normalizeNotificationLevel(
      values[SETTING_KEYS.automaticBackupNotifications],
    ),
    staleWarningDays: normalizeStaleWarningDays(values[SETTING_KEYS.staleWarningDays]),
    minFreeSpaceMb: normalizeMinFreeSpaceMb(values[SETTING_KEYS.minFreeSpaceMb]),
    excludedNotebooks: parseExcludedNotebooks(values[SETTING_KEYS.excludedNotebooks]),
    lastBackup: String(values[SETTING_KEYS.lastBackup] ?? ''),
    lastSnapshot: String(values[SETTING_KEYS.lastSnapshot] ?? ''),
    lastBackupResult: String(values[SETTING_KEYS.lastBackupResult] ?? ''),
    lastBackupResultJson: String(values[SETTING_KEYS.lastBackupResultJson] ?? ''),
    initializedBackupRoots: parseStringArray(values[SETTING_KEYS.initializedBackupRoots]),
    lastStaleWarning: String(values[SETTING_KEYS.lastStaleWarning] ?? ''),
  };
}

/** Parse a JSON string array setting; anything malformed reads as empty. */
function parseStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export function isSchedulerEnabled(
  settingsOrInterval: Pick<Settings, 'backupInterval'> | number,
): boolean {
  const interval =
    typeof settingsOrInterval === 'number' ? settingsOrInterval : settingsOrInterval.backupInterval;
  return Number.isFinite(interval) && interval > 0;
}

/** Parse a persisted `lastBackup` timestamp; invalid values mean "never". */
export function parseLastBackup(value: string | undefined | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return parsed;
}

/** Read only the persisted `lastBackup` timestamp (cheaper than `getSettings`). */
export async function getLastBackup(): Promise<string> {
  return String((await joplin.settings.value(SETTING_KEYS.lastBackup)) ?? '');
}

export async function setLastBackup(timestamp: string): Promise<void> {
  await joplin.settings.setValue(SETTING_KEYS.lastBackup, timestamp);
}

export async function setLastSnapshot(snapshotDirName: string): Promise<void> {
  await joplin.settings.setValue(SETTING_KEYS.lastSnapshot, snapshotDirName);
}

export async function setLastBackupResult(value: string): Promise<void> {
  await joplin.settings.setValue(SETTING_KEYS.lastBackupResult, value);
}

export async function getLastBackupResultJson(): Promise<string> {
  return String((await joplin.settings.value(SETTING_KEYS.lastBackupResultJson)) ?? '');
}

export async function setLastStaleWarning(value: string): Promise<void> {
  await joplin.settings.setValue(SETTING_KEYS.lastStaleWarning, value);
}

export async function setLastBackupResultJson(value: string): Promise<void> {
  await joplin.settings.setValue(SETTING_KEYS.lastBackupResultJson, value);
}

/**
 * Comparison key for a backup directory, so different spellings of the same
 * path (`/a//b`, `/a/./b`, `/a/b/`, and on Windows `E:\B` vs `e:/b`) match.
 */
export function backupRootKey(
  backupRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') return path.win32.resolve(backupRoot).toLowerCase();
  return path.posix.resolve(backupRoot);
}

/** Whether `backupRoot` is one of `roots`, ignoring differences in spelling. */
export function isKnownBackupRoot(
  backupRoot: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const key = backupRootKey(backupRoot, platform);
  return roots.some((root) => backupRootKey(root, platform) === key);
}

/** Remember that `backupRoot` has been set up, so a later disappearance is detected. */
export async function addInitializedBackupRoot(backupRoot: string): Promise<void> {
  const { initializedBackupRoots } = await getSettings();
  if (isKnownBackupRoot(backupRoot, initializedBackupRoots)) return;
  await joplin.settings.setValue(
    SETTING_KEYS.initializedBackupRoots,
    JSON.stringify([...initializedBackupRoots, path.resolve(backupRoot)]),
  );
}

/**
 * The backup root for this run: the explicit override (tests), otherwise the
 * configured directory. Throws a user-facing error when the directory is unset
 * or not absolute, so a bad setting can never resolve to a path in the
 * working directory. This is the only place that decision is made.
 */
export function configuredBackupRoot(
  settings: Settings,
  options: { backupRoot?: string; profileName?: string },
): string {
  if (options.backupRoot !== undefined) return options.backupRoot;
  return resolveBackupRoot(requireBackupPath(settings), options.profileName);
}
