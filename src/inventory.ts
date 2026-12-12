import { createHash } from 'crypto';
import joplin from 'api';
import { logger } from './logger';
import { mapWithConcurrency } from './platform';
import { FINGERPRINT_DIGEST_KEYS } from './manifest';
import type { ChangeFingerprint } from './manifest';
import type { BackupWarning } from './result';

const PAGE_LIMIT = 100;
/** Parallel `tags/:id/notes` queries while reading note↔tag links. */
const TAG_QUERY_CONCURRENCY = 8;

/** Directory the RAW exporter writes attachments into. */
export const RESOURCES_DIR_NAME = 'resources';

/**
 * What the database says the vault contains. Read in a single pass so the
 * completeness check costs no extra queries.
 */
export interface VaultInventory {
  /** Fingerprint used to detect "nothing changed since the last snapshot". */
  fingerprint: ChangeFingerprint;
  /** Ids of every note in the database. */
  noteIds: string[];
  /**
   * Number of resources in the database, or `null` when notebooks are
   * excluded: a resource's notebook is not known, so it cannot be told
   * whether the exporter was meant to leave it out.
   */
  resourceCount: number | null;
  /**
   * Ids of the notebooks and notes left out of the backup. Joplin exports
   * every sub-notebook of a notebook it is given, so these files are removed
   * from the export afterwards.
   */
  excludedItemIds: string[];
}

export interface VaultInventoryOptions {
  /**
   * Read note↔tag links (one query per tag) into `noteTagDigest`. Only the
   * skip-on-unchanged check needs them, so callers that will export anyway
   * can leave them out.
   */
  includeNoteTags?: boolean;
  /**
   * Notebooks left out of the backup (see the `excludedNotebooks` setting). Their
   * notes, and the notebooks themselves, do not count towards the inventory,
   * so changes there neither trigger a backup nor read as missing from it.
   */
  excludedNotebooks?: readonly string[];
}

export interface CompletenessCheckInput {
  /** Relative paths of every file the export produced. */
  exportedFiles: readonly string[];
  /** Inventory read from the database. */
  inventory: VaultInventory;
  /** Folder ids that were handed to the exporter. */
  folderIds: readonly string[];
}

const FINGERPRINT_KEYS: ReadonlyArray<keyof ChangeFingerprint> = [
  'maxNoteUpdatedTime',
  'noteCount',
  'maxResourceUpdatedTime',
  ...FINGERPRINT_DIGEST_KEYS,
];

/**
 * True only when every fingerprint field matches. A field missing on one side
 * (a manifest written by an older version) counts as a difference.
 */
export function fingerprintsEqual(
  a: ChangeFingerprint | null | undefined,
  b: ChangeFingerprint | null | undefined,
): boolean {
  if (!a || !b) return false;
  return FINGERPRINT_KEYS.every((key) => a[key] !== undefined && a[key] === b[key]);
}

async function paginate(
  resource: string | string[],
  fields: string[],
  onItem: (item: Record<string, unknown>) => void,
): Promise<void> {
  const dataPath = Array.isArray(resource) ? resource : [resource];
  let page = 1;
  for (;;) {
    const response = await joplin.data.get(dataPath, { fields, page, limit: PAGE_LIMIT });
    const items: Array<Record<string, unknown>> = Array.isArray(response?.items)
      ? response.items
      : [];

    if (page === 1) {
      logger.debug(
        `joplin.data.get("${dataPath.join('/')}") returned page size ${items.length} (requested ${PAGE_LIMIT})`,
      );
    }

    for (const item of items) onItem(item);

    if (!response?.has_more || items.length === 0) break;
    page += 1;
  }
}

/**
 * SHA-256 over `key:value` pairs in sorted order, so the digest does not depend
 * on the order the API returned them in. Pairs are fed to the hash one at a
 * time rather than joined into a single string first.
 */
export function digestPairs(pairs: Array<readonly [string, string]>): string {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  pairs.sort((a, b) => compare(a[0], b[0]) || compare(a[1], b[1]));
  const hash = createHash('sha256');
  for (const [key, value] of pairs) hash.update(`${key}:${value}\n`);
  return hash.digest('hex');
}

interface FolderInfo {
  id: string;
  parentId: string;
  title: string;
}

async function readFolders(): Promise<FolderInfo[]> {
  const folders: FolderInfo[] = [];
  await paginate('folders', ['id', 'parent_id', 'title'], (folder) => {
    if (typeof folder.id !== 'string') return;
    folders.push({
      id: folder.id,
      parentId: typeof folder.parent_id === 'string' ? folder.parent_id : '',
      title: typeof folder.title === 'string' ? folder.title : '',
    });
  });
  return folders;
}

/** Case-insensitive form of an excluded-notebook entry, with spaces around each path segment dropped. */
function normalizeNotebookEntry(entry: string): string {
  return entry
    .split('/')
    .map((part) => part.trim())
    .join('/')
    .toLowerCase();
}

/**
 * Ids of the notebooks named by `excluded`, and of everything inside them.
 *
 * An entry matches a notebook by title (`Scratch`), or by its path from the
 * top when it contains a slash (`Work/Archive`), ignoring case. A notebook
 * matched by title anywhere in the tree is excluded together with its
 * sub-notebooks.
 */
export function resolveExcludedFolderIds(
  folders: readonly FolderInfo[],
  excluded: readonly string[],
): Set<string> {
  const result = new Set<string>();
  if (excluded.length === 0) return result;

  const wanted = new Set(excluded.map(normalizeNotebookEntry));
  const byId = new Map(folders.map((folder) => [folder.id, folder]));

  const pathOf = (folder: FolderInfo): string => {
    const titles: string[] = [];
    const seen = new Set<string>();
    for (let cur: FolderInfo | undefined = folder; cur && !seen.has(cur.id);) {
      seen.add(cur.id);
      titles.unshift(cur.title);
      cur = byId.get(cur.parentId);
    }
    return titles
      .map((title) => title.trim())
      .join('/')
      .toLowerCase();
  };

  const roots = folders.filter(
    (folder) => wanted.has(folder.title.trim().toLowerCase()) || wanted.has(pathOf(folder)),
  );
  for (const root of roots) result.add(root.id);

  // Add descendants until nothing changes.
  for (let grew = true; grew;) {
    grew = false;
    for (const folder of folders) {
      if (!result.has(folder.id) && result.has(folder.parentId)) {
        result.add(folder.id);
        grew = true;
      }
    }
  }
  return result;
}

/**
 * Read every `id:updated_time` pair of one item type, tracking the newest
 * `updated_time` along the way. `skip` drops items (e.g. notes in excluded
 * notebooks) before they are counted.
 */
async function readItemTimes(
  resource: string,
  onId?: (id: string) => void,
  skip?: (item: Record<string, unknown>) => boolean,
  extraFields: string[] = [],
): Promise<{ pairs: Array<[string, string]>; maxUpdatedTime: number }> {
  const pairs: Array<[string, string]> = [];
  let maxUpdatedTime = 0;
  await paginate(resource, ['id', 'updated_time', ...extraFields], (item) => {
    if (skip?.(item)) return;
    const updated = Number(item.updated_time) || 0;
    if (updated > maxUpdatedTime) maxUpdatedTime = updated;
    if (typeof item.id !== 'string') return;
    pairs.push([item.id, String(updated)]);
    onId?.(item.id);
  });
  return { pairs, maxUpdatedTime };
}

/** Like `Promise.all`, but waits for every promise to settle before rejecting. */
async function allOrFirstError<T extends readonly unknown[]>(
  promises: readonly [...{ [K in keyof T]: Promise<T[K]> }],
): Promise<T> {
  const results = await Promise.allSettled(promises);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}

/**
 * Read the vault inventory: notes, resources, notebooks and tags, plus (when
 * requested) the note↔tag links.
 *
 * Each item type is reduced to a digest of its sorted `id:updated_time`
 * pairs, so any added, removed or changed item alters the fingerprint, even
 * one that arrives through sync with an older timestamp than the newest
 * local edit.
 *
 * Note↔tag links have no endpoint of their own, so they are read per tag
 * (`tags/:id/notes`), with bounded concurrency.
 */
export async function collectVaultInventory(
  options: VaultInventoryOptions = {},
): Promise<VaultInventory> {
  const { includeNoteTags = true, excludedNotebooks = [] } = options;
  const noteIds: string[] = [];
  const keptNoteIds = new Set<string>();

  // The notebook tree is needed first: it decides which notes and notebooks count.
  const folderList = excludedNotebooks.length > 0 ? await readFolders() : null;
  const excludedFolderIds = folderList
    ? resolveExcludedFolderIds(folderList, excludedNotebooks)
    : new Set<string>();
  const exclusions = excludedFolderIds.size > 0;
  const excludedItemIds = [...excludedFolderIds];
  const unmatched = folderList
    ? excludedNotebooks.filter((entry) => resolveExcludedFolderIds(folderList, [entry]).size === 0)
    : [];
  for (const entry of unmatched) {
    logger.warn(`No notebook matches "${entry}" in the excluded notebooks setting.`);
  }

  // Independent Data API reads: fetch them together. allSettled, so a failed
  // read does not leave the others paging while `retryTransient` starts over.
  const [notes, resources, folders, tags] = await allOrFirstError([
    readItemTimes(
      'notes',
      (id) => {
        noteIds.push(id);
        keptNoteIds.add(id);
      },
      (note) => {
        const excluded =
          typeof note.parent_id === 'string' && excludedFolderIds.has(note.parent_id);
        if (excluded && typeof note.id === 'string') excludedItemIds.push(note.id);
        return excluded;
      },
      ['parent_id'],
    ),
    readItemTimes('resources'),
    readItemTimes('folders', undefined, (folder) => excludedFolderIds.has(String(folder.id))),
    readItemTimes('tags'),
  ]);

  let noteTagDigest: string | undefined;
  if (includeNoteTags) {
    const tagIds = tags.pairs.map(([id]) => id);
    const perTag = await mapWithConcurrency(tagIds, TAG_QUERY_CONCURRENCY, async (tagId) => {
      const links: Array<[string, string]> = [];
      await paginate(['tags', tagId, 'notes'], ['id'], (note) => {
        if (typeof note.id === 'string' && (!exclusions || keptNoteIds.has(note.id))) {
          links.push([tagId, note.id]);
        }
      });
      return links;
    });
    noteTagDigest = digestPairs(perTag.flat());
  }

  return {
    fingerprint: {
      maxNoteUpdatedTime: notes.maxUpdatedTime,
      noteCount: notes.pairs.length,
      maxResourceUpdatedTime: resources.maxUpdatedTime,
      noteDigest: digestPairs(notes.pairs),
      resourceDigest: digestPairs(resources.pairs),
      folderDigest: digestPairs(folders.pairs),
      tagDigest: digestPairs(tags.pairs),
      noteTagDigest,
    },
    noteIds,
    resourceCount: exclusions ? null : resources.pairs.length,
    excludedItemIds,
  };
}

/**
 * Ids of the notebooks to export: every notebook except the excluded ones
 * (and what is inside them).
 */
export async function getAllFolderIds(
  excludedNotebooks: readonly string[] = [],
): Promise<string[]> {
  const folders = await readFolders();
  const excluded = resolveExcludedFolderIds(folders, excludedNotebooks);
  return folders.filter((folder) => !excluded.has(folder.id)).map((folder) => folder.id);
}

/**
 * Compare the exported tree with the database inventory.
 *
 * Joplin's RAW exporter silently skips items it cannot handle — still-encrypted
 * notes, resources of trashed notes — and still reports success, so the only
 * way to notice a partial export is to compare what is on disk with what the
 * database says exists.
 *
 * The result is a list of warnings, never an error: encrypted or trashed items
 * legitimately produce false positives, and refusing to back up at all would be
 * worse than an incomplete snapshot.
 *
 * Tags and note-tags are not checked — verifying them needs extra scans that
 * cost more than they are worth.
 */
export function checkExportCompleteness(input: CompletenessCheckInput): BackupWarning[] {
  const { exportedFiles, inventory, folderIds } = input;
  const exported = new Set(exportedFiles);
  const warnings: BackupWarning[] = [];

  const missingNotes = inventory.noteIds.filter((id) => !exported.has(`${id}.md`));
  if (missingNotes.length > 0) {
    warnings.push({
      kind: 'completeness',
      message:
        `${missingNotes.length} note(s) are missing from the export ` +
        `(e.g. ${missingNotes.slice(0, 3).join(', ')}); they may still be encrypted.`,
      summary: `${missingNotes.length} note(s)`,
    });
  }

  const missingFolders = folderIds.filter((id) => !exported.has(`${id}.md`));
  if (missingFolders.length > 0) {
    warnings.push({
      kind: 'completeness',
      message:
        `${missingFolders.length} notebook(s) are missing from the export ` +
        `(e.g. ${missingFolders.slice(0, 3).join(', ')}).`,
      summary: `${missingFolders.length} notebook(s)`,
    });
  }

  const resourcePrefix = `${RESOURCES_DIR_NAME}/`;
  const exportedResources = exportedFiles.filter((file) => file.startsWith(resourcePrefix)).length;
  if (inventory.resourceCount !== null && exportedResources < inventory.resourceCount) {
    warnings.push({
      kind: 'completeness',
      message:
        `Only ${exportedResources} of ${inventory.resourceCount} resource(s) are in the export; ` +
        'some attachments may be missing.',
      summary: `${inventory.resourceCount - exportedResources} of ${inventory.resourceCount} resource(s)`,
    });
  }

  return warnings;
}
