import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { withLock } from '../src/lock.ts';
import { Sandbox, TARGETS } from './sandbox.ts';

const SKILL = (name: string, to = '["claude"]') =>
  `\n[[skill]]\nname = "${name}"\nfrom = "mine"\nto = ${to}\n`;

const FAKE_VALUE = 'q8Zr2LmX0pTn4Vb7';

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
  await box.write('src/skills/alpha/SKILL.md', '# alpha\n');
  await box.write('src/skills/beta/SKILL.md', '# beta\n');
  await box.write('loadout.toml', TARGETS + SKILL('alpha') + SKILL('beta'));
});

afterEach(() => box.dispose());

const assertUntouchedBy = async (...args: string[]) => {
  const before = await box.snapshot();
  const result = await box.cli(...args);
  assert.deepEqual(await box.snapshot(), before, `${args.join(' ')} changed something`);
  return result;
};

test('a word that is not a command is refused, whatever it is called', async () => {
  for (const word of ['nope', 'constructor', 'toString', '__proto__']) {
    const { code, stderr } = await box.cli(word);
    assert.equal(code, 64, stderr);
    assert.ok(stderr.startsWith(`Unknown command: ${word}`), stderr);
  }
});

describe('--dry-run previews and writes nothing', () => {
  for (const extra of [[], ['--only', 'skill:beta'], ['--json']]) {
    test(`apply --dry-run ${extra.join(' ')} prints what plan prints`, async () => {
      const preview = await assertUntouchedBy('apply', '--dry-run', ...extra);
      assert.deepEqual(preview, await box.cli('plan', ...extra));
      assert.equal(preview.code, 0);
      assert.match(preview.stdout, /skill:beta/);
      assert.equal(/skill:alpha/.test(preview.stdout), !extra.includes('--only'));
    });
  }

  test('apply --dry-run exits 2 when something is blocked, like plan', async () => {
    await box.write('.claude/skills/alpha/SKILL.md', '# someone else\n');
    const preview = await assertUntouchedBy('apply', '--dry-run');
    assert.equal(preview.code, 2);
    assert.match(preview.stdout, /conflict/);
  });

  test('toggle off --dry-run shows the edit and the removal', async () => {
    assert.equal((await box.cli('apply')).code, 0);
    const preview = await assertUntouchedBy('toggle', 'alpha', 'claude', 'off', '--dry-run');
    assert.equal(preview.code, 0);
    assert.match(
      preview.stdout,
      /skill:alpha → claude: would be off {2}\(to: \["claude"\] → \[\]\)/,
    );
    assert.match(preview.stdout, /remove +skill:alpha → claude/);
    assert.doesNotMatch(preview.stdout, /Applied|Undo with|skill:beta/);
  });

  test('toggle on --dry-run --json lists the entries under dryRun', async () => {
    const preview = await assertUntouchedBy(
      'toggle',
      'alpha',
      'codex',
      'on',
      '--dry-run',
      '--json',
    );
    const output = JSON.parse(preview.stdout);
    assert.equal(output.dryRun, true);
    assert.deepEqual(output.toggle.after, ['claude', 'codex']);
    assert.deepEqual(
      output.entries.map((entry: any) => `${entry.action} ${entry.resource}@${entry.target}`),
      ['create skill:alpha@claude', 'create skill:alpha@codex'],
    );
  });

  test('toggle --no-apply --dry-run only shows the edit', async () => {
    const preview = await assertUntouchedBy(
      ...['toggle', 'alpha', 'codex', 'on', '--no-apply', '--dry-run'],
    );
    assert.match(preview.stdout, /would be on/);
    assert.doesNotMatch(preview.stdout, /create/);
  });

  test('import --write --dry-run is the preview, and says when --write would refuse', async () => {
    await box.write(
      '.claude/.claude.json',
      JSON.stringify({
        mcpServers: { ctx: { command: 'x', args: ['--token', FAKE_VALUE] } },
      }),
    );
    const args = ['import', '--write', '--secrets', 'keychain'];
    const preview = await assertUntouchedBy(...args, '--dry-run');
    assert.equal(preview.code, 0);
    assert.equal(preview.stdout, (await box.cli('import', '--secrets', 'keychain')).stdout);
    assert.match(preview.stderr, /already exists; --write needs --force/);

    const forced = await assertUntouchedBy(...args, '--force', '--dry-run');
    assert.doesNotMatch(forced.stderr, /needs --force/);
  });

  test('a preview does not wait for a writer', async () => {
    await withLock(box.path('state'), 'apply', async () => {
      const started = Date.now();
      assert.equal((await box.cli('apply', '--dry-run')).code, 0);
      assert.equal((await box.cli('toggle', 'alpha', 'claude', 'off', '--dry-run')).code, 0);
      assert.ok(Date.now() - started < 8_000);
    });
  });
});

describe('arguments a command does not know', () => {
  const REJECTED: [string[], string][] = [
    [['agent', 'extract', 'w', '--out', 'w.md', '--dry-run'], '--dry-run'],
    [['secret', 'set', 'x', '--dry-run'], '--dry-run'],
    [['status', '--only', 'skill:alpha'], '--only'],
    [['apply', '--no-apply'], '--no-apply'],
    [['toggle', 'alpha', 'claude', 'off', '--only', 'skill:alpha'], '--only'],
    [['release', 'alpha', '--no-apply'], '--no-apply'],
    [['adopt', '.claude/skills/x', '--into', 'src', '--only', 'x'], '--only'],
    [['capture', 'mcp:x', 'claude', '--only', 'x'], '--only'],
    [['prune', '--write'], '--write'],
    [['history', '--dry-run'], '--dry-run'],
    [['restore', 'latest', '--force'], '--force'],
  ];
  for (const [args, flag] of REJECTED) {
    test(`${args.join(' ')} is refused`, async () => {
      await box.write('.claude/agents/w.md', '---\nname: w\ndescription: d\n---\nhi\n');
      assert.equal((await box.cli('apply')).code, 0);
      const { code, stdout, stderr } = await assertUntouchedBy(...args);
      assert.equal(code, 64);
      assert.equal(stdout, '');
      assert.match(stderr, new RegExp(`loadout ${args[0]} does not take ${flag}`));
      assert.match(stderr, /takes: .*--manifest/);
    });
  }

  for (const command of ['apply', 'plan']) {
    test(`${command} skill:alpha points to --only instead of touching everything`, async () => {
      const { code, stderr } = await assertUntouchedBy(command, 'skill:alpha');
      assert.equal(code, 64);
      assert.match(stderr, /--only skill:alpha/);
    });
  }

  test('one argument too many is refused', async () => {
    for (const args of [
      ['status', 'claude'],
      ['import', 'claude'],
      ['toggle', 'alpha', 'claude', 'off', 'codex'],
      ['restore', 'latest', 'skill:alpha'],
    ]) {
      const { code, stderr } = await assertUntouchedBy(...args);
      assert.equal(code, 64, args.join(' '));
      assert.match(stderr, /unexpected argument/);
    }
  });

  test('a secret passed as an argument is refused without echoing it', async () => {
    const { code, stdout, stderr } = await assertUntouchedBy('secret', 'set', 'x', 's3cr3t-value');
    assert.equal(code, 64);
    assert.doesNotMatch(stdout + stderr, /s3cr3t/);
    assert.match(stderr, /pipe the value in/i);
  });

  test('secret set --dry-run does not wait for stdin', async () => {
    const bin = path.resolve(import.meta.dirname, '../bin/loadout.js');
    const child = spawn(process.execPath, [bin, 'secret', 'set', 'x', '--dry-run'], {
      env: { ...process.env, HOME: box.home, LOADOUT_KEYCHAIN_FILE: box.path('keychain.json') },
      timeout: 10_000,
    });
    assert.equal(await new Promise((resolve) => child.on('exit', resolve)), 64);
  });
});

test('the calls the Herdr mod makes keep working', async () => {
  const ok = async (...args: string[]) => {
    const result = await box.cli(...args, '--json');
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
    return JSON.parse(result.stdout);
  };
  await ok('status');
  await ok('apply');
  const { run } = await ok('toggle', 'skill:alpha', 'claude', 'off');
  await ok('release', 'skill:beta', 'claude');
  await ok('history');
  await ok('restore', run);
});
