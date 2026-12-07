import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Sandbox, TARGETS } from './sandbox.ts';

const run = promisify(execFile);
const BIN = path.resolve(import.meta.dirname, '../bin/loadout.js');

describe('--help after a command', () => {
  let box: Sandbox;
  const cli = (...args: string[]) =>
    run(
      process.execPath,
      [BIN, ...args, '--manifest', box.path('loadout.toml'), '--state', box.path('state.json')],
      { env: { ...process.env, HOME: box.home, NO_COLOR: '1' } },
    );

  beforeEach(async () => {
    box = await Sandbox.create();
    await mkdir(box.path('src/skills/review'), { recursive: true });
    await box.write(
      'loadout.toml',
      TARGETS + `[[skill]]\nname = "review"\nfrom = "mine"\nto = ["claude"]\n`,
    );
  });

  afterEach(() => box.dispose());

  const assertUntouched = async () => {
    await assert.rejects(lstat(box.path('.claude/skills/review')));
    await assert.rejects(lstat(box.path('state.json')));
    await assert.rejects(lstat(box.path('backups')));
    assert.deepEqual((await readdir(box.home)).sort(), [
      '.claude',
      '.claude-work',
      '.codex',
      'loadout.toml',
      'src',
    ]);
    const { stdout } = await cli('plan', '--json');
    assert.deepEqual(
      JSON.parse(stdout).entries.map(
        (entry: any) => `${entry.action} ${entry.resource}@${entry.target}`,
      ),
      ['create skill:review@claude'],
    );
  };

  for (const flag of ['--help', '-h']) {
    test(`apply ${flag} prints usage and applies nothing`, async () => {
      const { stdout } = await cli('apply', flag);
      assert.match(stdout, /^Usage: loadout <command>/);
      await assertUntouched();
    });
  }

  test('restore latest --help prints usage instead of restoring', async () => {
    const { stdout } = await cli('restore', 'latest', '--help');
    assert.match(stdout, /^Usage: loadout <command>/);
    await assertUntouched();
  });
});
