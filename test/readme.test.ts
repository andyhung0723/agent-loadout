import assert from 'node:assert/strict';
import { chmod, readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { parseManifest, type Resource } from '../src/manifest.ts';
import { Sandbox } from './sandbox.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (file: string) => readFile(path.join(ROOT, file), 'utf8');

const READMES = [
  {
    file: 'README.md',
    text: await read('README.md'),
    manifest: '## Manifest',
    sources: '### Skills, commands, agents and instructions',
    sandbox: '### Try it without touching your accounts',
    secret: '### Add a secret',
  },
  {
    file: 'README.zh-TW.md',
    text: await read('README.zh-TW.md'),
    manifest: '## Manifest',
    sources: '### Skill、command、agent 和 instructions',
    sandbox: '### 先試試看，不動到你的帳號',
    secret: '### 新增 secret',
  },
];

function firstBlock(text: string, heading: string, language: string): string {
  const start = text.indexOf(`\n${heading}\n`);
  const block = new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\`\`\``).exec(text.slice(start));
  assert.ok(start >= 0 && block, `no ${language} block under "${heading}"`);
  return block[1]!;
}

function blocks(text: string): { language: string; code: string }[] {
  const fences = text.matchAll(/^ *```(?!mermaid)(\w+)\n([\s\S]*?)^ *```/gm);
  return [...fences].map(([, language, code]) => ({ language: language!, code: code! }));
}

/** Settings examples have comments in the language of the README, so only the rest is compared. */
const comparable = (text: string) =>
  blocks(text).map(({ language, code }) =>
    language === 'bash' ? code : code.replace(/(^|\s+)# .*$/gm, '').trim(),
  );

const kindsOf = (resources: Resource[]) => [...new Set(resources.map(({ kind }) => kind))].sort();

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(() => box.dispose());

test('every README shows the same commands, settings and sections', () => {
  const [english, ...others] = READMES.map(({ text }) => ({
    code: comparable(text),
    sections: [...text.matchAll(/^#+(?= )/gm)].map(([level]) => level),
  }));
  assert.ok(english!.code.length > 0);
  for (const other of others) assert.deepEqual(other, english);
});

for (const { file, text, ...headings } of READMES)
  describe(file, () => {
    // zsh, the default shell on macOS, passes a pasted "# comment" to the command as arguments
    test('has no comments in its commands', () => {
      const commands = blocks(text).filter(({ language }) => language === 'bash');
      assert.ok(commands.length > 0);
      for (const { code } of commands) assert.doesNotMatch(code, /(^|\s)#\s/m);
    });

    test('has manifest examples that load as they are', () => {
      const main = firstBlock(text, headings.manifest, 'toml');
      const { targets, resources } = parseManifest(main, box.home);
      assert.ok(targets.length >= 2);
      const kinds = ['hook', 'marketplace', 'mcp', 'plugin', 'skill'];
      assert.deepEqual(kindsOf(resources), kinds);

      const sources = firstBlock(text, headings.sources, 'toml');
      const { resources: files } = parseManifest(main + sources, box.home);
      assert.deepEqual(kindsOf(files), ['agent', 'command', ...kinds, 'instructions'].sort());
    });

    test('has sandbox steps that can be pasted whole and leave the real home alone', async () => {
      await box.write(
        'bin/loadout',
        `#!/bin/sh\nexec "${process.execPath}" "${ROOT}/bin/loadout.js" "$@"\n`,
      );
      await chmod(box.path('bin/loadout'), 0o755);
      await box.write('.claude/skills/mine/SKILL.md', '# mine\n');
      const before = await box.snapshot();

      const steps = firstBlock(text, headings.sandbox, 'bash');
      const script = `PATH="${box.path('bin')}:$PATH"\nset -e\n${steps}\ntest -L "$SANDBOX/.claude/skills/hello"\nrm -r "$SANDBOX"\n`;
      const { code, stdout, stderr } = await box.exec('sh', ['-c', script]);
      assert.equal(code, 0, stdout + stderr);
      assert.match(stdout, /create +skill:hello → claude/);
      assert.match(stdout, /Applied 1, failed 0/);
      assert.deepEqual(await box.snapshot(), before);
    });

    test('names a stored secret the way "secret set" stores it', async () => {
      const [, name] = /loadout secret set (\S+)/.exec(firstBlock(text, headings.secret, 'bash'))!;
      const set = `printf made-up | "${process.execPath}" "${ROOT}/bin/loadout.js" secret set ${name}`;
      assert.equal((await box.exec('sh', ['-c', set])).code, 0);

      const { targets } = parseManifest(firstBlock(text, headings.manifest, 'toml'), box.home);
      const target = `[targets.${targets[0]!.name}]\ntool = "claude"\ndir = "~/.claude"\n`;
      await box.write('loadout.toml', target + firstBlock(text, '## Secrets', 'toml'));
      const { code, stdout } = await box.cli('plan');
      assert.equal(code, 0, stdout);
    });
  });
