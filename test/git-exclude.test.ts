import assert from 'node:assert/strict';
import {
  chmod,
  lstat,
  mkdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Sandbox, TARGETS } from './sandbox.ts';

const project = (name: string, dir: string) =>
  `\n[targets.${name}]\ntool = "claude"\ndir = "~/${dir}"\nscope = "project"\n`;
const SKILL = (name: string, to: string[]) =>
  `\n[[skill]]\nname = "${name}"\nfrom = "mine"\nto = ${JSON.stringify(to)}\n`;
const HOOK = (name: string, to: string[]) =>
  `\n[[hook]]\nname = "${name}"\nevents = ["Stop"]\ncommand = "${name}"\nto = ${JSON.stringify(to)}\n`;

let box: Sandbox;

beforeEach(async () => {
  box = await Sandbox.create();
  await box.write('src/skills/demo/SKILL.md', '# demo\n');
  await box.write('src/skills/other/SKILL.md', '# other\n');
  await box.write('main/README.md', 'x\n');
  await git('main', 'init', '-q');
  await git('main', 'add', '-A');
  await git('main', 'commit', '-qm', 'first');
  await git('main', 'worktree', 'add', '-q', '../linked', '-b', 'side');
});

afterEach(() => box.dispose());

async function git(dir: string, ...args: string[]): Promise<string> {
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.com'];
  const allowLocal = ['-c', 'protocol.file.allow=always'];
  const result = await box.exec('git', ['-C', box.path(dir), ...identity, ...allowLocal, ...args]);
  assert.equal(result.code, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

const untracked = (dir: string) => git(dir, 'status', '--short', '-uall');

const run = async (manifest: string, ...args: string[]) => {
  await box.write('loadout.toml', TARGETS + manifest);
  const result = await box.cli(...args);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  return result.stdout;
};

const installed = async (dir: string, name = 'demo') =>
  (await lstat(box.path(dir, '.claude/skills', name)).catch(() => null)) !== null;

describe('git status stays clean after apply, and after the resource is dropped', () => {
  const CHECKOUTS: Record<string, () => Promise<string>> = {
    'a plain checkout': async () => 'main',
    'a linked worktree': async () => 'linked',
    'a submodule': async () => {
      await git('main', 'submodule', 'add', '-q', box.path('linked'), 'vendor');
      await git('main', 'commit', '-qm', 'submodule');
      return 'main/vendor';
    },
    'a folder inside a repository': async () => {
      await box.write('main/packages/web/index.ts', 'x\n');
      await git('main', 'add', '-A');
      await git('main', 'commit', '-qm', 'package');
      return 'main/packages/web';
    },
    'a folder inside a worktree': async () => {
      await mkdir(box.path('linked/packages/web'), { recursive: true });
      return 'linked/packages/web';
    },
    'a folder whose name git would read as a pattern': async () => {
      await mkdir(box.path('main/app/[slug]*'), { recursive: true });
      return 'main/app/[slug]*';
    },
    'a folder reached through a link': async () => {
      await symlink(box.path('main'), box.path('shortcut'));
      return 'shortcut';
    },
  };
  for (const [name, prepare] of Object.entries(CHECKOUTS)) {
    test(name, async () => {
      const dir = await prepare();
      const before = await git(dir, 'rev-parse', '--git-path', 'info/exclude');
      await run(project('p', dir) + SKILL('demo', ['p']) + HOOK('h', ['p']), 'apply');
      assert.ok(await installed(dir));
      assert.equal(await untracked(dir), '');
      const nothing = await run(
        project('p', dir) + SKILL('demo', ['p']) + HOOK('h', ['p']),
        'plan',
      );
      assert.match(nothing, /Nothing to do/);

      await run(project('p', dir), 'apply');
      assert.equal(await installed(dir), false);
      assert.equal(await untracked(dir), '');
      const absolute = before.startsWith('/') ? before : box.path(dir, before);
      const rules = await box.exec('cat', [absolute]);
      assert.doesNotMatch(rules.stdout, /skills/);
      assert.match(await run(project('p', dir), 'plan'), /Nothing to do/);
    });
  }
});

const assertNothingLeft = async () => {
  assert.doesNotMatch(await box.read('main/.git/info/exclude'), /claude/);
  assert.deepEqual((await box.readJson('state/state.json')).units, {});
};

describe('a checkout and its worktree share one exclude file', () => {
  const BOTH = project('main', 'main') + project('linked', 'linked');

  for (const [removed, kept] of [
    ['main', 'linked'],
    ['linked', 'main'],
  ] as const) {
    test(`removing it from ${removed} keeps ${kept} clean`, async () => {
      await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
      await run(BOTH + SKILL('demo', [kept]), 'apply');
      assert.equal(await installed(removed), false);
      assert.ok(await installed(kept));
      assert.equal(await untracked(kept), '');
      assert.match(await run(BOTH + SKILL('demo', [kept]), 'plan'), /Nothing to do/);
    });
  }

  test('--only for one of them still excludes its file', async () => {
    const manifest = BOTH + SKILL('demo', ['main', 'linked']);
    const output = await run(manifest, 'apply', '--only', 'skill:demo@linked');
    assert.equal(await installed('main'), false);
    assert.ok(await installed('linked'));
    assert.equal(await untracked('linked'), '');
    assert.doesNotMatch(output, /→ main /);
    assert.match(await run(manifest, 'plan'), /create +skill:demo → main .*\/main\/\.claude/);
  });

  test('undoing the run for one of them keeps the other clean', async () => {
    const first = await run(BOTH + SKILL('demo', ['main']), 'apply', '--json');
    await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
    const restored = await box.cli('restore', JSON.parse(first).run);
    assert.equal(restored.code, 0, restored.stdout);
    assert.equal(await installed('main'), false);
    assert.ok(await installed('linked'));
    assert.equal(await untracked('linked'), '');
  });

  for (const [first, second] of [
    ['main', 'linked'],
    ['linked', 'main'],
  ] as const) {
    test(`dropping both, ${first} before ${second}, keeps the rule until the last one`, async () => {
      await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
      const dropped = BOTH + SKILL('demo', []);
      await run(dropped, 'apply', '--only', `skill:demo@${first}`);
      assert.equal(await installed(first), false);
      assert.ok(await installed(second));
      assert.equal(await untracked(second), '');
      await run(dropped, 'apply', '--only', `skill:demo@${second}`);
      assert.equal(await installed(second), false);
      await assertNothingLeft();
    });
  }

  test('installing and dropping only the second one leaves nothing behind', async () => {
    await run(
      BOTH + SKILL('demo', ['main', 'linked']),
      ...['apply', '--only', 'skill:demo@linked'],
    );
    await run(BOTH + SKILL('demo', []), 'apply', '--only', 'skill:demo@linked');
    await assertNothingLeft();
  });

  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    test(`undoing two runs one by one (${order.join(', ')}) cleans up at the end`, async () => {
      const runs = [
        JSON.parse(await run(BOTH + SKILL('demo', ['main']), 'apply', '--json')).run,
        JSON.parse(await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply', '--json')).run,
      ];
      const dirs = ['main', 'linked'];
      await box.cli('restore', runs[order[0]!]);
      assert.equal(await installed(dirs[order[0]!]!), false);
      assert.equal(await untracked(dirs[order[1]!]!), '');
      await box.cli('restore', runs[order[1]!]);
      assert.equal(await installed(dirs[order[1]!]!), false);
      await assertNothingLeft();
    });
  }

  test('undoing the removal of one brings its rule back', async () => {
    await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
    const dropped = JSON.parse(await run(BOTH + SKILL('demo', []), 'apply', '--json')).run;
    await assertNothingLeft();
    await box.cli('restore', dropped, '--only', 'skill:demo@linked');
    assert.ok(await installed('linked'));
    assert.equal(await untracked('linked'), '');
  });

  test('a file that could not be undone stays hidden', async () => {
    const first = JSON.parse(await run(BOTH + SKILL('demo', ['main']), 'apply', '--json')).run;
    await unlink(box.path('main/.claude/skills/demo'));
    await symlink(box.path('src/skills/other'), box.path('main/.claude/skills/demo'));
    for (const args of [['--dry-run'], []]) {
      const { stdout } = await box.cli('restore', first, ...args);
      assert.match(stdout, /changed since that run/);
      assert.match(stdout, /kept, still hides .*main\/\.claude\/skills\/demo/);
    }
    assert.equal(await untracked('main'), '');
  });

  test('releasing one leaves its rule in place when the other is dropped', async () => {
    await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
    assert.equal((await box.cli('release', 'skill:demo', 'main')).code, 0);
    await run(BOTH + SKILL('demo', []), 'apply');
    assert.equal(await installed('linked'), false);
    assert.ok(await installed('main'));
    assert.equal(await untracked('main'), '');
  });

  test('undoing a run that replaced the link and added the rule keeps the old link hidden', async () => {
    const manifest = BOTH + SKILL('demo', ['main']);
    await run(manifest, 'apply');
    await box.write('main/.git/info/exclude', '');
    const moved = manifest.replace('from = "mine"', 'path = "~/src/skills/other"');
    const second = await run(moved, 'apply', '--json');
    const restored = await box.cli('restore', JSON.parse(second).run);
    assert.equal(restored.code, 0, restored.stdout);
    assert.ok(await installed('main'));
    assert.equal(await untracked('main'), '');
  });

  test('a rule stays while a file it hides could not be removed', async () => {
    const both = HOOK('a', ['main']) + HOOK('b', ['linked']);
    await run(BOTH + both, 'apply');
    await unlink(box.path('main/.claude/settings.local.json'));
    await chmod(box.path('linked/.claude'), 0o555);
    await box.write('loadout.toml', TARGETS + BOTH);
    assert.equal((await box.cli('apply')).code, 2);
    await chmod(box.path('linked/.claude'), 0o755);
    assert.equal(await untracked('linked'), '');
  });

  test('a link that could not be removed stays hidden until it is', async () => {
    await run(BOTH + SKILL('demo', ['main']), 'apply');
    await chmod(box.path('main/.claude/skills'), 0o555);
    await box.write('loadout.toml', TARGETS + BOTH);
    const { code, stdout } = await box.cli('apply');
    await chmod(box.path('main/.claude/skills'), 0o755);
    assert.equal(code, 2, stdout);
    assert.ok(await installed('main'));
    assert.equal(await untracked('main'), '');
    await run(BOTH, 'apply');
    assert.equal(await installed('main'), false);
    await assertNothingLeft();
  });

  test('a rule outlasts a release, and goes when both files are gone', async () => {
    await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
    assert.equal((await box.cli('release', 'skill:demo', 'linked')).code, 0);
    assert.match((await box.cli('plan')).stdout, /Nothing to do/);
    await unlink(box.path('linked/.claude/skills/demo'));
    await run(BOTH + SKILL('demo', []), 'apply');
    await assertNothingLeft();
  });

  test('observing one while dropping the other keeps the observed file hidden', async () => {
    await run(BOTH + HOOK('a', ['main']) + HOOK('b', ['linked']), 'apply');
    const watched = HOOK('a', ['main']).replace('\nevents', '\nmode = "observe"\nevents');
    await run(BOTH + watched, 'apply');
    assert.match(await box.read('main/.claude/settings.local.json'), /"a"/);
    assert.equal(await untracked('main'), '');
  });

  test('undoing the first install after a release keeps the released file hidden', async () => {
    const manifest = BOTH + SKILL('demo', ['main', 'linked']);
    const first = JSON.parse(await run(manifest, 'apply', '--json')).run;
    assert.equal((await box.cli('release', 'skill:demo', 'linked')).code, 0);
    await box.cli('restore', first, '--only', 'skill:demo@main');
    assert.equal(await installed('main'), false);
    assert.ok(await installed('linked'));
    assert.equal(await untracked('linked'), '');
  });

  test('undoing a release does not claim the rule: dropping both leaves only that line', async () => {
    await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
    const released = await box.cli('release', 'skill:demo', '--json');
    assert.equal((await box.cli('restore', JSON.parse(released.stdout).run)).code, 0);
    await run(BOTH + SKILL('demo', []), 'apply');
    assert.match(await box.read('main/.git/info/exclude'), /^\/\.claude\/skills\/demo$/m);
    assert.deepEqual((await box.readJson('state/state.json')).units, {});
  });

  test('undoing the removal from one, after the other is gone too, hides it again', async () => {
    await run(BOTH + SKILL('demo', ['main', 'linked']), 'apply');
    const dropped = JSON.parse(await run(BOTH + SKILL('demo', ['main']), 'apply', '--json')).run;
    await run(BOTH + SKILL('demo', []), 'apply');
    assert.equal((await box.cli('restore', dropped, '--only', 'skill:demo@linked')).code, 0);
    assert.ok(await installed('linked'));
    assert.equal(await untracked('linked'), '');
  });

  test('a command taken over with adopt stays hidden when the other one is dropped', async () => {
    const COMMAND = (to: string[]) =>
      `\n[[command]]\nname = "hey"\npath = "~/src/commands/hey.md"\nto = ${JSON.stringify(to)}\n`;
    await box.write('src/commands/hey.md', 'hi\n');
    await run(BOTH + COMMAND(['main']), 'apply');
    await box.write('linked/.claude/commands/hey.md', 'hi\n');
    const adopt = ['adopt', box.path('linked/.claude/commands/hey.md')];
    const adopted = await box.cli(...adopt, '--into', box.path('src/commands'));
    assert.equal(adopted.code, 0, adopted.stderr);
    await run(BOTH + COMMAND(['linked']), 'apply', '--only', 'command:hey@main');
    assert.equal(await untracked('linked'), '');
  });

  test('a rule the user wrote again is not deleted by undoing the old install', async () => {
    const first = JSON.parse(await run(BOTH + SKILL('demo', ['main']), 'apply', '--json')).run;
    await run(BOTH + SKILL('demo', []), 'apply');
    await box.write('main/.git/info/exclude', '/.claude/skills/demo\n');
    await box.cli('restore', first);
    assert.equal(await box.read('main/.git/info/exclude'), '/.claude/skills/demo\n');
  });

  test('a rule the user wrote again is not deleted by undoing the second install', async () => {
    await run(BOTH + SKILL('demo', ['main']), 'apply');
    const both = BOTH + SKILL('demo', ['main', 'linked']);
    const second = JSON.parse(await run(both, 'apply', '--json')).run;
    await run(BOTH + SKILL('demo', []), 'apply');
    await box.write('main/.git/info/exclude', '/.claude/skills/demo\n');
    await box.cli('restore', second);
    assert.equal(await box.read('main/.git/info/exclude'), '/.claude/skills/demo\n');
  });

  test('a rule the user wrote again stays theirs when the removal is undone', async () => {
    await run(BOTH + SKILL('demo', ['main']), 'apply');
    const dropped = JSON.parse(await run(BOTH + SKILL('demo', []), 'apply', '--json')).run;
    await box.write('main/.git/info/exclude', '/.claude/skills/demo\n');
    assert.equal((await box.cli('restore', dropped)).code, 0);
    assert.ok(await installed('main'));
    await run(BOTH + SKILL('demo', []), 'apply');
    assert.equal(await installed('main'), false);
    assert.equal(await box.read('main/.git/info/exclude'), '/.claude/skills/demo\n');
  });

  test('a rule that cannot be put back is reported, and its file is not restored', async () => {
    await run(BOTH + SKILL('demo', ['main']), 'apply');
    const dropped = JSON.parse(await run(BOTH + SKILL('demo', []), 'apply', '--json')).run;
    await chmod(box.path('main/.git/info'), 0o555);
    const { code, stdout } = await box.cli('restore', dropped);
    await chmod(box.path('main/.git/info'), 0o755);
    assert.equal(code, 2, stdout);
    assert.match(stdout, /its git exclude rule could not be added/);
    assert.equal(await installed('main'), false);
    assert.equal((await box.cli('restore', dropped)).code, 0);
    assert.equal(await untracked('main'), '');
  });

  describe('a run that could not touch the exclude file can still be undone later', () => {
    const NONE = BOTH + SKILL('demo', []);
    /** Runs with `info/exclude` read-only, then once more to clean up; returns the first run. */
    const withExcludeLocked = async (...args: string[]): Promise<string> => {
      await chmod(box.path('main/.git/info'), 0o555);
      const { code, stdout } = await box.cli(...args, '--json');
      await chmod(box.path('main/.git/info'), 0o755);
      assert.equal(code, 2, stdout);
      assert.equal(await installed('main'), false);
      await run(NONE, 'apply');
      await assertNothingLeft();
      return JSON.parse(stdout).run;
    };

    test('a removal', async () => {
      await run(BOTH + SKILL('demo', ['main']), 'apply');
      await box.write('loadout.toml', TARGETS + NONE);
      const dropped = await withExcludeLocked('apply');
      assert.equal((await box.cli('restore', dropped)).code, 0);
      assert.ok(await installed('main'));
      assert.equal(await untracked('main'), '');
      await run(NONE, 'apply');
      await assertNothingLeft();
    });

    test('an undone install', async () => {
      const first = await run(BOTH + SKILL('demo', ['main']), 'apply', '--json');
      const undone = await withExcludeLocked('restore', JSON.parse(first).run);
      assert.equal((await box.cli('restore', undone)).code, 0);
      assert.ok(await installed('main'));
      assert.equal(await untracked('main'), '');
    });
  });

  test('a file that comes back is hidden, even if its rule was no longer on record', async () => {
    const first = await run(BOTH + SKILL('demo', ['main']), 'apply', '--json');
    assert.equal((await box.cli('release', 'skill:demo', 'main')).code, 0);
    const undone = await box.cli('restore', JSON.parse(first).run, '--json');
    assert.equal(await installed('main'), false);
    await box.write('main/.git/info/exclude', '');
    assert.equal((await box.cli('restore', JSON.parse(undone.stdout).run)).code, 0);
    assert.ok(await installed('main'));
    assert.equal(await untracked('main'), '');
  });

  test('moving a target drops the rule for the old place', async () => {
    await mkdir(box.path('main/sub'), { recursive: true });
    await run(project('p', 'main') + SKILL('demo', ['p']), 'apply');
    const moved = project('p', 'main/sub') + SKILL('demo', ['p']);
    const second = JSON.parse(await run(moved, 'apply', '--json')).run;
    assert.doesNotMatch(await box.read('main/.git/info/exclude'), /^\/\.claude/m);
    assert.equal((await box.cli('restore', second)).code, 0);
    assert.doesNotMatch(await box.read('main/.git/info/exclude'), /sub/);
    assert.equal(await untracked('main'), '');
  });

  test('undoing the only run that needs it removes the rule', async () => {
    const first = await run(BOTH + SKILL('demo', ['linked']), 'apply', '--json');
    assert.equal((await box.cli('restore', JSON.parse(first).run)).code, 0);
    assert.doesNotMatch(await box.read('main/.git/info/exclude'), /claude/);
  });
});

test('--only for one of two hooks in the same file still excludes the file', async () => {
  const hooks = project('p', 'main') + HOOK('first', ['p']) + HOOK('second', ['p']);
  await run(hooks, 'apply', '--only', 'hook:second');
  assert.equal(await untracked('main'), '');
  assert.match(await box.read('main/.claude/settings.local.json'), /second/);
});

for (const observedFirst of [true, false]) {
  test(`an observed hook ${observedFirst ? 'before' : 'after'} a managed one does not decide for it`, async () => {
    const watch = HOOK('watch', ['p']).replace('\nevents', '\nmode = "observe"\nevents');
    const hooks = observedFirst ? [watch, HOOK('mine', ['p'])] : [HOOK('mine', ['p']), watch];
    const manifest = project('p', 'main') + hooks.join('');
    await run(manifest, 'apply', '--only', 'hook:watch');
    assert.doesNotMatch(await box.read('main/.git/info/exclude'), /claude/);
    await run(manifest, 'apply');
    assert.match(await box.read('main/.claude/settings.local.json'), /mine/);
    assert.equal(await untracked('main'), '');
  });
}

test('a rule that was there before loadout is never deleted', async () => {
  await box.write('main/.git/info/exclude', '/.claude/skills/demo\n');
  await run(project('p', 'main') + SKILL('demo', ['p']), 'apply');
  await run(project('p', 'main'), 'apply');
  assert.equal(await installed('main'), false);
  assert.equal(await box.read('main/.git/info/exclude'), '/.claude/skills/demo\n');
});

test('a repository folder that is also named .git still knows where its checkout is', async () => {
  await mkdir(box.path('meta'));
  await git('.', 'init', '-q', `--separate-git-dir=${box.path('meta/.git')}`, 'apart');
  await git('apart', 'config', 'core.worktree', box.path('apart'));
  await run(project('p', 'apart') + HOOK('h', ['p']), 'apply');
  await run(project('p', 'apart'), 'apply');
  assert.equal(await untracked('apart'), '');
});

test('a settings file is not written when the exclude file cannot be read', async () => {
  await chmod(box.path('main/.git/info/exclude'), 0o000);
  await box.write('loadout.toml', TARGETS + project('p', 'main') + HOOK('h', ['p']));
  assert.equal((await box.cli('apply')).code, 2);
  assert.equal(await untracked('main'), '');
});

test('a comment after core.worktree does not hide the checkout of a submodule', async () => {
  await git('main', 'submodule', 'add', '-q', box.path('linked'), 'vendor');
  await run(project('p', 'main/vendor') + HOOK('h', ['p']), 'apply');
  const config = await box.read('main/.git/modules/vendor/config');
  await box.write(
    'main/.git/modules/vendor/config',
    config.replace(/(worktree = .*)/, '$1 # checkout'),
  );
  await run(project('p', 'main/vendor'), 'apply');
  assert.equal(await untracked('main/vendor'), '');
});

test('a leftover worktree setting that git ignores does not hide the checkout', async () => {
  await box.write('main/.git/config.worktree', `[core]\n\tworktree = ${box.path('gone')}\n`);
  await run(project('p', 'main') + HOOK('h', ['p']), 'apply');
  await run(project('p', 'main'), 'apply');
  assert.equal(await untracked('main'), '');
});

test('a comment after core.worktree does not hide the checkout next to the repository', async () => {
  const config = await box.read('main/.git/config');
  await box.write('main/.git/config', `${config}[core]\n\tworktree = .. # here\n`);
  await run(project('p', 'main') + HOOK('h', ['p']), 'apply');
  await run(project('p', 'main'), 'apply');
  assert.equal(await untracked('main'), '');
});

describe('an exclude file that became a link after the install is not read or written', () => {
  const PERSONAL = 'personal\n';
  const linkInfo = async () => {
    await rename(box.path('main/.git/info'), box.path('moved'));
    await symlink(box.path('moved'), box.path('main/.git/info'));
  };
  const linkExclude = async () => {
    await box.write('personal.txt', PERSONAL);
    await unlink(box.path('main/.git/info/exclude'));
    await symlink(box.path('personal.txt'), box.path('main/.git/info/exclude'));
  };
  const assertUntouched = async () => {
    assert.ok((await lstat(box.path('main/.git/info/exclude'))).isSymbolicLink());
    assert.equal(await box.read('personal.txt'), PERSONAL);
  };

  test('by restore, which leaves the file out', async () => {
    await run(project('p', 'main') + SKILL('demo', ['p']), 'apply');
    await run(project('p', 'main'), 'apply');
    await linkExclude();
    assert.equal((await box.cli('restore', 'latest')).code, 2);
    await assertUntouched();
    assert.equal(await installed('main'), false);
  });

  test('by restore, when the whole folder became a link', async () => {
    await run(project('p', 'main') + SKILL('demo', ['p']), 'apply');
    await run(project('p', 'main'), 'apply');
    await linkInfo();
    assert.equal((await box.cli('restore', 'latest')).code, 2);
    assert.equal(await installed('main'), false);
  });

  test('by removing the resource', async () => {
    await run(project('p', 'main') + SKILL('demo', ['p']), 'apply');
    await linkExclude();
    await run(project('p', 'main'), 'apply');
    await assertUntouched();
  });
});

test('nothing personal is written when its rule cannot be', async () => {
  await unlink(box.path('main/.git/info/exclude'));
  await chmod(box.path('main/.git/info'), 0o555);
  const manifest = project('p', 'main') + HOOK('h', ['p']) + SKILL('demo', ['p']);
  await box.write('loadout.toml', TARGETS + manifest);
  const { code, stdout } = await box.cli('apply');
  assert.equal(code, 2, stdout);
  assert.match(stdout, /its git exclude rule could not be added/);
  await assert.rejects(lstat(box.path('main/.claude')));

  await chmod(box.path('main/.git/info'), 0o755);
  await run(manifest, 'apply');
  assert.equal(await untracked('main'), '');
});

test('a rule outlives a repository pointer that breaks later', async () => {
  const manifest = project('p', 'linked') + SKILL('demo', ['p']);
  await run(manifest, 'apply');
  const pointer = await box.read('linked/.git');
  await writeFile(box.path('linked/.git'), 'gitdir: /nowhere\n');
  assert.equal((await box.cli('apply')).code, 2);
  await writeFile(box.path('linked/.git'), pointer);
  assert.equal(await untracked('linked'), '');
  assert.match(await run(manifest, 'plan'), /Nothing to do/);
});

describe('a repository cannot point the rule at a file outside itself', () => {
  const VICTIM = 'victim/info/exclude';
  const POINTERS: Record<string, () => Promise<void>> = {
    'an unrelated folder': async () => {
      await box.write('evil/.git', `gitdir: ${box.path('victim')}\n`);
    },
    'the repository of another checkout': async () => {
      await git('.', 'init', '-q', '--bare', 'victim');
      await box.write(VICTIM, 'theirs\n');
      await box.write('evil/.git', `gitdir: ${box.path('victim')}\n`);
    },
    'a shared folder it does not belong to': async () => {
      await box.write('evil/meta/commondir', box.path('victim'));
      await box.write('evil/meta/gitdir', box.path('evil/.git'));
      await box.write('evil/.git', 'gitdir: meta\n');
    },
    'the worktree of someone else': async () => {
      await box.write('evil/.git', await box.read('linked/.git'));
    },
    'a config that names this folder outside [core]': async () => {
      await git('.', 'init', '-q', '--bare', 'victim');
      await box.write(VICTIM, 'theirs\n');
      const config = await box.read('victim/config');
      await box.write('victim/config', `${config}[other]\n\tworktree = ${box.path('evil')}\n`);
      await box.write('evil/.git', `gitdir: ${box.path('victim')}\n`);
    },
    'a config whose last word is another folder': async () => {
      await git('.', 'init', '-q', '--bare', 'victim');
      await box.write(VICTIM, 'theirs\n');
      const config = await box.read('victim/config');
      const claims = ['evil', 'main'].map((dir) => `\tworktree = ${box.path(dir)}\n`).join('');
      await box.write('victim/config', `${config}[core]\n${claims}`);
      await box.write('evil/.git', `gitdir: ${box.path('victim')}\n`);
    },
    'an info folder that is a link': async () => {
      await git('.', 'init', '-q', 'evil');
      await rm(box.path('evil/.git/info'), { recursive: true });
      await symlink(box.path('victim/info'), box.path('evil/.git/info'));
    },
    'an info folder that is a link to nothing': async () => {
      await git('.', 'init', '-q', 'evil');
      await rm(box.path('evil/.git/info'), { recursive: true });
      await symlink(box.path('nowhere'), box.path('evil/.git/info'));
    },
    'an exclude file that is a link': async () => {
      await git('.', 'init', '-q', 'evil');
      await unlink(box.path('evil/.git/info/exclude'));
      await symlink(box.path(VICTIM), box.path('evil/.git/info/exclude'));
    },
  };
  for (const [name, prepare] of Object.entries(POINTERS)) {
    test(name, async () => {
      await box.write(VICTIM, 'theirs\n');
      await mkdir(box.path('evil'), { recursive: true });
      await prepare();
      const shared = await box.read('main/.git/info/exclude');
      await box.write('loadout.toml', TARGETS + project('p', 'evil') + SKILL('demo', ['p']));
      const { code, stdout } = await box.cli('apply');
      assert.equal(code, 2, stdout);
      assert.match(stdout, /unresolved +skill:demo → p/);
      assert.equal(await box.read(VICTIM), 'theirs\n');
      assert.equal(await box.read('main/.git/info/exclude'), shared);
      assert.equal(await installed('evil'), false);
    });
  }
});

test('a worktree whose repository is gone is blocked; the rest is applied', async () => {
  await writeFile(box.path('linked/.git'), `gitdir: ${box.path('gone/.git/worktrees/linked')}\n`);
  await box.write(
    'loadout.toml',
    TARGETS + project('p', 'linked') + SKILL('demo', ['p', 'claude']) + HOOK('h', ['p']),
  );
  const { code, stdout } = await box.cli('apply');
  assert.equal(code, 2);
  assert.match(stdout, /unresolved +skill:demo → p .*\.git points to .*does not exist/);
  assert.match(stdout, /unresolved +hook:h → p/);
  assert.equal(await installed('linked'), false);
  await assert.rejects(lstat(box.path('linked/.claude')));
  await lstat(box.path('.claude/skills/demo'));
});

describe('state shared with an older version', () => {
  /** 0.5.0 kept one record per rule, under the path as given, and did not say who wrote it. */
  const upgradeFrom = async (file: string, manifest: string) => {
    await run(manifest, 'apply');
    const state = await box.readJson('state/state.json');
    const units = Object.entries<any>(state.units).map(([key, { added, ...unit }]) =>
      unit.driver === 'line' ? [`line:${file}#${unit.pointer[0]}`, { ...unit, file }] : [key, unit],
    );
    await box.write(
      'state/state.json',
      JSON.stringify({ ...state, units: Object.fromEntries(units) }),
    );
  };
  const lines = async () =>
    Object.entries<any>((await box.readJson('state/state.json')).units).filter(
      ([, unit]) => unit.driver === 'line',
    );
  const EXCLUDE = 'main/.git/info/exclude';

  test('records keep the key and version an older version looks for', async () => {
    await run(project('p', 'main') + SKILL('demo', ['p']), 'apply');
    const file = await realpath(box.path(EXCLUDE));
    assert.deepEqual(
      (await lines()).map(([key]) => key),
      [`line:${file}#/.claude/skills/demo`],
    );
    assert.equal((await box.readJson('state/state.json')).version, 3);
  });

  for (const [title, dir] of [
    ['a rule recorded under a linked path', 'shortcut'],
    ['a rule recorded under its real path', 'main'],
  ] as const) {
    test(`${title} needs no change, and stays when its file goes`, async () => {
      await symlink(box.path('main'), box.path('shortcut'));
      const manifest = project('p', dir) + SKILL('demo', ['p']);
      const recorded =
        dir === 'main' ? await realpath(box.path(EXCLUDE)) : box.path(dir, '.git/info/exclude');
      await upgradeFrom(recorded, manifest);
      const before = await lines();
      assert.match(await run(manifest, 'plan'), /Nothing to do/);
      await run(manifest, 'apply');
      assert.deepEqual(await lines(), before);

      await run(project('p', dir), 'apply');
      assert.equal(await installed('main'), false);
      assert.deepEqual(await lines(), []);
      assert.match(await box.read(EXCLUDE), /skills\/demo/);
    });
  }

  test('dropping one of two hooks that shared a rule keeps the file hidden', async () => {
    const target = project('p', 'main');
    await upgradeFrom(
      await realpath(box.path(EXCLUDE)),
      target + HOOK('a', ['p']) + HOOK('b', ['p']),
    );
    await run(target, 'apply', '--only', 'hook:a');
    assert.match(await box.read('main/.claude/settings.local.json'), /"b"/);
    assert.equal(await untracked('main'), '');
  });
});
