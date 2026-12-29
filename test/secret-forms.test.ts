import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Sandbox, TARGETS } from './sandbox.ts';

const A = 'q8Zr2LmX0pTn4Vb7';
const B = 'w3Ye9KdQ6sHu1Rc5';
const ENCODED = 'q8Zr%2FLmX0%2BTn4Vb7%3D';
const RANDOM = 'aZ9xQ2mW7rT4yU1iO8pL5kJ3hG6fD0sA';
const LETTERS = 'AbcdeFGHijkl';

const remote = (url: string, headers?: Record<string, string>) => ({
  type: 'http',
  url,
  ...(headers ? { headers } : {}),
});
const local = (...args: string[]) => ({ command: 'npx', args });
const shell = (script: string) => ({ command: 'sh', args: ['-c', script] });

/** Name → [server, the plaintext that must not show up anywhere]. */
const FORMS: Record<string, [Record<string, unknown>, string[]]> = {
  'a variable next to a key in one URL': [
    remote(`https://x.test/mcp?org=\${ORG}&api_key=${A}`),
    [A],
  ],
  'two secrets in one URL': [remote(`https://x.test/mcp?api_key=${A}&token=${B}`), [A, B]],
  'a percent-encoded key': [remote(`https://x.test/mcp?api_key=${ENCODED}`), [ENCODED]],
  'credentials in a URL': [remote(`https://bob:${A}@x.test/mcp`), [A]],
  'a database connection string': [local('pg-mcp', `postgresql://app:${A}@localhost/app`), [A]],
  'a header passed as an argument': [
    local('mcp-remote', 'https://x.test', '--header', `X-Api-Key: ${A}`),
    [A],
  ],
  'a header without a space': [local('mcp-remote', '--header', `X-Api-Key:${A}`), [A]],
  'an environment variable inside a command': [shell(`API_KEY=${A} run --fast`), [A]],
  'a quoted environment variable inside a command': [shell(`API_KEY="${A}" run`), [A]],
  'a flag inside a command': [shell(`run --verbose --api-key ${A} --token=${B}`), [A, B]],
  'a header inside a command': [shell(`curl -H "X-Api-Key: ${A}" https://x.test`), [A]],
  'a header map written as JSON': [
    { command: 'npx', env: { EXTRA_HEADERS: JSON.stringify({ 'X-Api-Key': A, Version: '1' }) } },
    [A],
  ],
  'the fallback of a variable': [remote(`https://x.test/mcp?api_key=\${KEY:-${A}}`), [A]],
  'a custom authorization scheme': [
    remote('https://x.test', { Authorization: `ApiKey ${A}` }),
    [A],
  ],
  'a URL under a secret name': [
    { command: 'npx', env: { AUTH_URL: `https://x.test/login?api_key=${A}` } },
    [A],
  ],
  'a password that starts like a path': [remote(`https://bob:.${A}@x.test/mcp`), [A]],
  'a percent-encoded parameter name': [remote(`https://x.test/mcp?api%5Fkey=${A}`), [A]],
  'a header after an equals sign': [local('mcp-remote', `--header=X-Api-Key: ${A}`), [A]],
  'the same letters-only key twice': [local('--api-key', LETTERS, LETTERS), [LETTERS]],
  'the same key inside another text': [local('--api-key', LETTERS, `x/${LETTERS}/y`), [LETTERS]],
  'an escaped quote inside a quoted value': [shell(`API_KEY="ab\\"${A}" run`), [A]],
  'a value made of several quoted parts': [
    shell(`API_KEY=${A}'${B}'"${LETTERS}" run`),
    [A, B, LETTERS],
  ],
  'a value that ends with the outer quote': [
    shell(`sh -c "run --token ${A}" next && API_KEY=${B}`),
    [A, B],
  ],
  'a quoted value with more right after it': [shell(`API_KEY="${A}"'${B}' run`), [A, B]],
  'escaped quotes around a value': [shell(`sh -c "API_KEY=\\"${A}\\" run"`), [A]],
  'a header continued in other quotes': [shell(`curl -H 'X-Api-Key: '"${A}" x`), [A]],
  'a header split over two quotes': [shell(`curl -H 'X-Api-Key: ${A}'"${B}" x`), [A, B]],
  'a key after a backslash in single quotes': [shell(`tr '\\' '/' && API_KEY='${A}' run`), [A]],
  'a key after an apostrophe in a comment': [
    shell(`# the user's key\nAPI_KEY='${A}' run # don't log\nrun --token '${B}'`),
    [A, B],
  ],
  'separators inside quotes after a comment': [
    shell(`# the user's keys\nDB_PASSWORD='&${A}' run\nAPI_KEY='${A}&${B}' run`),
    [A, B],
  ],
  'separators inside quotes nested by hand': [
    shell(`sh -c '# don'\\''t log\nAPI_KEY='\\''${A};${B}'\\'' run'`),
    [A, B],
  ],
  'separators in quotes nested with double quotes': [
    shell(`sh -c 'API_KEY='"'"'${A}|${B}'"'"' run'`),
    [A, B],
  ],
  'an escaped apostrophe before a key': [shell(`echo it\\'s; API_KEY='${A}&${B}' run`), [A, B]],
  'an apostrophe inside a key after an escaped one': [
    shell(`echo it\\'s; API_KEY="${A}'${B}" run`),
    [A, B],
  ],
  'JSON with quotes escaped twice': [
    shell(`sh -c "sh -c \\"echo '{\\\\\\"token\\\\\\":\\\\\\"${A}\\\\\\"}'\\""`),
    [A],
  ],
  'a flag kept in a variable': [shell(`args="--token ${A}"; run $args`), [A]],
  'a flag in a list': [shell(`args=(--token "${A}" -x); run "\${args[@]}"`), [A]],
  'a flag before a line break': [shell(`run --token \\\n    ${A}`), [A]],
  'a key in quotes nested by hand': [shell(`sh -c 'API_KEY='\\''${A}'\\'' run'`), [A]],
  'a quote inside a URL password': [local(`postgresql://u:${A}'${B}@h:5432/db`), [A, B]],
  'a lowercase key in another flag': [
    local('--api-key', 'abcdefghijkl', '--mirror=abcdefghijkl'),
    ['abcdefghijkl'],
  ],
  'a lowercase key in a header and in file names': [
    local('--api-key', 'abcdefghijkl', '--header', 'X-Mirror:abcdefghijkl', 'a/run_abcdefghijkl.x'),
    ['abcdefghijkl'],
  ],
  'a lowercase key in the path of a URL': [
    local('--api-key', 'abcdefghijkl', 'https://x.test/u/abcdefghijkl?to=abcdefghijkl'),
    ['abcdefghijkl'],
  ],
  'a password repeated in its own URL': [
    remote('https://bob:abcdefghijkl@x.test/abcdefghijkl?mirror=abcdefghijkl#abcdefghijkl'),
    ['abcdefghijkl'],
  ],
  'a fallback inside a command': [shell(`echo \${API_KEY:-${A}}`), [A]],
  'a variable named like the key': [shell(`API_KEY=${A} run --info $${A}`), [A]],
};

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
});

afterEach(() => box.dispose());

const install = (servers: Record<string, unknown>) =>
  box.write('.claude/.claude.json', JSON.stringify({ mcpServers: servers }));

const assertAbsent = (values: string[], text: string, where: string) => {
  for (const value of values) assert.ok(!text.includes(value), `${value} shows up in ${where}`);
};

describe('import replaces every written form of a secret', () => {
  for (const [form, [server, secrets]] of Object.entries(FORMS)) {
    test(form, async () => {
      await install({ demo: server });
      const original = await box.read('.claude/.claude.json');

      for (const args of [[], ['--json']]) {
        const { stdout, stderr } = await box.cli('import', '--secrets', 'keychain', ...args);
        assertAbsent(secrets, stdout + stderr, `import ${args.join(' ')}`);
        assert.doesNotMatch(stdout, /⚠|hidden/);
      }

      const written = await box.cli('import', '--write', '--secrets', 'keychain');
      assert.equal(written.code, 0, written.stderr);
      assertAbsent(secrets, written.stdout + written.stderr, 'import --write');
      assertAbsent(secrets, await box.read('loadout.toml'), 'the manifest');
      const stored = Object.values(await box.readJson('keychain.json')) as string[];
      for (const secret of secrets) {
        assert.ok(
          stored.some((value) => value.includes(secret)),
          `${secret} was not stored`,
        );
      }

      const plan = JSON.parse((await box.cli('plan', '--json')).stdout);
      assert.deepEqual(
        plan.entries.map((entry: any) => `${entry.action} ${entry.resource}`),
        ['adopt mcp:demo'],
      );
      assert.equal((await box.cli('apply')).code, 0);
      assert.equal(await box.read('.claude/.claude.json'), original);
    });
  }

  test('a marketplace URL with credentials', async () => {
    await box.write(
      '.claude/settings.json',
      JSON.stringify({
        extraKnownMarketplaces: {
          tools: { source: { source: 'git', url: `https://bot:${A}@git.test/tools.git` } },
        },
      }),
    );
    const { stdout } = await box.cli('import', '--secrets', 'keychain');
    assert.match(stdout, /\[\[marketplace\]\]/);
    assertAbsent([A], stdout, 'import');
  });
});

describe('capture replaces every written form of a secret', () => {
  for (const [form, [server, secrets]] of Object.entries(FORMS)) {
    test(form, async () => {
      await install({ demo: server });
      await box.write('loadout.toml', TARGETS);
      const args = ['capture', 'mcp:demo', 'claude', '--secrets', 'keychain'];
      const preview = await box.cli(...args, '--dry-run');
      assertAbsent(secrets, preview.stdout + preview.stderr, 'capture --dry-run');
      const captured = await box.cli(...args);
      assert.equal(captured.code, 0, captured.stderr);
      assertAbsent(secrets, captured.stdout + captured.stderr, 'capture');
      assertAbsent(secrets, await box.read('loadout.toml'), 'the manifest');
      assert.match((await box.cli('plan')).stdout, /Nothing to do/);
    });
  }
});

test('a password that is also the user, database and scheme is replaced as a value only', async () => {
  await install({ db: local('pg-mcp', 'postgres://postgres:postgres@localhost/postgres') });
  const { stdout } = await box.cli('import', '--secrets', 'keychain');
  const reference = '${keychain:agent-loadout/db}';
  assert.ok(
    stdout.includes(`"postgres://${reference}:${reference}@localhost/${reference}"`),
    stdout,
  );
});

test('a value that is only hidden is hidden everywhere in the preview', async () => {
  await install({ demo: shell(`run --token ${LETTERS} --out reports/${LETTERS}.json`) });
  for (const args of [[], ['--json']]) {
    const { stdout, stderr } = await box.cli('import', '--secrets', 'keychain', ...args);
    assertAbsent([LETTERS], stdout + stderr, `import ${args.join(' ')}`);
    assert.match(stdout, /reports\/<hidden: 12 characters>\.json/);
  }
});

describe('nothing shows when the quotes around a secret are hard to read', () => {
  const inSingle = (script: string) => `sh -c '${script.replaceAll("'", `'\\''`)}'`;
  const inDouble = (script: string) => `sh -c "${script.replace(/[\\"$`]/g, '\\$&')}"`;
  const HARD: Record<string, string> = {
    'an escaped apostrophe before the value': `echo it\\'s; API_KEY='${A} ${B}' run`,
    'escaped backslashes before the value': inDouble(`echo "\\\\" | run --token="${A}"`),
    'the other quote inside the value': inDouble(
      `echo "\\\\"\necho '\\\\' && API_KEY='${A}"${B}' run`,
    ),
    'quotes with their own escapes': `DB_PASSWORD=$'can\\'t&${A}' run`,
    'a value after a text block': `cat <<'EOF'\nIt's ready\nEOF\nDB_PASSWORD='${A} ${B}' run`,
    'a value after a comment in a case': `case "$x" in a)# don't\n DB_PASSWORD='${A} ${B}' run;; esac`,
    'quotes escaped twice': inDouble(
      inSingle(`sh -c '"'"'API_KEY="${A}'"'"'\\'"'"''"'"'${B}" run'"'"'`),
    ),
  };
  for (const [name, script] of Object.entries(HARD)) {
    test(name, async () => {
      await install({ demo: shell(script) });
      for (const args of [[], ['--json']]) {
        const { stdout, stderr } = await box.cli('import', '--secrets', 'keychain', ...args);
        assertAbsent([A, B], stdout + stderr, `import ${args.join(' ')}`);
      }
      await box.cli('import', '--write', '--secrets', 'keychain');
      assert.match((await box.cli('plan')).stdout, /adopt +mcp:demo/);
    });
  }
});

test('a name that is only hidden does not come back as the name of a reference', async () => {
  await install({
    demo: shell(`run --token ${LETTERS} --${LETTERS}-token=${A} --api-key=${B}`),
  });
  const { stdout } = await box.cli('import', '--secrets', 'keychain');
  assert.ok(!stdout.toLowerCase().includes(LETTERS.toLowerCase()), stdout);
});

test('the backslash of an escaped quote is not part of the key in a URL', async () => {
  await install({ demo: shell(`sh -c "curl \\"https://x.test/mcp?api_key=${A}\\""`) });
  await box.cli('import', '--write', '--secrets', 'keychain');
  assert.deepEqual(Object.values(JSON.parse(await box.read('keychain.json'))), [A]);
});

test('a word used as a password is not replaced inside other words or as a name', async () => {
  const args = ['--password', 'password', '-c', '{"password":"password"}', 'passwords.txt'];
  await install({
    db: { command: 'postgresql-mcp', args, env: { PGPASSWORD: 'postgres', PGUSER: 'postgres' } },
  });
  const { stdout } = await box.cli('import', '--secrets', 'keychain');
  assert.match(stdout, /command = "postgresql-mcp"/);
  assert.match(stdout, /"--password", "\$\{keychain:/);
  assert.match(stdout, /"passwords\.txt"/);
  assert.match(stdout, /\\"password\\":\\"\$\{keychain:/);
  assert.doesNotMatch(stdout, /"postgres"/);
});

test('a variable that has the name of a password stays a variable', async () => {
  await install({
    db: local('--password', 'postgres', '--user', '${postgres}', '${postgres:-me}'),
  });
  await box.cli('import', '--write', '--secrets', 'keychain');
  assert.match(await box.read('loadout.toml'), /"\$\{postgres\}", "\$\{postgres:-me\}"/);
  assert.match((await box.cli('plan')).stdout, /adopt +mcp:db/);
});

describe('values that only point at a secret are left as they are', () => {
  const KEPT: Record<string, unknown> = {
    variable: remote('https://x.test/mcp?api_key=${MY_LONG_KEY_NAME}'),
    header: remote('https://x.test', { Authorization: 'Bearer ${MY_LONG_TOKEN_NAME}' }),
    scheme: remote('https://x.test', { Authorization: 'ApiKey ${MY_LONG_TOKEN_NAME}' }),
    argument: local('mcp-remote', '--header', 'Authorization:${MY_LONG_AUTH_HEADER}'),
    script: shell('API_KEY=$MY_LONG_KEY_NAME run --token=$my_long_token --password "$MY_PASSWORD"'),
    command: shell('API_KEY=$(cat ~/.config/long-key-file) run'),
    file: { command: 'x', env: { GH_TOKEN_FILE: '~/.config/gh/token', AUTH_ENABLED: 'true' } },
    limit: { command: 'x', args: ['--max-tokens', '4096000000'], env: { MAX_TOKENS: '128000' } },
    author: shell('git commit --author="Someone Else" --author-email=someone@x.test'),
    prose: shell('echo "Checking authentication: please wait" && echo done'),
    'flag after a flag': shell('docker login --password-stdin -uusername'),
    'option after a flag': shell(`curl --anyauth -H 'Accept: application/json' x`),
    'masking with sed': shell(`sed 's/token=.*/token=REDACTED/g' f`),
    'searching for a name': shell(`grep -q 'token=' "$LOG" && echo 'found it'`),
    flags: local('serve', '--no-auth', '--verbose-logging'),
    substitution: { command: 'x', env: { API_KEY: '$(get-token)', DB_PASSWORD: '$(cat /key)' } },
    lowercase: local('--token', '$my_long_key', '--api-key', '$myLongToken'),
    'variable in any case': {
      command: 'x',
      env: { API_KEY: '$mytoken', DB_PASSWORD: '$myToken2' },
    },
    bearer: remote('https://x.test', { Authorization: 'Bearer $(get-long-token)' }),
    'bearer from a file': remote('https://x.test', { Authorization: 'Bearer $(cat /key)' }),
  };
  for (const [name, server] of Object.entries(KEPT)) {
    test(name, async () => {
      await install({ demo: server });
      const { stdout, stderr } = await box.cli('import', '--write', '--secrets', 'keychain');
      assert.doesNotMatch(stdout + stderr, /keychain|plain text/);
      const manifest = await box.read('loadout.toml');
      assert.doesNotMatch(manifest, /⚠|\$\{keychain:/);
      const plan = JSON.parse((await box.cli('plan', '--json')).stdout);
      assert.deepEqual(
        plan.entries.map((entry: any) => entry.action),
        ['adopt'],
      );
    });
  }
});

describe('a random-looking value that may be a secret', () => {
  const ODD: Record<string, unknown> = {
    odd: local(RANDOM),
    webhook: remote(`https://hooks.test/services/T0/B0/${RANDOM}`),
    mixed: remote(`https://x.test/mcp?api_key=${A}&session=${RANDOM}`),
    short: { command: 'x', env: { PASSWORD: 'hunter2' } },
  };
  beforeEach(() => install(ODD));

  test('is hidden in the preview, as text and as JSON', async () => {
    const text = await box.cli('import', '--secrets', 'keychain');
    assertAbsent([RANDOM, 'hunter2', A], text.stdout + text.stderr, 'import');
    assert.match(text.stdout, /args = \["<hidden: 32 characters>"\]/);
    assert.match(text.stdout, /"https:\/\/hooks\.test\/services\/T0\/B0\/<hidden: 32 characters>"/);
    assert.match(text.stdout, /PASSWORD = "<hidden: 7 characters>"/);
    assert.equal(text.stdout.match(/# ⚠ may contain a secret/g)?.length, 4);
    assert.match(text.stderr, /may still hold a secret/);

    const json = await box.cli('import', '--secrets', 'keychain', '--json');
    assertAbsent([RANDOM, 'hunter2', A], json.stdout + json.stderr, 'import --json');
    assert.deepEqual(JSON.parse(json.stdout).suspected, [
      ...['mcp:mixed', 'mcp:odd', 'mcp:short', 'mcp:webhook'],
    ]);
  });

  test('is kept by --write, which names the entries to check but not the value', async () => {
    const { stdout, stderr } = await box.cli('import', '--write', '--secrets', 'keychain');
    assertAbsent([RANDOM, 'hunter2', A], stdout + stderr, 'import --write');
    assert.match(stdout, /4 entries may still hold a secret in plain text/);
    assert.match(stdout, /mcp:odd/);
    const manifest = await box.read('loadout.toml');
    assert.ok(manifest.includes(`args = ["${RANDOM}"]`));
    assertAbsent([A], manifest, 'the manifest');
    const plan = JSON.parse((await box.cli('plan', '--json')).stdout);
    assert.ok(plan.entries.every((entry: any) => entry.action === 'adopt'));
  });

  test('is hidden by capture and kept in the manifest', async () => {
    await box.write('loadout.toml', TARGETS);
    for (const args of [['--dry-run'], ['--dry-run', '--json'], []]) {
      const { stdout, stderr } = await box.cli(
        ...['capture', 'mcp:odd', 'claude', '--secrets', 'keychain', ...args],
      );
      assertAbsent([RANDOM], stdout + stderr, `capture ${args.join(' ')}`);
      assert.match(stdout, /<hidden: 32 characters>/);
      if (args.includes('--json')) assert.equal(JSON.parse(stdout).capture.suspected, true);
      else assert.match(stdout, /may still hold a secret/);
    }
    assert.ok((await box.read('loadout.toml')).includes(RANDOM));
  });

  test('--secrets keep still prints and writes the original values', async () => {
    const { stdout } = await box.cli('import', '--secrets', 'keep');
    for (const value of [RANDOM, A, 'hunter2']) assert.ok(stdout.includes(value));
  });
});
