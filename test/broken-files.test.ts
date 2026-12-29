import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Sandbox, TARGETS } from './sandbox.ts';

const VALUE = 'q8Zr2LmX0pTn4Vb7';
const MANIFEST =
  TARGETS +
  '\n[targets.web]\ntool = "claude"\ndir = "~/web"\nscope = "project"\n' +
  '\n[[mcp]]\nname = "m"\ncommand = "x"\nto = ["claude", "codex"]\n' +
  '\n[[hook]]\nname = "h"\nevents = ["Stop"]\ncommand = "x"\nto = ["claude", "web"]\n';

const BROKEN_JSON = [
  `{"env":{"K":"${VALUE}"x}}`,
  `{"K": ${VALUE}}`,
  `{"K":"${VALUE}\n"}`,
  `["${VALUE}"]`,
];
const BROKEN_TOML = [`[a]\nK = "${VALUE}" oops\n`, `${VALUE}\n`];

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
  await box.write('loadout.toml', MANIFEST);
  await mkdir(box.path('state'));
});

afterEach(() => box.dispose());

describe('a file that can not be parsed is named, never quoted', () => {
  const FILES: Record<string, { contents: string[]; code: number; commands: string[][] }> = {
    '.claude/settings.json': {
      contents: BROKEN_JSON,
      code: 1,
      commands: [['plan'], ['status'], ['apply'], ['toggle', 'hook:h', 'web', 'off']],
    },
    '.codex/config.toml': {
      contents: BROKEN_TOML,
      code: 1,
      commands: [['plan'], ['apply'], ['import', '--secrets', 'env'], ['status', '--unmanaged']],
    },
    'web/.claude/settings.local.json': { contents: BROKEN_JSON, code: 1, commands: [['plan']] },
    'state/state.json': { contents: BROKEN_JSON.slice(0, 3), code: 1, commands: [['plan']] },
    'loadout.toml': {
      contents: BROKEN_TOML,
      code: 65,
      commands: [['plan'], ['apply'], ['prune'], ['adopt', 'x', '--into', 'y']],
    },
  };
  for (const [file, { contents, code, commands }] of Object.entries(FILES))
    for (const command of commands)
      test(`${file}, by ${command.join(' ')}`, async () => {
        for (const content of contents) {
          await box.write(file, content);
          const before = await box.snapshot();
          const result = await box.cli(...command);
          const output = result.stdout + result.stderr;
          assert.equal(result.code, code, output);
          assert.ok(!output.includes(VALUE), 'quotes the file');
          assert.match(output, /^[^\n]*(invalid (JSON|TOML)|must be a JSON object)[^\n]*\n$/);
          if (code === 1) assert.ok(output.includes(file), output);
          assert.deepEqual(await box.snapshot(), before);
        }
      });

  test('import, for JSON settings', async () => {
    for (const content of BROKEN_JSON.slice(0, 3)) {
      await box.write('.claude/settings.json', content);
      const { code, stdout, stderr } = await box.cli('import', '--secrets', 'env');
      assert.equal(code, 1);
      assert.match(stderr, /^[^\n]*settings\.json: invalid JSON[^\n]*\n$/);
      assert.ok(!(stdout + stderr).includes(VALUE));
    }
  });

  test('capture, before it stores or writes anything', async () => {
    const Stop = [{ hooks: [{ type: 'command', command: `X_TOKEN=${VALUE} other` }] }];
    await box.write('.claude/settings.json', JSON.stringify({ hooks: { Stop } }));
    await box.write('.codex/config.toml', BROKEN_TOML[0]!);
    const before = await box.snapshot();
    const { code, stderr } = await box.cli(
      'capture',
      'hook:other',
      'claude',
      '--secrets',
      'keychain',
    );
    assert.equal(code, 1, stderr);
    assert.match(stderr, /config\.toml: invalid TOML/);
    assert.deepEqual(await box.snapshot(), before);
  });

  test('restore, before it puts anything back', async () => {
    const hook = (command: string) =>
      `${TARGETS}\n[[hook]]\nname = "h"\nevents = ["Stop"]\ncommand = "${command}"\nto = ["claude", "claude-work"]\n`;
    for (const command of ['one', 'two']) {
      await box.write('loadout.toml', hook(command));
      assert.equal((await box.cli('apply')).code, 0);
    }
    const good = await box.read('.claude/settings.json');
    for (const [file, content, code] of [
      ['.claude/settings.json', BROKEN_JSON[0]!, 1],
      ['loadout.toml', BROKEN_TOML[0]!, 65],
      ['loadout.toml', `include = ["work.toml"]\n${hook('two')}`, 65],
    ] as const) {
      await box.write('work.toml', BROKEN_TOML[0]!);
      await box.write(file, content);
      const before = await box.snapshot();
      const result = await box.cli('restore', 'latest');
      assert.equal(result.code, code, result.stdout + result.stderr);
      assert.match(result.stdout + result.stderr, /^[^\n]*invalid (JSON|TOML)[^\n]*\n$/);
      assert.deepEqual(await box.snapshot(), before);
      await box.write('.claude/settings.json', good);
      await box.write('loadout.toml', hook('two'));
    }
    await rm(box.path('loadout.toml'));
    assert.equal((await box.cli('restore', 'latest')).code, 0);
  });

  for (const version of [1, 2, 3])
    test(`state of version ${version} without what it is for`, async () => {
      await box.write('state/state.json', JSON.stringify({ version }));
      const { code, stderr } = await box.cli('plan');
      assert.equal(code, 1);
      assert.match(stderr, /^[^\n]*state\.json[^\n]*\n$/);
    });

  test('an included manifest', async () => {
    await box.write('loadout.toml', `include = ["work.toml"]\n${MANIFEST}`);
    await box.write('work.toml', BROKEN_TOML[0]!);
    const { code, stderr } = await box.cli('plan');
    assert.equal(code, 65);
    assert.match(stderr, /^[^\n]*work\.toml[^\n]*invalid TOML \(line 2, column \d+\)\n$/);
  });

  test('a journal', async () => {
    assert.equal((await box.cli('apply')).code, 0);
    const [run] = JSON.parse((await box.cli('history', '--json')).stdout).runs;
    await box.write(`state/backups/${run.id}/journal.json`, BROKEN_JSON[1]!);
    const { stdout, stderr } = await box.cli('restore', run.id);
    assert.ok(!(stdout + stderr).includes(VALUE));
    assert.doesNotMatch(stderr, /^ +at /m);
  });

  test('says where the mistake is when the parser knows', async () => {
    await box.write('.codex/config.toml', BROKEN_TOML[0]!);
    assert.match(
      (await box.cli('plan')).stderr,
      /config\.toml: invalid TOML \(line 2, column \d+\)/,
    );
    await box.write('.codex/config.toml', '');
    await box.write('.claude/settings.json', BROKEN_JSON[0]!);
    assert.match(
      (await box.cli('plan')).stderr,
      /settings\.json: invalid JSON \(line 1, column \d+\)/,
    );
  });
});
