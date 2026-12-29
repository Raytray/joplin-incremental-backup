import { setLastBackupResult, setLastBackupResultJson } from './settings';
import { bestEffort, toManifestKey } from './platform';
import type { Manifest } from './manifest';

/**
 * How many paths of each change list, and how many warnings, the persisted
 * record keeps. "Show last backup result" shows no more than this, and a first
 * backup of a large vault would otherwise store every path in the vault in
 * Joplin's settings database.
 */
export const RECORDED_LIST_LIMIT = 20;

export interface BackupChanges {
  added: string[];
  modified: string[];
  deleted: string[];
  unchanged: number;
}

/**
 * What changed between the previous snapshot and this export, by path.
 * A path in both is modified when its hash differs, and unchanged otherwise
 * (including when either hash is unknown).
 */
export function computeChanges(
  previousManifest: Manifest | null,
  currentFiles: readonly string[],
  currentHashes: ReadonlyMap<string, string>,
): BackupChanges {
  const previousByPath = new Map(
    (previousManifest?.files ?? []).map((file) => [toManifestKey(file.path), file.sha256]),
  );
  const currentPaths = new Set(currentFiles.map((file) => toManifestKey(file)));

  const added = [...currentPaths].filter((p) => !previousByPath.has(p)).sort();
  const deleted = [...previousByPath.keys()].filter((p) => !currentPaths.has(p)).sort();
  const modified: string[] = [];
  let unchanged = 0;
  for (const p of currentPaths) {
    if (!previousByPath.has(p)) continue;
    const previousHash = previousByPath.get(p);
    const currentHash = currentHashes.get(p);
    if (previousHash && currentHash && previousHash !== currentHash) modified.push(p);
    else unchanged += 1;
  }
  modified.sort();
  return { added, modified, deleted, unchanged };
}

/** Change counts in the short form used in summaries, e.g. "+3 ~1 -0". */
export function formatChangeCounts(changes: BackupChanges): string {
  return `+${changes.added.length} ~${changes.modified.length} -${changes.deleted.length}`;
}

/** `BackupChanges` as persisted: exact counts, and the first paths of each list. */
export interface RecordedChanges {
  added: string[];
  modified: string[];
  deleted: string[];
  addedCount: number;
  modifiedCount: number;
  deletedCount: number;
  unchanged: number;
}

interface RecordTimes {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
}

export type FailedRecord = RecordTimes & {
  status: 'failed';
  error: string;
  /**
   * `startedAt` of the first run in the current streak of failed runs. Lets
   * the stale-backup warning measure how long backups have been failing when
   * none has ever succeeded. Absent in records written by older versions.
   */
  failingSince?: string;
};

export type CompletedRecord = RecordTimes & {
  status: 'skipped' | 'success';
  snapshotName?: string;
  fileCount?: number;
  changes: RecordedChanges;
  /** The first warnings; `warningCount` is the total. */
  warnings: string[];
  warningCount: number;
  message: string;
};

/** A run's duration as shown to the user, e.g. "1.2s". */
export function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** The run record stored in the `lastBackupResultJson` setting. */
export type BackupRecord = FailedRecord | CompletedRecord;

export function recordChanges(changes: BackupChanges): RecordedChanges {
  return {
    added: changes.added.slice(0, RECORDED_LIST_LIMIT),
    modified: changes.modified.slice(0, RECORDED_LIST_LIMIT),
    deleted: changes.deleted.slice(0, RECORDED_LIST_LIMIT),
    addedCount: changes.added.length,
    modifiedCount: changes.modified.length,
    deletedCount: changes.deleted.length,
    unchanged: changes.unchanged,
  };
}

/** The `warnings` and `warningCount` fields of a record. */
export function recordWarnings(warnings: readonly string[]): {
  warnings: string[];
  warningCount: number;
} {
  return { warnings: warnings.slice(0, RECORDED_LIST_LIMIT), warningCount: warnings.length };
}

/**
 * Store a run's one-line summary and its record for "Show last backup result".
 *
 * Never throws: by the time a result is recorded the run is over (a success
 * has already committed its snapshot), and a settings write failure must not
 * turn it into a failure. The old record is cleared first, so a write that
 * fails midway never pairs the new summary with the previous run's details.
 */
export async function persistResult(summary: string, record: BackupRecord): Promise<void> {
  await bestEffort(async () => {
    await setLastBackupResultJson('');
    await setLastBackupResult(summary);
    await setLastBackupResultJson(JSON.stringify(record));
  }, 'Could not record the backup result.');
}

/** The stored record, or `null` when there is none or it cannot be parsed. */
export function parseRecord(json: string): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `failingSince` for a new failed record: carried over from the previous
 * record when that one failed too, otherwise this run's `startedAt`.
 */
export function failureStreakStart(previousJson: string, startedAt: string): string {
  const previous = parseRecord(previousJson);
  if (previous?.status !== 'failed') return startedAt;
  if (typeof previous.failingSince === 'string') return previous.failingSince;
  return typeof previous.startedAt === 'string' ? previous.startedAt : startedAt;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

const count = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** One list of the dialog: the recorded paths, and how many were left out. */
function formatList(title: string, items: string[], total: number): string {
  if (total === 0) return '';
  const shown = items.slice(0, RECORDED_LIST_LIMIT);
  const more = total - shown.length;
  return `\n${title}:\n${shown.join('\n')}` + (more > 0 ? `\n… and ${more} more` : '');
}

/**
 * The text of the "Show last backup result" dialog: `summary` (the
 * `lastBackupResult` setting) plus details from the stored record.
 *
 * Records written before counts were stored hold the full lists and no
 * counts; the list lengths stand in for them.
 */
export function formatLastBackupResult(summary: string, json: string): string {
  let message = summary || 'No backup run has been recorded yet.';
  const parsed = parseRecord(json);
  if (!parsed) return message;

  if (typeof parsed.changes === 'object' && parsed.changes !== null) {
    const changes = parsed.changes as Record<string, unknown>;
    const added = stringList(changes.added);
    const modified = stringList(changes.modified);
    const deleted = stringList(changes.deleted);
    const addedCount = count(changes.addedCount, added.length);
    const modifiedCount = count(changes.modifiedCount, modified.length);
    const deletedCount = count(changes.deletedCount, deleted.length);
    message +=
      `\n\nChanges: +${addedCount} ~${modifiedCount} -${deletedCount} ` +
      `(${count(changes.unchanged, 0)} unchanged)`;
    message += formatList('Added', added, addedCount);
    message += formatList('Modified', modified, modifiedCount);
    message += formatList('Deleted', deleted, deletedCount);
  }

  if (typeof parsed.durationMs === 'number') {
    message += `\n\nDuration: ${formatSeconds(parsed.durationMs)}`;
  }

  const warnings = stringList(parsed.warnings);
  const warningCount = count(parsed.warningCount, warnings.length);
  if (warningCount > 0) message += `\n${formatList('Warnings', warnings, warningCount)}`;

  return message;
}

/**
 * What a warning affects:
 * - `export`: an item the exporter itself reported as skipped.
 * - `completeness`: items inferred missing from a database/export count mismatch.
 * - `storage`: the snapshot is complete, but deduplication was limited, so it
 *   uses more disk space than expected (e.g. no hardlink support).
 * - `staging`: local staging was requested but could not be used, so the
 *   whole export was written to the backup drive.
 */
export type BackupWarningKind = 'export' | 'completeness' | 'storage' | 'staging';

export interface BackupWarning {
  kind: BackupWarningKind;
  /** Full text, shown in the warnings list. */
  message: string;
  /** Short form for the result message (e.g. "3 note(s)"); defaults to `message`. */
  summary?: string;
}

/**
 * Summary sentences for the result message, derived from the tagged warnings
 * so that every warning source is reflected without extra wiring.
 */
export function describeWarnings(warnings: readonly BackupWarning[]): string {
  const ofKind = (kind: BackupWarningKind) => warnings.filter((w) => w.kind === kind);
  const exported = ofKind('export');
  const completeness = ofKind('completeness');
  const storage = ofKind('storage');
  const staging = ofKind('staging');

  const parts: string[] = [];
  if (exported.length > 0) {
    parts.push(`${exported.length} item(s) were skipped by the export.`);
  }
  if (completeness.length > 0) {
    parts.push(
      `Missing from the export: ${completeness.map((w) => w.summary ?? w.message).join(', ')}.`,
    );
  }
  if (exported.length > 0 || completeness.length > 0) {
    parts.push('The snapshot may be incomplete (see warnings).');
  }
  if (storage.length > 0) {
    parts.push(
      `Deduplication was limited, so this snapshot uses more disk space than expected ` +
        `(${storage.length} warning(s), see warnings).`,
    );
  }
  if (staging.length > 0) {
    parts.push('The export could not be staged locally and was written to the backup drive.');
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}
