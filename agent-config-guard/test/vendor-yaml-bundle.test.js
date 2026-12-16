import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUNDLE_PATH = join(__dirname, '../vendor/yaml-2.9.1.mjs');

/** Must match agent-config-guard/vendor/README.md */
export const VENDORED_YAML_BUNDLE_SHA256 =
  'fc29ee762205c38b8f5c79ea76dd58eb170ea9c6230fdb54f9b7eb141147e300';

describe('vendored yaml bundle', () => {
  it('committed bundle sha256 matches README constant', () => {
    const buf = readFileSync(BUNDLE_PATH);
    const hash = createHash('sha256').update(buf).digest('hex');
    assert.equal(hash, VENDORED_YAML_BUNDLE_SHA256);
  });

  it('exports parseAllDocuments and visit', async () => {
    const yaml = await import('../vendor/yaml-2.9.1.mjs');
    assert.equal(typeof yaml.parseAllDocuments, 'function');
    assert.equal(typeof yaml.visit, 'function');
    const docs = yaml.parseAllDocuments('uses: actions/checkout@v4\n');
    assert.equal(docs.length, 1);
  });
});