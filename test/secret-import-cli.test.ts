import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { findSecretsIn } from '../src/secret-scan.ts';
import { Sandbox } from './sandbox.ts';

const VALUE = 'q8Zr2LmX0pTn4Vb7';
const OTHER = 'w3Ye9KdQ6sHu1Rc5';
const LETTERS = 'abcdefghijkl';
const RANDOM = 'aZ9xQ2mW7rT4yU1iO8pL5kJ3hG6fD0sA';

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(() => box.dispose());

const install = (servers: Record<string, unknown>) =>
  box.write('.claude/.claude.json', JSON.stringify({ mcpServers: servers }));

const assertAbsent = (value: string, text: string, where: string) =>
  assert.ok(!text.includes(value), `${value} shows up in ${where}`);

describe('a hook is named without its secrets', () => {
  const HOOKS: Record<string, [command: string, secret: string, name: string]> = {
    'an environment variable first': [`API_KEY=${VALUE} notify --fast`, VALUE, 'notify'],
    'a key in a URL': [`curl https://x.test/send?token=${VALUE}`, VALUE, 'curl'],
    'a random path segment': [`curl https://hooks.test/T0/B0/${RANDOM}`, RANDOM, 'curl'],
    'a script with a key': [`~/bin/notify.sh --token ${VALUE}`, VALUE, 'notify'],
    'a key that looks like a path': [`notify --token ab/${VALUE}`, VALUE, 'notify'],
    'a key repeated in a file name': [
      `API_KEY=${VALUE} run --output reports/${VALUE}.json`,
      VALUE,
      'run',
    ],
    'a lowercase key repeated in a file name': [
      `curl -H 'X-Api-Key: ${LETTERS}' -o reports/${LETTERS}.json`,
      LETTERS,
      'curl',
    ],
    'nothing but a secret': [`API_KEY=${VALUE}`, VALUE, 'hook'],
  };
  for (const [title, [command, secret, name]] of Object.entries(HOOKS)) {
    test(title, async () => {
      const hooks = { Stop: [{ hooks: [{ type: 'command', command }] }] };
      await box.write('.claude/settings.json', JSON.stringify({ hooks }));
      for (const args of [[], ['--json'], ['--write']]) {
        const { stdout, stderr } = await box.cli('import', '--secrets', 'keychain', ...args);
        assertAbsent(secret, stdout + stderr, `import ${args.join(' ')}`);
      }
      const manifest = await box.read('loadout.toml');
      assert.ok(manifest.includes(`name = "${name}"`), manifest);
      const stored = await box.read('keychain.json').catch(() => '{}');
      assertAbsent(secret, Object.keys(JSON.parse(stored)).join(), 'the keychain names');
      assert.equal((await box.cli('apply')).code, 0);
      assertAbsent(secret, await box.read('state/state.json'), 'the state');
      assert.match((await box.cli('plan')).stdout, /Nothing to do/);
    });
  }
});

test('hooks that differ only in a secret, or in a plain URL, get names of their own', async () => {
  const commands = [
    'curl https://hooks.test/alpha',
    'curl https://hooks.test/beta',
    `curl https://hooks.test/send?token=${VALUE}`,
    `curl https://hooks.test/send?token=${OTHER}`,
  ];
  const Stop = commands.map((command) => ({ hooks: [{ type: 'command', command }] }));
  await box.write('.claude/settings.json', JSON.stringify({ hooks: { Stop } }));
  await box.write('loadout.toml', '[targets.claude]\ntool = "claude"\ndir = "~/.claude"\n');
  const listed = JSON.parse((await box.cli('status', '--unmanaged', '--json')).stdout);
  assert.deepEqual(
    listed.unmanaged.map((item: any) => item.name),
    ['alpha', 'beta', 'curl', 'curl-2'],
  );
  for (const name of ['curl', 'curl-2']) {
    const { code, stdout, stderr } = await box.cli(
      'capture',
      `hook:${name}`,
      'claude',
      '--secrets',
      'keychain',
    );
    assert.equal(code, 0, stderr);
    for (const secret of [VALUE, OTHER]) assertAbsent(secret, stdout + stderr, 'capture');
  }
  assert.match((await box.cli('plan')).stdout, /Nothing to do/);
});

test('a database password is no name for a hook, even when the user has the same one', async () => {
  const command = 'pg_dump postgresql://postgres:postgres@localhost/postgres';
  await box.write(
    '.claude/settings.json',
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }),
  );
  const { stdout } = await box.cli('import', '--secrets', 'keychain');
  assert.match(stdout, /name = "pg_dump"/);
  assert.match(stdout, /agent-loadout\/pg_dump\}/);
});

test('a generated name does not take the name of another hook', async () => {
  const commands = [
    `curl https://hooks.test/send?token=${VALUE}`,
    `curl https://hooks.test/send?token=${OTHER}`,
    'curl-claude',
  ];
  const Stop = commands.map((command) => ({ hooks: [{ type: 'command', command }] }));
  await box.write('.claude/settings.json', JSON.stringify({ hooks: { Stop } }));
  await box.cli('import', '--write', '--secrets', 'keychain');
  const plan = await box.cli('plan', '--json');
  assert.equal(plan.code, 0, plan.stderr);
  assert.deepEqual(
    JSON.parse(plan.stdout).entries.map((entry: any) => `${entry.action} ${entry.resource}`),
    ['adopt hook:curl-claude', 'adopt hook:curl-claude-2', 'adopt hook:curl-claude-3'],
  );
});

test('a server whose name has spaces still gets a reference that resolves', async () => {
  await install({ 'My } Server': { command: 'x', env: { API_KEY: VALUE } } });
  await box.cli('import', '--write', '--secrets', 'keychain');
  assertAbsent(VALUE, await box.read('loadout.toml'), 'the manifest');
  const plan = JSON.parse((await box.cli('plan', '--json')).stdout);
  assert.deepEqual(
    plan.entries.map((entry: any) => entry.action),
    ['adopt'],
  );
});

test('a reference is not named after a header that contains another secret', async () => {
  const args = ['-H', `X-Api-Key: ${LETTERS}`, '-H', `X-${LETTERS}-Token: ${VALUE}`];
  await install({ demo: { command: 'x', args } });
  const { stdout, stderr } = await box.cli('import', '--secrets', 'keychain');
  assertAbsent(LETTERS, stdout + stderr, 'import');
});

test('an import that cannot be written leaves the keychain alone', async () => {
  await install({ demo: { command: 'x', env: { API_KEY: VALUE }, extra: null } });
  await box.write('keychain.json', JSON.stringify({ 'agent-loadout/demo': 'older' }));
  assert.notEqual((await box.cli('import', '--write', '--secrets', 'keychain')).code, 0);
  assert.deepEqual(await box.readJson('keychain.json'), { 'agent-loadout/demo': 'older' });
  await assert.rejects(box.read('loadout.toml'));
});

describe('a value whose limits are unclear is hidden and flagged, not cut', () => {
  const UNCLEAR: Record<string, [server: Record<string, unknown>, parts: string[]]> = {
    'a short literal next to a variable in a URL password': [
      { type: 'http', url: 'https://u:${VAR}abc123@x.test/mcp' },
      ['abc123'],
    ],
    'a quote that never closes': [
      { command: 'sh', args: ['-c', `run; API_KEY="${VALUE} ${RANDOM}`] },
      [VALUE, RANDOM],
    ],
    'a header with two words': [
      { command: 'sh', args: ['-c', `curl -H "X-Auth-Token: ${VALUE} second1" x`] },
      [VALUE, 'second1'],
    ],
  };
  for (const [title, [server, parts]] of Object.entries(UNCLEAR)) {
    test(title, async () => {
      await install({ demo: server });
      for (const args of [[], ['--json']]) {
        const { stdout, stderr } = await box.cli('import', '--secrets', 'keychain', ...args);
        for (const part of parts) assertAbsent(part, stdout + stderr, `import ${args.join(' ')}`);
        assert.match(stdout, /<hidden: \d+ characters>/);
      }
    });
  }
});

function timed(label: string, text: string): void {
  const started = performance.now();
  findSecretsIn(text);
  const elapsed = Math.round(performance.now() - started);
  assert.ok(elapsed < 300, `${JSON.stringify(label)} took ${elapsed} ms`);
}

test('crafted strings do not stall the scan', { timeout: 30_000 }, () => {
  const LENGTH = 20_000;
  const SEEDS = [
    ...['a', 'a-', 'a+', '${', '${A:-', '$(', '://', 'a://b:', '?token=a', 'token=', 'token="'],
    ...[
      '"token:',
      '"token:   ',
      '--token ',
      '"token: ',
      'token=\\"',
      'Bearer ',
      '"',
      "'",
      '\\',
      'token:   ',
      'A1b2',
    ],
  ];
  for (const seed of SEEDS) {
    timed(seed, `token=x ${seed.repeat(LENGTH / seed.length)}`);
  }
  for (const start of ['"token:', 'token:', 'token=', '--token', 'a://b:', '"token: x']) {
    timed(start, start + ' '.repeat(LENGTH));
  }
});
