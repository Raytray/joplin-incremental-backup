# Incremental Backup for Joplin

A Joplin desktop plugin that creates **deduplicated incremental snapshots** of your notebooks using Joplin's native **Raw export format** — the same format produced by `File > Export > RAW - Joplin Export Directory`.

Each snapshot is a complete, self-contained copy of your data. Consecutive snapshots share unchanged files via hardlinks (rsnapshot-style), so storing dozens of snapshots costs only a fraction of the space of full copies. If hardlinks aren't supported on your backup drive (e.g. some network shares or FAT/exFAT drives), the plugin transparently falls back to plain copies.

> **Requirements:** Joplin desktop 3.2.11 or later. Joplin's mobile apps do not support plugins.

> **Backups are not encrypted**, even if your Joplin profile uses end-to-end encryption. See [Backups are not encrypted](#backups-are-not-encrypted).

## What it does

- **Automatic snapshots** — backs up all notebooks on a configurable interval (default: every 24 hours), or on demand from the Tools menu.
- **Deduplication** — files that are byte-identical to the previous snapshot are stored as hardlinks instead of copies. Changed and new files are stored normally, so every snapshot remains complete on its own.
- **Content-addressed matching** — files are matched by SHA-256 hash, so even renamed or moved notes don't consume extra space.
- **Retention pruning** — keeps a configurable number of snapshots (default: 5) and automatically deletes the oldest ones. Deleting an old snapshot never damages newer ones, because hardlinked files are only removed when no snapshot references them.
- **Skip unchanged backups** — if nothing has changed since the last snapshot (notes, attachments, notebooks, tags, or which notes carry which tags), the backup is skipped entirely (can be disabled).
- **Integrity verification** — every snapshot includes a `manifest.json` with the size and SHA-256 hash of every file. A verify command re-checks the whole snapshot and reports any missing or corrupted files, and warns about files the manifest doesn't list. While a verification runs, backups can still run, but retention pruning skips the snapshot being verified (it is pruned by a later run instead). A verification started while a backup is running says so and asks to be run again once it finishes.
- **Crash-safe** — each backup run stages its files in a unique temporary directory (e.g. `_joplin_active_20261021T090000_12345_abcdef`) that is atomically renamed into place when complete. An exclusive lock prevents overlapping runs; the lock's mtime is refreshed periodically so a long export is never mistaken for an abandoned one. Stale locks are recovered atomically (rename-steal), and leftover staging data is cleaned up on startup unless another backup holds a fresh lock.
- **Optional local staging** — with **Stage the export on this computer** on (under Advanced), the export goes to a temporary folder in the Joplin profile instead of the backup drive. Unchanged files are then hardlinked from the previous snapshot and only new or changed files are copied to the drive, so a daily backup of a large vault writes only what changed. See [Local staging](#local-staging).
- **Disk-space pre-flight** — checks available space before starting a backup and aborts the run if the backup drive is below the minimum free-space threshold (1 GiB by default, adjustable with **Minimum free space on the backup drive (MB)** under Advanced), so a full disk can't produce a truncated snapshot. (If free space can't be measured on a platform, the backup proceeds with a warning.)
- **Export warnings surfaced** — if Joplin's exporter skips any item (e.g. still-encrypted notes), the warnings are logged and shown in the backup dialog so an incomplete snapshot isn't mistaken for a complete one.
- **Export completeness check** — after each export, the plugin compares the note/folder/resource counts from Joplin's database against the exported files. Missing items (often due to still-encrypted content) are reported as warnings.
- **Copy-mode warning** — if a previous snapshot exists but the filesystem doesn't support hardlinks (so every file had to be copied), a warning is shown so you know each snapshot consumes the full vault size.
- **Durable metadata** — `manifest.json` and `latest.txt` are fsynced before and after the atomic rename, and a best-effort directory fsync is attempted so a power cut can't corrupt the snapshot index. Exported files themselves are left to OS writeback; fsyncing 20 k files per backup would be prohibitive.

## Backups are not encrypted

Snapshots are Raw exports: notes are plain-text Markdown and attachments are ordinary files. This is true **even when your profile uses Joplin's end-to-end encryption**. E2EE protects what Joplin syncs, not what this plugin writes, and the export needs your items decrypted (see [Encrypted items](#encrypted-items)). Anyone who can read the backup directory can read your notes.

To protect them, put the backup directory on an encrypted volume, such as BitLocker (Windows), FileVault or encrypted APFS (macOS), LUKS (Linux) or VeraCrypt. Hardlink deduplication works inside an encrypted volume as long as the filesystem in it supports hardlinks (NTFS, APFS and ext4 do; FAT and exFAT don't).

## How to use

1. Install the plugin and open **Tools > Options > Incremental Backup**.
2. Set **Backup directory** to an absolute path on a local drive (a dedicated external drive or a second partition is ideal — hardlinks don't work across filesystems or on most network shares). [Backups are not encrypted](#backups-are-not-encrypted), so prefer an encrypted volume.
3. Optionally adjust:
   - **Auto-backup interval (hours)** — `0` disables automatic backups.
   - **Snapshots to keep** — oldest snapshots beyond this count are pruned. With the defaults (5 snapshots, a backup every 24 hours) they may only reach back a few days, so raise it if you want a longer history.
   - **Only back up when something changed** — on by default.
   - **Notifications for automatic backups** — which toasts scheduled backups show:
     - **All**: started, completed and skipped runs, and failures.
     - **Failures and warnings only** (the default): failures, and backups that completed with warnings.
     - **None**: no toasts from the backups themselves. Failures are still logged and shown by **Show last backup result**.

     Manual backups always show their toasts and a dialog. The [failure warning](#failure-warnings) is shown whatever this is set to; its own setting turns it off.

   - **Warn when no backup has succeeded for (days)** — default 3. See [Failure warnings](#failure-warnings).
   - **Stage the export on this computer** (Advanced) — off by default. See [Local staging](#local-staging).
   - **Minimum free space on the backup drive (MB)** (Advanced) — default 1024. A backup is refused when the drive has less free space; `0` turns the check off.
   - **Auto-backup time of day (HH:MM)** (Advanced) — optional, 24-hour local time. When set, automatic backups run once a day at the first opportunity after that time, including after startup if Joplin was closed then, instead of every N hours. The interval must still be above 0.
   - **Notebooks to leave out of backups** (Advanced) — comma-separated notebook names (case-insensitive), or `Parent/Child` paths. Sub-notebooks are left out too, and changes in excluded notebooks don't trigger a backup. Attachments are exported only if a backed-up note uses them (one used only by an excluded sub-notebook of a kept notebook may still be included), and the missing-attachments check is skipped while notebooks are excluded. Entries that match no notebook are logged.
4. Backups now run automatically on the interval. You can also trigger one any time via **Tools > Incremental Backup > Create incremental backup**, and check the newest snapshot via **Tools > Incremental Backup > Verify last incremental backup**. **Tools > Incremental Backup > Show last backup result** says how the most recent run went, including any error or warnings.

### Backup layout

```
<backup directory>/
├── 20261020T143022/              ← snapshot (UTC timestamp)
│   ├── manifest.json             ← file list with SHA-256 hashes
│   ├── <note-id>.md              ← one file per note (Raw export format)
│   ├── resources/
│   │   └── <resource-id>.<ext>   ← one file per attached resource
│   └── ...                       ← plus folders/tags/note-tags/attachment details as <id>.md
├── 20261021T090000/              ← next snapshot (unchanged files hardlinked)
├── _joplin_active_20261021T090000_12345_abcdef/  ← staging dir (only while running)
├── latest.txt                    ← name of the newest snapshot
├── .joplin-incremental-backup    ← marker: this is a backup directory
├── .backup.lock                  ← present only while a backup is running
└── .verifying.<snapshot>.<id>    ← present only while a snapshot is being verified
```

Notes, notebooks, tags, note-tags and attachment details are each written as a single `<id>.md` file directly in the snapshot root (this mirrors Joplin's Raw export exactly); only the attachment files themselves live under `resources/`.

The staging directory is unique per run (embedding the start time, process id, and a random suffix) so two concurrent runs can never write into the same directory. On startup, any leftover staging directories older than the stale-lock threshold are cleaned up — unless another Joplin instance holds a fresh lock, in which case they are left untouched.

### Disconnected backup drives

The first backup to a directory creates it and writes a marker file, `.joplin-incremental-backup`. After that, the plugin refuses to back up to that directory if the marker is missing, instead of recreating the directory. This protects against an unmounted drive: without the check, a path like `/mnt/backup/joplin` would be recreated on the internal disk, the snapshots would go there, and they would be hidden under the mount point once the drive came back.

If you moved or deleted the backups on purpose, create an empty `.joplin-incremental-backup` file in the directory, or choose a different directory.

When upgrading from a version without the marker, the first backup adopts your existing backup directory. If that directory does not exist at that point but backups have been made before, the plugin assumes the drive is not mounted and refuses rather than creating it. If it really is a new location, create the directory yourself and the next backup will use it.

### Local staging

By default each run exports the whole vault into the staging directory **on the backup drive**, hashes it there, and then replaces unchanged files with hardlinks. That saves space but not writes: a 5 GB vault backed up daily writes about 5 GB to the drive every day, even if one note changed. On a USB stick or a slow drive that also makes every run slow.

With **Stage the export on this computer** on, a run instead:

1. Exports into `plugin-data/<plugin id>/staging/_joplin_active_…` in the Joplin profile, and hashes the files there.
2. Builds the staging directory on the backup drive by hardlinking files that are identical to the previous snapshot and copying only new or changed files.
3. Renames the staging directory into place and deletes the local export, as before.

The trade-off is temporary local disk space about the size of the vault. Before exporting, the plugin checks that the local disk has room for the previous snapshot plus the usual minimum free space. If it doesn't, the folder can't be created, or the local export fails (for example because the disk fills up on a first backup), the run stages on the backup drive as before and reports a warning. If the backup directory is on the same disk as the Joplin profile, staging locally would only add writes, so the run stages on the backup drive without a warning. Local staging left behind by a crash is removed the next time Joplin starts.

### Scheduler catch-up behaviour

When Joplin starts, the plugin checks when the last successful backup finished:

- **Never backed up** → runs a backup shortly after startup.
- **Last backup ≥ 2× the interval ago** (e.g. 48 h for a 24 h interval) → runs a catch-up backup shortly after startup.
- **Last backup between 1× and 2× the interval ago** → does **not** run at startup; schedules the next run at the next interval boundary (so cadence stays anchored to the last backup). This means if Joplin is closed for most of the day, the effective cadence may stretch from 24 h to 48 h instead of never running at all.
- **Last backup < 1× the interval ago** → schedules the next run when the interval elapses.

If strict 24 h spacing matters more than avoiding an export at launch, this is a one-line change in `src/scheduler.ts` (replace the "next interval boundary" branch with `now + intervalMs`).

After a successful backup, the next one is scheduled exactly one interval later. After a failed backup, the next attempt is scheduled sooner than a full interval, backing off while failures repeat: 5 minutes, then 15 minutes, then 1 hour, then the regular interval (never longer than the interval). Retries after a failure run quietly: only the first failure in a row shows toasts (if **Notifications for automatic backups** allows failure toasts), and later ones are logged and recorded in **Show last backup result**. A successful backup (including a manual one) or a change to the backup directory or interval starts over. If another backup is already running, the scheduled one is retried after 5 minutes and does not count as a failure.

### Failure warnings

Because retries after a failure are quiet, a backup that stays broken (an unplugged drive, a full disk, lost permissions) would otherwise show one toast and then nothing. So after a failed automatic backup that follows another failure (the first one shows its own toast, and may be a passing problem), the plugin checks how long it has been since the last successful one. Once that is longer than **Warn when no backup has succeeded for (days)**, it shows a warning toast saying how long that has been; **Show last backup result** has the error. If no backup has ever succeeded, it counts from the first failure in the current run of failures instead.

- The warning is shown at most once a day, across restarts.
- It never fires sooner than three backup intervals, so a weekly schedule isn't flagged after three days.
- It is only checked after automatic backups, so it does nothing while automatic backups are off (interval `0`). Manual backups report their own errors in a dialog.
- Set the option to `0` to turn the warning off.

### Encrypted items

The Raw exporter **skips items that are still encrypted** and reports them as warnings rather than failing. If your profile is encrypted, unlock it (and let all items finish downloading/decrypting) before running a backup, otherwise the snapshot will be missing those items. When this happens the plugin logs the warnings and shows them in the backup dialog, so an incomplete snapshot is never silently reported as a full success.

### Durability trade-off

`manifest.json` and `latest.txt` are fsynced so they survive a power cut. The exported note and resource files themselves are **not** fsynced individually — fsyncing 10–20 k files per backup would add significant latency and I/O, especially on USB drives. This means a power loss during a backup could leave some exported files partially written, but:

- The lock prevents another run from starting until the previous one finishes or is recovered.
- On the next run, the staging directory is cleaned up and the export is retried from scratch.
- `verifyBackup` will detect any corrupted files in existing snapshots.

If you need full file-level durability, use a filesystem with journaling (ext4, NTFS, APFS) on a UPS-backed drive.

### Restoring a backup

#### Try Joplin's own recovery first

It is quicker, and needs no import:

- **A bad edit:** use the note's history. Click the Information button in the note toolbar, then **Previous versions of this note**. Restoring copies the old version into a notebook called "Restored Notes" and leaves the current note alone. History is viewable on desktop only and is kept for 90 days by default.
- **A deleted note:** restore it from the **Trash** (right-click > **Restore note**). By default Joplin empties items from the Trash after 90 days.

A snapshot is for what those don't cover: a permanently deleted note, anything older than they keep, note history that was turned off, or an overwritten attachment. Snapshots only reach back as far as **Snapshots to keep** allows.

#### Before you import

Restoring doesn't require this plugin, because snapshots are plain Joplin Raw exports. But **don't import a snapshot into a profile that still has your data**. Joplin's Raw importer gives notes, notebooks and attachments new IDs, so you get a second copy of everything (notebooks arrive as "Work (1)" and so on). Tags with the same name are reused.

Snapshot folders are named with **UTC** timestamps, not local time: `20261020T143022` is 14:30:22 UTC on 20 October 2026. Each one holds what was in Joplin when it was taken. Notes that were in the Trash then, excluded notebooks and note history are not included.

**Work from a copy.** Before restoring, copy what you need (the whole snapshot folder for an import, or single files) somewhere outside the backup directory:

- Backups that run while you are restoring can prune the snapshot you need, including right after you switch profiles.
- Unchanged files are hardlinked between snapshots, so editing one in place changes it in every snapshot that shares it.

#### Full restore

On a fresh Joplin install with none of your data, skip step 1.

1. In Joplin, choose **File > Switch profile > Create new profile**, and name it. Joplin switches to the new, empty profile.
2. Choose **File > Import > RAW - Joplin Export Directory** and select your copy of the snapshot folder. Its notebooks, notes, tags and attachments are imported.
3. Check the result, then use this as your profile from now on.
4. Set up **Tools > Options > Incremental Backup** again: settings belong to a profile, so this one has no **Backup directory** and takes no backups. Choose a new, empty directory, so new backups don't prune your old snapshots.
5. If you sync:
   - If you used end-to-end encryption, **enable it in this profile (Options > Encryption) before the first sync**. A new profile starts with it off and would upload your notes unencrypted.
   - Use an **empty** sync target. The imported items have new IDs, so syncing them into a target that still holds the old ones duplicates them.
   - On your other devices, start from a fresh profile (or a fresh install on mobile) and sync it with the new target, for the same reason.

#### Partial restore

- **A note or two:** copy the note's `.md` file out of the snapshot and open it in a text editor. The title is the first line, then the Markdown body, then a block of metadata. See [Finding a note's file](#finding-a-notes-file).
- **Notebooks, many notes, or attachments and tags that matter:** follow steps 1 and 2 of Full restore. Export just what you need from the new profile (right-click > **Export > JEX**), switch back to your usual profile and import that file. Anything you bring back that is already there is duplicated.

#### Finding a note's file

A note's file is `<note-id>.md`, directly in the snapshot folder.

- If the note still exists, its ID is shown as **ID** in **Note properties** (the Information button).
- Otherwise search for its title, from inside the snapshot folder: `grep -lxF -- "My note title" *.md` (macOS, Linux), or `Select-String -Path *.md -SimpleMatch -Pattern "My note title" -List` (Windows PowerShell, which also lists files that only mention the text). Notebooks, tags and attachment details have `.md` files too, so more than one file may match.

An attachment appears in a note's body as `:/<resource-id>`; the file is `resources/<resource-id>.<ext>`. To recover an overwritten attachment, copy that file from an older snapshot and attach it to the note again.

## Contributing

Bug reports and pull requests are welcome. For security problems, follow [SECURITY.md](./SECURITY.md) instead of opening an issue.

### Setup

Needs Node.js 22.12 or later.

```bash
npm ci           # install the locked dependencies; also builds the plugin into publish/
npm run dist     # rebuild publish/ (the .jpl and its .json) after changes
```

To try a build in Joplin, install `publish/io.github.raytray.joplin-incremental-backup.jpl` with **Install from file** in the Plugins section of Joplin's settings.

The plugin entry point is `src/index.ts` and its manifest is `src/manifest.json`. The project started from the `generator-joplin` scaffold, but don't refresh it with the generator: its template pins older dev dependencies and would overwrite `tsconfig.json` and `webpack.config.js`. Update dependencies directly with npm.

### Before opening a pull request

CI runs these on every PR, and `main` only accepts squash-merged PRs whose checks pass:

```bash
npm run lint          # oxlint
npm run format:check  # Prettier (npm run format to fix)
npm test              # unit tests (npm run test:coverage for a coverage report)
npx tsc --noEmit      # typecheck src and tests
```

### End-to-end tests

`e2e/` runs the built plugin inside a real Joplin desktop app with a throwaway profile. The tests add notes through Joplin's Data API, let the scheduler take the backups, and check the snapshots on disk (Raw layout, manifest hashes, hardlinks between snapshots, change summary, skipped runs). The scenario runs twice: once staging on the backup drive, and once with **Stage the export on this computer** on. For the second run the backups go on another filesystem (`/dev/shm` by default, override with `JOPLIN_E2E_OTHER_DEVICE`), since local staging is skipped when both are on the same disk.

A second scenario (`e2e/startup.e2e.test.ts`) covers what happens at startup: automatic backups paused without a usable directory, the upgrade guard for a missing drive, cleanup after a crashed run (stale lock and staging directories), backing off from another instance's lock, **Only back up when something changed** turned off, and the schedule not running a backup when it is turned off or not yet due. It also checks how moved notes, renamed notebooks, trashed notes and new attachments show up in a snapshot.

```bash
npm run fetch-joplin          # download + verify + extract Joplin (default 3.7.22) into .cache/joplin/
npm run test:e2e              # builds the plugin, then runs e2e/ in a visible Joplin window
npm run test:e2e:headless     # same, on a virtual display (as in CI); needs xvfb
```

For headless runs, install Xvfb first (`sudo apt-get install xvfb`). The harness unsets `WAYLAND_DISPLAY` for Joplin, so on WSLg or a Wayland desktop no window appears.

CI runs the suite on the oldest supported Joplin (3.2.11) and on 3.7.22. To test another version locally, run `npm run fetch-joplin -- 3.2.11`; it becomes the default for `npm run test:e2e`. Set `JOPLIN_BIN` to use a different Joplin executable, `JOPLIN_E2E_WORKDIR` to choose where the profile, logs and backups go, and `JOPLIN_E2E_KEEP=1` to keep them after a passing run. They are always kept when a test fails. The tests never touch your own Joplin profile, and they run alongside a Joplin you already have open.

### Releasing

Releases are published from CI. Nobody runs `npm publish` or pushes release tags by hand.

1. On a branch, run `npm run updateVersion` (bumps the patch version in `package.json` and `src/manifest.json`), then `npm install --package-lock-only` to update the lockfile. For a minor or major bump, set the version in both files by hand.
2. Merge it as a "Release vX.Y.Z" PR.
3. On the push to `main`, [`release.yml`](./.github/workflows/release.yml) sees a version that hasn't been released yet. It tags the merged commit `vX.Y.Z` and runs the tests. Then it publishes to npm with provenance (npm trusted publishing, no stored token) and creates a GitHub Release with the `.jpl` attached. Pushes that don't change the version release nothing.

If a release run fails, re-run it: steps that already finished (tag, npm, GitHub Release) are skipped. If the tag already points at a different commit, the run stops. Delete the tag if that earlier attempt is abandoned, then re-run.

Joplin's plugin repository picks up new npm versions automatically. This works because the package name starts with `joplin-plugin-`, `keywords` includes `joplin-plugin`, and `publish/` holds the `.jpl` and `.json`.

### References

- [Joplin Plugin API](https://joplinapp.org/api/references/plugin_api/classes/joplin.html)
- [Joplin Data API](https://joplinapp.org/help/api/references/rest_api)
- [Joplin plugin manifest](https://joplinapp.org/api/references/plugin_manifest/)

## License

MIT
