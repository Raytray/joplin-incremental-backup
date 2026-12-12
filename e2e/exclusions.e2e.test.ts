/**
 * End-to-end: notebooks listed in "Notebooks to leave out of backups" stay out
 * of the snapshot, in a real Joplin.
 *
 *   1. Seed a notebook with an excluded sub-notebook, an excluded top-level
 *      notebook with its own sub-notebook, and a note in each.
 *   2. The first snapshot holds only the notes of notebooks that are kept, and
 *      reports no warnings (excluded notes are not "missing").
 *   3. Editing an excluded note does not trigger a new snapshot.
 */
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { listSnapshots } from '../src/retention';
import {
  backdateLastBackup,
  exists,
  expectSnapshotIntact,
  launchAndAwaitBackup,
  makeWorkDir,
  removeWorkDir,
} from './helpers';
import { JoplinInstance } from './joplin';

describe('excluded notebooks in a real Joplin', () => {
  let workDir: string;
  let backupDir: string;
  let joplin: JoplinInstance;
  let failed = false;

  const ids = {
    kept: '',
    hiddenChild: '',
    scratch: '',
    scratchChild: '',
    keptNote: '',
    hiddenNote: '',
    scratchNote: '',
    scratchChildNote: '',
  };

  beforeAll(async () => {
    workDir = await makeWorkDir('exclusions');
    backupDir = path.join(workDir, 'backups');
    joplin = new JoplinInstance(workDir);
  });

  afterAll(async () => {
    try {
      await joplin?.stop();
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      await removeWorkDir(workDir, failed, { backupDir });
    }
  });

  afterEach((context) => {
    if (context.task.result?.state === 'fail') failed = true;
  });
  beforeEach((context) => {
    if (failed) context.skip();
  });

  it('seeds the notebooks', async () => {
    await joplin.start();
    ids.kept = (await joplin.createFolder('Kept')).id;
    ids.hiddenChild = (await joplin.createFolder('Hidden', ids.kept)).id;
    ids.scratch = (await joplin.createFolder('scratch')).id;
    ids.scratchChild = (await joplin.createFolder('Inner', ids.scratch)).id;
    const note = async (title: string, parent_id: string) =>
      (await joplin.createNote({ title, body: `${title} body`, parent_id })).id;
    ids.keptNote = await note('Kept note', ids.kept);
    ids.hiddenNote = await note('Hidden note', ids.hiddenChild);
    ids.scratchNote = await note('Scratch note', ids.scratch);
    ids.scratchChildNote = await note('Scratch child note', ids.scratchChild);
    await joplin.stop();
  });

  it('leaves excluded notebooks and their sub-notebooks out of the snapshot', async () => {
    joplin.writePluginSettings({
      backupPath: backupDir,
      excludedNotebooks: 'Scratch, Kept/Hidden',
    });
    await launchAndAwaitBackup(joplin, backupDir, 'success');

    const [name] = await listSnapshots(backupDir);
    await expectSnapshotIntact(backupDir, name);
    const present = async (id: string) => exists(path.join(backupDir, name, `${id}.md`));

    expect(await present(ids.kept)).toBe(true);
    expect(await present(ids.keptNote)).toBe(true);
    expect(await present(ids.hiddenChild), 'excluded sub-notebook').toBe(false);
    expect(await present(ids.hiddenNote), 'note in excluded sub-notebook').toBe(false);
    expect(await present(ids.scratch)).toBe(false);
    expect(await present(ids.scratchNote)).toBe(false);
    expect(await present(ids.scratchChild)).toBe(false);
    expect(await present(ids.scratchChildNote)).toBe(false);
    await joplin.stop();
  });

  it('does not back up again for a change inside an excluded notebook', async () => {
    await joplin.start();
    await joplin.updateNote(ids.scratchNote, { body: 'edited while excluded' });
    await joplin.stop();
    backdateLastBackup(joplin);

    const before = await listSnapshots(backupDir);
    await launchAndAwaitBackup(joplin, backupDir, 'skipped');
    expect(await listSnapshots(backupDir)).toEqual(before);
  });
});
