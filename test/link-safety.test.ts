import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, readlink, rename, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Sandbox, TARGETS } from './sandbox.ts';

const SECRET = 'r3solved-value';
const REFERENCE = '${keychain:agent-loadout/k}';

const project = (visibility = 'local') =>
  `\n[targets.web]\ntool = "claude"\ndir = "~/web"\nscope = "project"\nvisibility = "${visibility}"\n`;
const SKILL = (...to: string[]) =>
  `\n[[skill]]\nname = "demo"\nfrom = "mine"\nto = ${JSON.stringify(to)}\n`;
const HOOK = (name: string, command: string, ...to: string[]) =>
  `\n[[hook]]\nname = "${name}"\nevents = ["Stop"]\ncommand = "${command}"\nto = ${JSON.stringify(to)}\n`;

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
  await box.write('keychain.json', JSON.stringify({ 'agent-loadout/k': SECRET }));
  await box.write('src/skills/demo/SKILL.md', '# demo\n');
  await box.write('web/README.md', 'x\n');
  await box.write('outside/notes.md', 'mine\n');
  await git('web', 'init', '-q');
});

afterEach(() => box.dispose());

async function git(dir: string, ...args: string[]): Promise<string> {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  const result = await box.exec('git', ['-C', box.path(dir), ...identity, ...args]);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

async function commitAll(dir: string): Promise<void> {
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', 'all');
}

const manifest = (text: string) => box.write('loadout.toml', TARGETS + text);
const isLink = async (file: string) => (await lstat(box.path(file))).isSymbolicLink();

/** Everything a command may not touch when it is blocked: all but loadout's own records. */
async function world(): Promise<Record<string, string>> {
  const files = Object.entries(await box.snapshot());
  return Object.fromEntries(
    files.filter(([file]) => !/^(state|loadout\.toml|web\/\.git\/index$)/.test(file)),
  );
}

const UNDO = ['restore', 'latest'];

/** Rewrites state and journals to how versions before this one left them. */
async function forgetWhatOlderVersionsDidNotNote() {
  const files = Object.keys(await box.snapshot());
  for (const file of files.filter((name) => /^state\/.*\.json$/.test(name))) {
    const drop = (key: string, value: unknown) =>
      key === 'project' || key === 'holdsSecret' ? undefined : value;
    await box.write(file, JSON.stringify(JSON.parse(await box.read(file)), drop));
  }
}

describe('a project folder that is a link', () => {
  test('inside the repository is used as it is, and stays out of git', async () => {
    await box.write('web/conf/keep.md', 'x\n');
    await symlink('conf', box.path('web/.claude'));
    await commitAll('web');
    await manifest(project() + SKILL('web') + HOOK('h', `run ${REFERENCE}`, 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('web/conf/settings.local.json'), /r3solved/);
    assert.equal(await isLink('web/conf/skills/demo'), true);
    assert.equal(await git('web', 'status', '--short', '-uall'), '');
  });

  test('is fine on the way to the project itself', async () => {
    await symlink('web', box.path('shortcut'));
    await manifest(project().replace('~/web', '~/shortcut') + HOOK('h', 'run', 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('web/.claude/settings.local.json'), /run/);
  });

  test('may lead to another folder of the repository the project is a part of', async () => {
    await mkdir(box.path('web/packages/app'), { recursive: true });
    await mkdir(box.path('web/shared'));
    await symlink('../../shared', box.path('web/packages/app/.claude'));
    await manifest(project().replace('~/web', '~/web/packages/app') + HOOK('h', 'run', 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('web/shared/settings.local.json'), /run/);
  });

  test('may lead to another checkout of the same repository, which hides the files too', async () => {
    await box.write('web/.claude/keep.md', 'x\n');
    await commitAll('web');
    await git('web', 'worktree', 'add', '-q', '../linked', '-b', 'side');
    await rm(box.path('linked/.claude'), { recursive: true });
    await symlink(box.path('web/.claude'), box.path('linked/.claude'));
    await manifest(project().replace('~/web', '~/linked') + HOOK('h', 'run', 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('web/.claude/settings.local.json'), /run/);
    assert.equal(await git('web', 'status', '--short'), '');
  });

  test('may not lead to a repository inside this one', async () => {
    await box.write('web/vendor/README.md', 'x\n');
    await git('web/vendor', 'init', '-q');
    await symlink('vendor', box.path('web/.claude'));
    await manifest(project() + HOOK('h', 'run', 'web'));
    assert.equal((await box.cli('apply')).code, 2);
    assert.equal(await lstat(box.path('web/vendor/settings.local.json')).catch(() => null), null);
  });

  const STRAY: Record<string, { at: string; to: () => string }> = {
    'to a folder outside': { at: '.claude', to: () => box.path('outside') },
    'to a profile': { at: '.claude', to: () => box.path('.claude') },
    'to nothing': { at: '.claude', to: () => box.path('nowhere') },
    'into .git': { at: '.claude', to: () => '.git/hooks' },
    'outside by way of the repository': { at: '.claude', to: () => 'step' },
  };
  for (const visibility of ['local', 'shared']) {
    for (const [title, { at, to }] of Object.entries(STRAY)) {
      test(`${title} blocks a ${visibility} target`, async () => {
        await symlink(box.path('outside'), box.path('web/step'));
        await symlink(to(), box.path('web', at));
        await manifest(project(visibility) + SKILL('web') + HOOK('h', 'run', 'web'));
        const before = await world();
        const plan = await box.cli('plan');
        assert.equal(plan.code, 2, plan.stdout);
        assert.match(plan.stdout, /conflict +skill:demo → web/);
        assert.match(plan.stdout, /conflict +hook:h → web/);
        assert.match(plan.stdout, /web\/\.claude is a link/);
        assert.equal((await box.cli('apply')).code, 2);
        assert.deepEqual(await world(), before);
      });
    }
  }

  test('blocks only what would go through it', async () => {
    await mkdir(box.path('web/.claude'));
    await symlink(box.path('outside'), box.path('web/.claude/skills'));
    await manifest(project() + SKILL('web') + HOOK('h', 'run', 'web'));
    const { code, stdout } = await box.cli('apply');
    assert.equal(code, 2);
    assert.match(stdout, /web\/\.claude\/skills is a link/);
    assert.match(await box.read('web/.claude/settings.local.json'), /run/);
    assert.equal(await lstat(box.path('outside/demo')).catch(() => null), null);
  });

  test('outside a repository, the project folder is the limit', async () => {
    await mkdir(box.path('plain'));
    await symlink(box.path('outside'), box.path('plain/.claude'));
    await manifest(project().replace('~/web', '~/plain') + HOOK('h', 'run', 'web'));
    const before = await world();
    assert.equal((await box.cli('apply')).code, 2);
    assert.deepEqual(await world(), before);
  });

  test('stops toggle and adopt too', async () => {
    await symlink(box.path('outside'), box.path('web/.claude'));
    await box.write('outside/skills/found/SKILL.md', '# found\n');
    await manifest(project() + HOOK('h', 'run', 'claude'));
    assert.equal((await box.cli('apply')).code, 0);
    const before = await world();
    assert.equal((await box.cli('toggle', 'hook:h', 'web', 'on')).code, 2);
    const adopted = await box.cli(
      ...['adopt', box.path('web/.claude/skills/found'), '--into', box.path('src/skills')],
    );
    assert.equal(adopted.code, 65, adopted.stdout);
    assert.match(adopted.stderr, /web\/\.claude is a link/);
    assert.deepEqual(await world(), before);
  });

  /** What 0.5.0 left behind: it wrote through the link and recorded the path in the project. */
  const writtenThroughLink = async (text: string) => {
    await manifest(project() + text);
    assert.equal((await box.cli('apply')).code, 0);
    await rename(box.path('web/.claude'), box.path('outside/claude'));
    await symlink(box.path('outside/claude'), box.path('web/.claude'));
  };

  test('leads to a profile that has the same skill, which stays when the project drops it', async () => {
    await manifest(project() + SKILL('claude', 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    await rm(box.path('web/.claude'), { recursive: true });
    await symlink(box.path('.claude'), box.path('web/.claude'));
    await manifest(project() + SKILL('claude'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.ok(await lstat(box.path('.claude/skills/demo')));
    assert.match((await box.cli('plan')).stdout, /Nothing to do/);
  });

  test('leaves what an older version wrote through it until it is dropped', async () => {
    await writtenThroughLink(SKILL('web') + HOOK('h', 'run', 'web'));
    const before = await world();
    assert.equal((await box.cli('apply')).code, 2);
    assert.deepEqual(await world(), before);

    await manifest(project());
    assert.equal((await box.cli('apply')).code, 0);
    assert.doesNotMatch(await box.read('outside/claude/settings.local.json'), /run/);
    assert.equal(await lstat(box.path('outside/claude/skills/demo')).catch(() => null), null);
    assert.match((await box.cli('plan')).stdout, /Nothing to do/);
  });

  for (const [known, isOld] of [
    ['still in', false],
    ['gone from', false],
    ['gone from', true],
  ] as const)
    test(`does not let restore write through it, with the target ${known} the manifest${isOld ? ', by an old journal' : ''}`, async () => {
      await manifest(project() + SKILL('web') + HOOK('h', `run ${REFERENCE}`, 'web'));
      assert.equal((await box.cli('apply')).code, 0);
      await manifest(known === 'still in' ? project() : '');
      assert.equal((await box.cli('apply')).code, 0);
      if (isOld) await forgetWhatOlderVersionsDidNotNote();
      await rm(box.path('web/.claude'), { recursive: true });
      await box.write('outside/settings.local.json', '{}\n');
      await box.write('outside/skills/demo/SKILL.md', '# another\n');
      await symlink(box.path('outside'), box.path('web/.claude'));
      const before = await world();
      const { code, stdout } = await box.cli('restore', 'latest');
      assert.equal(code, 2, stdout);
      assert.match(stdout, /web\/\.claude is a link/);
      const after = await world();
      const outside = (files: Record<string, string>) =>
        Object.entries(files).filter(([file]) => file.startsWith('outside'));
      assert.deepEqual(outside(after), outside(before));
      assert.equal(after['web/.git/info/exclude'], before['web/.git/info/exclude']);
    });
});

describe('a project settings file that is a link', () => {
  for (const [visibility, name] of [
    ['local', 'settings.local.json'],
    ['shared', 'settings.json'],
  ] as const)
    for (const [title, to] of [
      ['to a file of the repository', 'team.json'],
      ['to a file outside', '../../outside/mine.json'],
      ['to nothing', 'missing.json'],
    ] as const)
      test(`${title} is left alone in a ${visibility} project`, async () => {
        await box.write('web/.claude/team.json', '{"a":1}\n');
        await box.write('outside/mine.json', '{"mine":"private"}\n');
        await symlink(to, box.path('web/.claude', name));
        await commitAll('web');
        await manifest(project(visibility) + HOOK('h', 'run', 'web'));
        const before = await world();
        const { code, stdout } = await box.cli('apply');
        assert.equal(code, 2, stdout);
        assert.match(stdout, /conflict +hook:h → web/);
        assert.match(stdout, new RegExp(`${name.replaceAll('.', '\\.')} is a link`));
        assert.deepEqual(await world(), before);
        assert.equal(await git('web', 'status', '--short'), '');
      });

  test('is left alone when the hook is dropped after the file became one', async () => {
    await manifest(project() + HOOK('h', 'run', 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    await rename(
      box.path('web/.claude/settings.local.json'),
      box.path('outside/settings.local.json'),
    );
    await symlink(
      box.path('outside/settings.local.json'),
      box.path('web/.claude/settings.local.json'),
    );
    const before = await world();
    await manifest(project());
    assert.equal((await box.cli('apply')).code, 0);
    assert.deepEqual(await world(), before);
  });

  for (const command of ['apply', 'restore', 'restore, its name reused by a profile'])
    test(`is left alone by ${command} when an old record can't tell whose it is`, async () => {
      await manifest(project() + HOOK('h', 'run', 'web'));
      assert.equal((await box.cli('apply')).code, 0);
      if (command !== 'apply') {
        await manifest('');
        assert.equal((await box.cli('apply')).code, 0);
      }
      await forgetWhatOlderVersionsDidNotNote();
      const settings = 'web/.claude/settings.local.json';
      await box.write('outside/settings.local.json', await box.read(settings));
      await rm(box.path(settings));
      await symlink(box.path('outside/settings.local.json'), box.path(settings));
      const before = await world();
      const reused = '\n[targets.web]\ntool = "claude"\ndir = "~/.claude-web"\n';
      await manifest(command.includes('reused') ? reused : '');
      const { code, stdout } = await box.cli(...(command === 'apply' ? ['apply'] : UNDO));
      assert.equal(code, command === 'apply' ? 0 : 2, stdout);
      assert.match(stdout, /settings\.local\.json is a link/);
      const { 'web/.git/info/exclude': _, ...after } = await world();
      const { 'web/.git/info/exclude': __, ...untouched } = before;
      assert.deepEqual(after, untouched);
    });
});

describe('a project settings file that leads to the one of a profile', () => {
  const linkTo = async (file: string, name = 'settings.local.json') => {
    await mkdir(box.path('web/.claude'), { recursive: true });
    await rm(box.path('web/.claude', name), { force: true });
    await symlink(box.path(file), box.path('web/.claude', name));
  };

  for (const [visibility, name] of [
    ['local', 'settings.local.json'],
    ['shared', 'settings.json'],
  ] as const)
    test(`does not keep the profile from its own settings, in a ${visibility} project`, async () => {
      await box.write('.claude/settings.json', '{}\n');
      await linkTo('.claude/settings.json', name);
      const team = project(visibility) + HOOK('team', 'lint', 'web');
      await manifest(team + HOOK('mine', `run ${REFERENCE}`, 'claude'));
      const { code, stdout } = await box.cli('apply');
      assert.equal(code, 2);
      assert.match(stdout, /conflict +hook:team → web/);
      assert.match(await box.read('.claude/settings.json'), /r3solved/);

      await manifest(team);
      assert.equal((await box.cli('apply')).code, 2);
      assert.doesNotMatch(await box.read('.claude/settings.json'), /r3solved|lint/);
    });

  test('does not count as using it when --only leaves its old record out', async () => {
    await manifest(project() + HOOK('h', 'run', 'web', 'claude'));
    assert.equal((await box.cli('apply')).code, 0);
    await linkTo('.claude/settings.json');
    await manifest(project());
    assert.equal((await box.cli('apply', '--only', 'hook:h@claude')).code, 0);
    assert.doesNotMatch(await box.read('.claude/settings.json'), /run/);
  });

  for (const [title, destination] of [
    ['it', '.claude/settings.json'],
    ['a file that is no JSON', 'outside/notes.md'],
  ] as const)
    test(`lets restore undo the profile when it now leads to ${title}`, async () => {
      await manifest(project() + HOOK('h', 'run', 'web', 'claude'));
      assert.equal((await box.cli('apply')).code, 0);
      await linkTo(destination);
      const { code, stdout } = await box.cli(...UNDO);
      assert.equal(code, 2, stdout);
      assert.match(stdout, /✗ hook:h@web .*settings\.local\.json is a link/);
      assert.doesNotMatch(await box.read('.claude/settings.json'), /run/);
      assert.equal(await box.read('outside/notes.md'), 'mine\n');
    });
});

describe('a link that goes up from another link', () => {
  const MINE = '{"mine":true}\n';

  test('is a conflict when that takes it out of the project', async () => {
    await box.write('outside/deep/x.md', 'x\n');
    await symlink(box.path('outside/deep'), box.path('web/jump'));
    await symlink('jump/../conf', box.path('web/.claude'));
    await box.write('outside/conf/settings.local.json', '{"theirs":true}\n');
    await box.write('web/conf/settings.local.json', MINE);
    await manifest(project() + SKILL('web') + HOOK('h', `run ${REFERENCE}`, 'web'));
    const before = await world();
    const { code, stdout } = await box.cli('apply');
    assert.equal(code, 2, stdout);
    assert.match(stdout, /web\/\.claude is a link to .*outside\/conf/);
    assert.deepEqual(await world(), before);
  });

  test('is followed to the place it has inside the project', async () => {
    await box.write('web/deep/down/x.md', 'x\n');
    await symlink('deep/down', box.path('web/jump'));
    await symlink('jump/../conf', box.path('web/.claude'));
    await box.write('web/deep/conf/x.md', 'x\n');
    await box.write('web/conf/settings.local.json', MINE);
    await commitAll('web');
    await manifest(project() + HOOK('h', `run ${REFERENCE}`, 'web'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('web/deep/conf/settings.local.json'), /r3solved/);
    assert.equal(await box.read('web/conf/settings.local.json'), MINE);
    assert.equal(await git('web', 'status', '--short', '-uall'), '');
  });

  test('is followed from a profile', async () => {
    await box.write('dotfiles/deep/x.md', 'x\n');
    await box.write('dotfiles/settings.json', MINE);
    await box.write('.claude/settings-of-another-tool.json', '{}\n');
    await symlink(box.path('dotfiles/deep'), box.path('.claude/jump'));
    await symlink('jump/../settings.json', box.path('.claude/settings.json'));
    await manifest(HOOK('h', 'run', 'claude'));
    assert.equal((await box.cli('apply')).code, 0);
    assert.match(await box.read('dotfiles/settings.json'), /"mine": true[^]*run/);
    assert.equal(await isLink('.claude/settings.json'), true);
  });
});

describe('a link that leads to itself', () => {
  for (const [link, target] of [
    ['web/.claude', 'web'],
    ['web/.claude/settings.local.json', 'web'],
    ['.claude/settings.json', 'claude'],
  ] as const)
    test(`${link} is a conflict, and the rest of the plan goes on`, async () => {
      await box.write('web/README.md', '# web\n');
      await mkdir(path.dirname(box.path(link)), { recursive: true });
      await symlink(box.path(link), box.path(link));
      await manifest(project() + HOOK('h', `run ${REFERENCE}`, target, 'claude-work'));
      const { code, stdout, stderr } = await box.cli('plan');
      assert.equal(code, 2, stderr);
      assert.match(stdout, /1 create, 1 conflict|1 conflict, 1 create/);
      assert.equal(stderr, '');
    });
});

describe('a profile settings file that is a link', () => {
  const linkTo = async (file: string, real: string, content: string, mode = 0o600) => {
    await box.write(real, content);
    await chmod(box.path(real), mode);
    await symlink(box.path(real), box.path(file));
  };
  const permissions = async (file: string) =>
    ((await stat(box.path(file))).mode & 0o777).toString(8);
  const MCP = `\n[[mcp]]\nname = "m"\ncommand = "run"\nto = ["codex"]\n`;

  for (const [file, real, content, entry] of [
    [
      '.claude/settings.json',
      'dotfiles/claude.json',
      '{"theme":"dark"}\n',
      HOOK('h', 'run', 'claude'),
    ],
    ['.codex/config.toml', 'dotfiles/codex.toml', '# mine\nmodel = "x"\n', MCP],
  ] as const)
    test(`${file} stays one, and the file it leads to is edited and backed up`, async () => {
      await linkTo(file, real, content, 0o640);
      await manifest(entry);
      assert.equal((await box.cli('apply')).code, 0);
      assert.equal(await readlink(box.path(file)), box.path(real));
      assert.match(await box.read(real), /run/);
      assert.equal(await permissions(real), '640');
      const saved = Object.entries(await box.snapshot()).filter(
        ([name, saved]) => name.startsWith('state/backups') && saved.endsWith(content),
      );
      assert.equal(saved.length, 1);

      assert.equal((await box.cli('restore', 'latest')).code, 0);
      assert.equal(await isLink(file), true);
      assert.doesNotMatch(await box.read(real), /run/);
      assert.equal(await permissions(real), '640');
    });

  test('is edited by toggle as well', async () => {
    await linkTo('.claude/settings.json', 'dotfiles/claude.json', '{}\n');
    await manifest(HOOK('h', 'run', 'codex'));
    assert.equal((await box.cli('toggle', 'hook:h', 'claude', 'on')).code, 0);
    assert.match(await box.read('dotfiles/claude.json'), /run/);
    assert.equal((await box.cli('toggle', 'hook:h', 'claude', 'off')).code, 0);
    assert.doesNotMatch(await box.read('dotfiles/claude.json'), /run/);
    assert.equal(await isLink('.claude/settings.json'), true);
  });

  test('is still cleaned up, and restored, once the profile is gone from the manifest', async () => {
    await linkTo('.claude/settings.json', 'dotfiles/claude.json', '{}\n');
    await manifest(HOOK('h', 'run', 'claude'));
    assert.equal((await box.cli('apply')).code, 0);
    const other = '[targets.other]\ntool = "codex"\ndir = "~/.codex"\n';
    await box.write('loadout.toml', other);
    assert.equal((await box.cli('apply')).code, 0);
    assert.doesNotMatch(await box.read('dotfiles/claude.json'), /run/);
    assert.equal((await box.cli(...UNDO)).code, 0);
    assert.match(await box.read('dotfiles/claude.json'), /run/);
    assert.equal(await isLink('.claude/settings.json'), true);
  });

  describe('and is the one another profile has', () => {
    const server = (name: string, command: string, ...to: string[]) =>
      `\n[[mcp]]\nname = "${name}"\nkey = "demo"\ncommand = "${command}"\nto = ${JSON.stringify(to)}\n`;
    const linkBoth = async (name: string) => {
      await linkTo(`.claude/${name}`, 'dotfiles/claude.json', '{}\n');
      await symlink(box.path('dotfiles/claude.json'), box.path(`.claude-work/${name}`));
    };

    for (const [title, name, entries] of [
      ['the same setting', 'settings.json', HOOK('h', 'run', 'claude', 'claude-work')],
      [
        'one key with different values',
        '.claude.json',
        server('one', 'a', 'claude') + server('two', 'b', 'claude-work'),
      ],
    ] as const)
      test(`is a conflict for both, given ${title}`, async () => {
        await linkBoth(name);
        await manifest(entries);
        const before = await world();
        const { code, stdout } = await box.cli('apply');
        assert.equal(code, 2, stdout);
        assert.equal(stdout.match(/is the same file as/g)?.length, 2, stdout);
        assert.deepEqual(await world(), before);
      });

    test('is fine as long as only one of them has settings in it', async () => {
      await linkBoth('settings.json');
      await manifest(HOOK('h', 'run', 'claude') + server('one', 'a', 'claude-work'));
      assert.equal((await box.cli('apply')).code, 0);
      assert.match(await box.read('dotfiles/claude.json'), /run/);
    });

    test('keeps what the other one still has when a setting is dropped or undone', async () => {
      await manifest(server('one', 'run', 'claude') + server('two', 'run', 'claude-work'));
      assert.equal((await box.cli('apply')).code, 0);
      const content = await box.read('.claude/.claude.json');
      for (const profile of ['.claude', '.claude-work']) {
        await rm(box.path(profile, '.claude.json'));
      }
      await linkBoth('.claude.json');
      await box.write('dotfiles/claude.json', content);

      const undone = await box.cli('restore', 'latest', '--only', 'mcp:one@claude');
      assert.equal(undone.code, 2, undone.stdout);
      assert.equal(await box.read('dotfiles/claude.json'), content);
      await manifest(server('two', 'run', 'claude-work'));
      assert.equal((await box.cli('apply')).code, 0);
      assert.equal(await box.read('dotfiles/claude.json'), content);
      assert.match((await box.cli('plan')).stdout, /Nothing to do/);
    });
  });

  test('is kept from being removed for another profile that --only leaves out', async () => {
    const server = (name: string, to: string) =>
      `\n[[mcp]]\nname = "${name}"\nkey = "demo"\ncommand = "run"\nto = ["${to}"]\n`;
    await manifest(
      server('one', 'claude') + server('two', 'claude-work') + SKILL('claude', 'claude-work'),
    );
    assert.equal((await box.cli('apply')).code, 0);
    for (const name of ['.claude.json', 'skills']) {
      await rm(box.path('.claude', name), { recursive: true });
      await symlink(box.path('.claude-work', name), box.path('.claude', name));
    }
    const content = await box.read('.claude-work/.claude.json');

    await manifest('');
    const only = ['--only', 'mcp:one@claude', '--only', 'skill:demo@claude'];
    const { code, stdout } = await box.cli('apply', ...only);
    assert.equal(code, 0, stdout);
    assert.equal(await box.read('.claude-work/.claude.json'), content);
    assert.equal(await isLink('.claude-work/skills/demo'), true);

    assert.equal((await box.cli('apply')).code, 0);
    assert.doesNotMatch(await box.read('.claude-work/.claude.json'), /demo/);
    await assert.rejects(lstat(box.path('.claude-work/skills/demo')));
    assert.match((await box.cli('plan')).stdout, /Nothing to do/);
  });

  test('that leads to nothing is a conflict', async () => {
    await symlink(box.path('dotfiles/claude.json'), box.path('.claude/settings.json'));
    await manifest(HOOK('h', 'run', 'claude'));
    const before = await world();
    const { code, stdout } = await box.cli('apply');
    assert.equal(code, 2);
    assert.match(stdout, /conflict +hook:h → claude/);
    assert.match(stdout, /\.claude\/settings\.json is a link to .*dotfiles\/claude\.json/);
    assert.deepEqual(await world(), before);
  });

  describe('into a git repository', () => {
    beforeEach(async () => {
      await linkTo('.claude/settings.json', 'dotfiles/claude.json', '{}\n');
      await git('dotfiles', 'init', '-q');
    });

    test('gets everything but secrets', async () => {
      await manifest(HOOK('plain', 'run', 'claude') + HOOK('h', `x ${REFERENCE}`, 'claude'));
      const { code, stdout } = await box.cli('apply');
      assert.equal(code, 2);
      assert.match(stdout, /unresolved +hook:h → claude/);
      assert.match(stdout, /\$\$\{env:NAME\}/);
      const written = await box.read('dotfiles/claude.json');
      assert.match(written, /run/);
      assert.doesNotMatch(written, /r3solved/);
    });

    test('keeps a secret that is there already', async () => {
      const Stop = [{ hooks: [{ type: 'command', command: `x ${SECRET}` }] }];
      await box.write('dotfiles/claude.json', JSON.stringify({ hooks: { Stop } }));
      await manifest(HOOK('h', `x ${REFERENCE}`, 'claude'));
      assert.match((await box.cli('plan')).stdout, /adopt +hook:h → claude/);
      assert.equal((await box.cli('apply')).code, 0);
    });

    test('gets no secret back from restore, but everything else', async () => {
      await rm(box.path('.claude/settings.json'));
      await manifest(HOOK('plain', 'run', 'claude') + HOOK('h', `x ${REFERENCE}`, 'claude'));
      assert.equal((await box.cli('apply')).code, 0);
      await manifest('');
      assert.equal((await box.cli('apply')).code, 0);
      await rename(box.path('.claude/settings.json'), box.path('dotfiles/claude.json'));
      await symlink(box.path('dotfiles/claude.json'), box.path('.claude/settings.json'));
      const { code, stdout } = await box.cli('restore', 'latest');
      assert.equal(code, 2, stdout);
      assert.doesNotMatch(await box.read('dotfiles/claude.json'), /r3solved/);
      assert.match(await box.read('dotfiles/claude.json'), /run/);
    });
  });
});
