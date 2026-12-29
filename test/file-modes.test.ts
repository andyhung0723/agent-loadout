import assert from 'node:assert/strict';
import fs, { chmod, mkdir, stat, symlink } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { writeAtomic } from '../src/documents.ts';
import { Sandbox, TARGETS } from './sandbox.ts';

const MCP = (name: string, value: string, to: string) =>
  `\n[[mcp]]\nname = "${name}"\ncommand = "x"\nenv = { API_KEY = "${value}" }\nto = ["${to}"]\n`;
const SECRET = '${keychain:agent-loadout/k}';

let box: Sandbox;

before(() => {
  process.umask(0o022);
});

beforeEach(async () => {
  box = await Sandbox.create();
  await box.write('keychain.json', JSON.stringify({ 'agent-loadout/k': 'r3solved-value' }));
});

afterEach(() => box.dispose());

const mode = async (file: string) => ((await stat(box.path(file))).mode & 0o777).toString(8);

describe('files loadout creates', () => {
  test('a new profile config is readable only by its owner', async () => {
    await box.write('loadout.toml', TARGETS + MCP('m', SECRET, 'codex'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('.codex/config.toml'), /r3solved-value/);
    assert.equal(await mode('.codex/config.toml'), '600');
  });

  test('a new local project config is readable only by its owner', async () => {
    await mkdir(box.path('web/.git'), { recursive: true });
    await box.write(
      'loadout.toml',
      TARGETS +
        '\n[targets.web]\ntool = "claude"\ndir = "~/web"\nscope = "project"\n' +
        `\n[[hook]]\nname = "h"\nevents = ["Stop"]\ncommand = "x ${SECRET}"\nto = ["web"]\n`,
    );
    assert.equal((await box.cli('apply')).code, 0);
    assert.equal(await mode('web/.claude/settings.local.json'), '600');
  });

  for (const [visibility, expected] of [
    ['local', '600'],
    ['shared', '644'],
  ] as const) {
    test(`a generated agent in a ${visibility} project has mode ${expected}, also when restored`, async () => {
      const agent = (name: string, to: string) =>
        `\n[[agent]]\nname = "${name}"\npath = "~/src/${name}.md"\nto = ["${to}"]\n`;
      const targets =
        TARGETS +
        `\n[targets.web]\ntool = "claude"\ndir = "~/web"\nscope = "project"\nvisibility = "${visibility}"\n`;
      for (const name of ['worker', 'solo']) {
        await box.write(`src/${name}.md`, `---\nname: ${name}\ndescription: d\n---\n\nbody\n`);
      }
      await mkdir(box.path('web/.git'), { recursive: true });
      await box.write('loadout.toml', targets + agent('worker', 'web') + agent('solo', 'codex'));
      assert.equal((await box.cli('apply')).code, 0);
      assert.equal(await mode('web/.claude/agents/worker.md'), expected);
      assert.equal(await mode('.codex/agents/solo.toml'), '600');

      await box.write('loadout.toml', targets);
      const dropped = JSON.parse((await box.cli('apply', '--json')).stdout);
      assert.equal((await box.cli('restore', dropped.run)).code, 0);
      assert.equal(await mode('web/.claude/agents/worker.md'), expected);
      assert.equal(await mode('.codex/agents/solo.toml'), '600');
    });
  }

  test('a new manifest from import --write is readable only by its owner', async () => {
    assert.equal((await box.cli('import', '--write')).code, 0);
    assert.equal(await mode('loadout.toml'), '600');
  });

  test('a file the team commits keeps the usual mode', async () => {
    await mkdir(box.path('web/.git'), { recursive: true });
    await box.write(
      'loadout.toml',
      TARGETS +
        '\n[targets.web]\ntool = "claude"\ndir = "~/web"\nscope = "project"\nvisibility = "shared"\n' +
        MCP('m', 'plain', 'web'),
    );
    assert.equal((await box.cli('apply')).code, 0);
    assert.equal(await mode('web/.mcp.json'), '644');
  });
});

describe('files that already exist', () => {
  test('keep their mode; one others can read is reported when it receives a secret', async () => {
    await box.write('.codex/config.toml', 'model = "x"\n');
    await box.write('loadout.toml', TARGETS + MCP('m', SECRET, 'codex'));
    for (const command of ['plan', 'apply', 'plan']) {
      const { stdout } = await box.cli(command);
      assert.match(stdout, /⚠ .*~\/\.codex\/config\.toml.*chmod 600 ~\/\.codex\/config\.toml/);
      assert.doesNotMatch(stdout, /r3solved/);
    }
    assert.equal(await mode('.codex/config.toml'), '644');

    await chmod(box.path('.codex/config.toml'), 0o600);
    assert.doesNotMatch((await box.cli('plan')).stdout, /chmod/);
  });

  test('the suggested command survives a path with spaces', async () => {
    await box.write('my tools; x/.codex/config.toml', 'model = "x"\n');
    await box.write(
      'loadout.toml',
      '[targets.odd]\ntool = "codex"\ndir = "~/my tools; x/.codex"\n' + MCP('m', SECRET, 'odd'),
    );
    const command = /run: (chmod .*)/.exec((await box.cli('plan')).stdout)?.[1] ?? 'exit 9';
    assert.equal((await box.exec('sh', ['-c', command])).code, 0, command);
    assert.equal(await mode('my tools; x/.codex/config.toml'), '600');
  });

  for (const [title, dir] of [
    ['the same path', '~'],
    ['a linked path', '~/shortcut'],
  ] as const)
    test(`refuse a secret when a shared target writes the same file through ${title}`, async () => {
      await symlink(box.path('.'), box.path('shortcut'));
      const hook = (name: string, command: string, to: string) =>
        `\n[[hook]]\nname = "${name}"\nevents = ["Stop"]\ncommand = "${command}"\nto = ["${to}"]\n`;
      await box.write(
        'loadout.toml',
        TARGETS +
          `\n[targets.home]\ntool = "claude"\ndir = "${dir}"\nscope = "project"\nvisibility = "shared"\n` +
          hook('team', 'lint', 'home') +
          hook('mine', `x ${SECRET}`, 'claude'),
      );
      const { code, stdout } = await box.cli('apply');
      assert.equal(code, 2, stdout);
      assert.match(stdout, /unresolved +hook:mine → claude/);
      assert.doesNotMatch(await box.read('.claude/settings.json'), /r3solved/);
    });

  test('are not reported without a secret', async () => {
    await box.write('.codex/config.toml', 'model = "x"\n');
    await box.write('loadout.toml', TARGETS + MCP('m', 'plain', 'codex'));
    assert.doesNotMatch((await box.cli('plan')).stdout, /chmod/);
  });

  test('a private file is never readable by others while it is being rewritten', async () => {
    await box.write('private.json', '{}');
    await chmod(box.path('private.json'), 0o600);
    await box.write(`private.json.loadout-${process.pid}.tmp`, 'left by an interrupted run');

    const { writeFile } = fs;
    const createdWith: string[] = [];
    mock.method(fs, 'writeFile', async (...args: Parameters<typeof writeFile>) => {
      await writeFile(...args);
      createdWith.push(((await stat(String(args[0]))).mode & 0o777).toString(8));
    });
    syncBuiltinESMExports();
    try {
      await writeAtomic(box.path('private.json'), '{"a":1}');
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(createdWith, ['600']);
    assert.equal(await box.read('private.json'), '{"a":1}');
    assert.equal(await mode('private.json'), '600');
  });
});
