import assert from 'node:assert/strict';
import { chmod, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { parseManifest } from '../src/manifest.ts';
import { Sandbox } from './sandbox.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');

function firstBlock(heading: string, language: string): string {
  const section = readme.slice(readme.indexOf(heading));
  const block = new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``).exec(section);
  assert.ok(readme.includes(heading) && block, `no ${language} block under "${heading}"`);
  return block[1]!;
}

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(() => box.dispose());

test('the complete manifest example loads as it is', () => {
  const manifest = parseManifest(firstBlock('## 📝 Manifest 寫法', 'toml'), box.home);
  assert.ok(manifest.targets.length >= 2);
  assert.deepEqual([...new Set(manifest.resources.map((resource) => resource.kind))].sort(), [
    ...['hook', 'marketplace', 'mcp', 'plugin', 'skill'],
  ]);
});

test('the sandbox steps can be pasted whole and leave the real home alone', async () => {
  await box.write(
    'bin/loadout',
    `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/bin/loadout.js" "$@"\n`,
  );
  await chmod(box.path('bin/loadout'), 0o755);
  await box.write('.claude/skills/mine/SKILL.md', '# mine\n');
  const before = await box.snapshot();

  const steps = firstBlock('### 先在隔離環境試', 'bash');
  const script = `PATH="${box.path('bin')}:$PATH"\nset -e\n${steps}\ntest -L "$SANDBOX/.claude/skills/hello"\nrm -r "$SANDBOX"\n`;
  const { code, stdout, stderr } = await box.exec('sh', ['-c', script]);
  assert.equal(code, 0, stdout + stderr);
  assert.match(stdout, /create +skill:hello → claude/);
  assert.match(stdout, /Applied 1, failed 0/);
  assert.deepEqual(await box.snapshot(), before);
});
