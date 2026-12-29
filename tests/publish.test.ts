import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import { id } from '../src/manifest.json';

// Checks the files that `npm run dist` wrote, which `npm ci` runs through `prepare`.
const PUBLISHED = path.resolve(__dirname, '../publish', id);

describe('published plugin files', () => {
  it('records the SHA-256 of the .jpl archive in the manifest', () => {
    const manifest = JSON.parse(readFileSync(`${PUBLISHED}.json`, 'utf8'));
    const digest = createHash('sha256')
      .update(readFileSync(`${PUBLISHED}.jpl`))
      .digest('hex');

    expect(manifest._publish_hash).toBe(`sha256:${digest}`);
  });
});
