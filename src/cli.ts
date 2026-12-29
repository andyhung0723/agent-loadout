import { existsSync, lstatSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { applyAdopt, planAdopt } from './adopt.ts';
import { extractAgent } from './agent-extract.ts';
import { applyPlan } from './apply.ts';
import { planCapture } from './capture.ts';
import { describeMisuse } from './command-options.ts';
import { Backup, Documents, PRIVATE_FILE_MODE, PRIVATE_FOLDER_MODE } from './documents.ts';
import { createDefaultResolver, keychainStore, storeSecrets, type StoreResult } from './secrets.ts';
import { extractSecrets, KEYCHAIN_PREFIX, type ExtractedSecret } from './secret-import.ts';
import {
  JournalError,
  listRuns,
  loadJournal,
  writeJournal,
  type Journal,
  type ManifestChange,
} from './journal.ts';
import { applyRelease, planRelease } from './release.ts';
import { restoreRun } from './restore.ts';
import { detectTargets, importFromTargets, renderManifest } from './importer.ts';
import {
  DEFAULT_RETENTION,
  loadManifest,
  ManifestError,
  resourceId,
  type Manifest,
} from './manifest.ts';
import { planPrune, prune } from './retention.ts';
import { reparse, writeChange } from './manifest-edit.ts';
import { hasSuspectedSecret, hideSuspected } from './secret-scan.ts';
import { filterOnly, OnlyError } from './only.ts';
import { tomlValue } from './toml-text.ts';
import { LockError, withLock } from './lock.ts';
import { scanSharedCodexSkills } from './shared.ts';
import { planToggle } from './toggle.ts';
import { findUnmanaged } from './unmanaged.ts';
import { exists } from './observe.ts';
import { FileError } from './parse-file.ts';
import {
  collapseHome,
  DEFAULT_MANIFEST_PATH,
  DEFAULT_STATE_PATH,
  expandHome,
  followLink,
} from './paths.ts';
import { BLOCKED_ACTIONS, buildPlan, type PlanEntry } from './planner.ts';
import {
  renderApply,
  renderHistory,
  renderPlan,
  renderRestore,
  renderStatus,
  renderUnmanaged,
} from './render.ts';
import { loadState, saveState } from './state.ts';
import { toStatusMatrix } from './status.ts';

const EXIT = { ok: 0, failed: 1, blocked: 2, usage: 64, manifest: 65, locked: 75 } as const;

const USAGE = `Usage: loadout <command> [options]

Commands:
  status     resource × target matrix (--unmanaged: also list what the manifest doesn't cover)
  plan       show what apply would change
  apply      reconcile all targets to the manifest
             (both: --only <resource>[@<target>], repeatable; resource is kind:name,
             a name, kind:* or *; ids with "@" like plugin:x@market work as is, the
             target follows the last "@"; everything else stays pending)
             apply --dry-run is the same as plan
  import     generate a manifest from the current setup; secrets found in MCP servers,
             hooks and marketplaces become references (--secrets keychain|env|keep,
             default keychain on macOS; --write stores them, --write --dry-run doesn't)
  adopt <path> --into <dir>
             move a real skill/command out of a target into a source folder,
             link it back and record it in the manifest (--dry-run to preview)
  agent extract <name> --out <file> [--add]
             write a neutral agent source from the existing claude .md / codex .toml;
             reports which targets it reproduces byte-for-byte (--add records it)
  capture <kind>:<name> <target> [--dry-run] [--no-apply] [--secrets keychain|env|keep]
             record a hook / MCP server / plugin / marketplace a tool installed itself
             (e.g. "claude mcp add") as a manifest entry, secrets as references, then
             apply just that entry; an identical entry only gains the target
  secret set <name>     store stdin in the keychain as <name> (agent-loadout/ is added
                        when <name> has no "/"); prints the reference to use
  secret check <name>   exit 0 if the keychain has it, 2 if not (never prints the value)
  toggle <resource> <target> on|off
             switch a resource for one target: edits "to" in the manifest,
             then applies just that resource (skip with --no-apply; --dry-run to preview)
  release <resource> [<target>...] [--dry-run]
             stop managing it on those targets (default: all) and keep the files:
             drops them from "to" and forgets ownership; nothing is deleted
  prune [--keep N] [--older-than DAYS] [--dry-run]
             delete old runs (journal + backups) outside the retention policy;
             writers do this automatically with [backups] from the manifest
             (default: keep the newest 20 and anything from the last 30 days)
  history    list journaled runs (apply, toggle, restore), newest first
  restore <run>|latest [--only <resource>[@<target>]]... [--dry-run]
             undo a run entry by entry; entries changed since are left alone.
             A toggle run's manifest edit is undone too (not with --only)

Options:
  --manifest <path>  default: $LOADOUT_MANIFEST or ${DEFAULT_MANIFEST_PATH}
  --state <path>     default: $LOADOUT_STATE or ${DEFAULT_STATE_PATH}
  --json             machine-readable output
  --write            import: write to the manifest path instead of stdout
  --force            import --write: overwrite an existing manifest
  --no-apply         toggle: only edit the manifest
`;

interface Context {
  manifestPath: string;
  statePath: string;
  json: boolean;
}

export async function main(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      tokens: true,
      options: {
        manifest: { type: 'string' },
        state: { type: 'string' },
        json: { type: 'boolean', default: false },
        write: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        'no-apply': { type: 'boolean', default: false },
        unmanaged: { type: 'boolean', default: false },
        into: { type: 'string' },
        out: { type: 'string' },
        add: { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        secrets: { type: 'string' },
        only: { type: 'string', multiple: true },
        keep: { type: 'string' },
        'older-than': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return EXIT.usage;
  }

  const { values, positionals, tokens } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    return EXIT.ok;
  }
  const [command, ...args] = positionals;
  const givenOptions = tokens.flatMap((token) => (token.kind === 'option' ? [token.name] : []));
  const misuse = describeMisuse(command, args, givenOptions);
  if (misuse) {
    process.stderr.write(`${misuse}\n`);
    return EXIT.usage;
  }
  const context: Context = {
    manifestPath: followLink(
      expandHome(values.manifest ?? process.env.LOADOUT_MANIFEST ?? DEFAULT_MANIFEST_PATH),
    ),
    statePath: expandHome(values.state ?? process.env.LOADOUT_STATE ?? DEFAULT_STATE_PATH),
    json: values.json,
  };
  const dryRun = values['dry-run'];

  try {
    switch (command) {
      case 'status':
        return await runStatus(context, { unmanaged: values.unmanaged });
      case 'plan':
        return await runPlan(context, values.only);
      case 'apply':
        return dryRun
          ? await runPlan(context, values.only)
          : await locked(context, 'apply', () => runApply(context, values.only));
      case 'import': {
        const secrets = secretMode(values.secrets);
        if (!secrets) {
          process.stderr.write('--secrets must be keychain, env or keep\n');
          return EXIT.usage;
        }
        const options = { write: values.write, force: values.force, dryRun, secrets };
        return options.write && !dryRun
          ? await locked(context, 'import', () => runImport(context, options))
          : await runImport(context, options);
      }
      case 'adopt':
        return await runAdopt(context, args, { into: values.into, dryRun });
      case 'agent':
        return await runAgent(context, args, {
          out: values.out,
          add: values.add,
          force: values.force,
        });
      case 'capture': {
        const secrets = secretMode(values.secrets);
        if (!secrets) {
          process.stderr.write('--secrets must be keychain, env or keep\n');
          return EXIT.usage;
        }
        const options = { dryRun, apply: !values['no-apply'], secrets };
        return dryRun
          ? await runCapture(context, args, options)
          : await locked(context, 'capture', () => runCapture(context, args, options));
      }
      case 'secret':
        return await runSecret(context, args);
      case 'toggle': {
        const options = { dryRun, apply: !values['no-apply'] };
        return dryRun
          ? await runToggle(context, args, options)
          : await locked(context, 'toggle', () => runToggle(context, args, options));
      }
      case 'release':
        return dryRun
          ? await runRelease(context, args, { dryRun })
          : await locked(context, 'release', () => runRelease(context, args, { dryRun }));
      case 'prune': {
        const options = { keep: values.keep, olderThan: values['older-than'], dryRun };
        return dryRun
          ? await runPrune(context, options)
          : await locked(context, 'prune', () => runPrune(context, options));
      }
      case 'history':
        return await runHistory(context);
      case 'restore':
        return dryRun
          ? await runRestore(context, args[0], { only: values.only, dryRun })
          : await locked(context, 'restore', () =>
              runRestore(context, args[0], { only: values.only, dryRun }),
            );
      case undefined:
      case 'help':
        process.stdout.write(USAGE);
        return EXIT.ok;
      default:
        process.stderr.write(`Unknown command: ${command}\n\n${USAGE}`);
        return EXIT.usage;
    }
  } catch (error) {
    if (error instanceof ManifestError) {
      process.stderr.write(`manifest: ${error.message}\n`);
      return EXIT.manifest;
    }
    if (error instanceof JournalError || error instanceof OnlyError) {
      process.stderr.write(`${error.message}\n`);
      return EXIT.usage;
    }
    if (error instanceof LockError) {
      process.stderr.write(`${error.message}\n`);
      return EXIT.locked;
    }
    if (error instanceof FileError) {
      process.stderr.write(`${error.message}\n`);
      return EXIT.failed;
    }
    throw error;
  }
}

/** Every writer runs under the lock and then prunes old runs, still holding it. */
function locked<T>(context: Context, command: string, run: () => Promise<T>): Promise<T> {
  return withLock(path.dirname(context.statePath), command, async () => {
    const result = await run();
    await closeBackups(backupsRoot(context));
    await autoPrune(context);
    return result;
  });
}

/** Backups hold resolved secrets, and older versions could leave the folder open to others. */
async function closeBackups(root: string): Promise<void> {
  const isFolder = lstatSync(root, { throwIfNoEntry: false })?.isDirectory();
  if (isFolder) await chmod(root, PRIVATE_FOLDER_MODE);
}

/** For commands that also work without a manifest. One that can't be read is still an error. */
async function manifestIfAny(context: Context): Promise<Manifest | null> {
  return (await exists(context.manifestPath)) ? loadManifest(context.manifestPath) : null;
}

/**
 * Applies `[backups]` from the manifest (defaults when there is none) but always keeps the
 * newest run, so the change just made stays undoable. Never fails the command it follows.
 */
async function autoPrune(context: Context): Promise<void> {
  try {
    const policy = (await manifestIfAny(context))?.backups ?? DEFAULT_RETENTION;
    const root = backupsRoot(context);
    const runs = await planPrune(root, { ...policy, keep: Math.max(1, policy.keep) });
    await prune(root, runs);
  } catch (error) {
    process.stderr.write(`warning: pruning old backups failed: ${(error as Error).message}\n`);
  }
}

async function runPrune(
  context: Context,
  options: { keep?: string; olderThan?: string; dryRun: boolean },
): Promise<number> {
  const configured = (await manifestIfAny(context))?.backups ?? DEFAULT_RETENTION;
  const keep = options.keep === undefined ? configured.keep : wholeNumber(options.keep);
  const maxAgeDays =
    options.olderThan === undefined
      ? configured.maxAgeDays
      : wholeNumber(options.olderThan.replace(/d$/, ''));
  if (keep === null || maxAgeDays === null) {
    process.stderr.write('--keep and --older-than take a whole number (days: 30 or 30d)\n');
    return EXIT.usage;
  }

  const root = backupsRoot(context);
  const runs = await planPrune(root, { keep, maxAgeDays });
  if (!options.dryRun) await prune(root, runs);
  const policy = `keeping the newest ${keep} run(s) and anything from the last ${maxAgeDays} day(s)`;
  const verb = options.dryRun ? 'Would delete' : 'Deleted';
  print(
    context,
    { dryRun: options.dryRun, keep, maxAgeDays, pruned: runs },
    runs.length === 0
      ? `Nothing to prune (${policy}).`
      : [
          `${verb} ${runs.length} run(s), ${policy}:`,
          ...runs.map((run) => `  ${run.id}  (${run.ageDays} d)`),
        ].join('\n'),
  );
  return EXIT.ok;
}

function wholeNumber(text: string): number | null {
  return /^\d+$/.test(text) ? Number(text) : null;
}

function secretMode(value: string | undefined): SecretMode | null {
  if (value === undefined) return process.platform === 'darwin' ? 'keychain' : 'env';
  return value === 'keychain' || value === 'env' || value === 'keep' ? value : null;
}

function backupsRoot(context: Context): string {
  return path.join(path.dirname(context.statePath), 'backups');
}

function newRun(context: Context) {
  const base = path.join(backupsRoot(context), timestamp());
  let backupDir = base;
  for (let n = 2; existsSync(backupDir); n++) backupDir = `${base}-${n}`;
  const drivers = {
    documents: new Documents(),
    backup: new Backup(backupDir),
    secrets: createDefaultResolver(),
  };
  return { backupDir, run: path.basename(backupDir), drivers };
}

async function loadPlanInputs(
  context: Context,
  select?: (entries: PlanEntry[]) => PlanEntry[],
  preloaded?: Manifest,
) {
  const manifest = preloaded ?? (await loadManifest(context.manifestPath));
  const state = await loadState(context.statePath);
  const { backupDir, run, drivers } = newRun(context);
  const plan = await buildPlan(manifest, state, drivers, select);
  return { manifest, state, plan, drivers, backupDir, run };
}

async function journalRun(
  backupDir: string,
  command: string,
  entries: Journal['entries'],
  manifest?: ManifestChange,
): Promise<boolean> {
  if (entries.length === 0 && !manifest) return false;
  await writeJournal(backupDir, {
    version: 1,
    command,
    at: new Date().toISOString(),
    entries,
    ...(manifest ? { manifest } : {}),
  });
  return true;
}

async function runStatus(context: Context, options: { unmanaged: boolean }): Promise<number> {
  const { manifest, plan, drivers } = await loadPlanInputs(context);
  const matrix = toStatusMatrix(manifest, plan, await scanSharedCodexSkills(manifest));
  if (!options.unmanaged) {
    print(context, matrix, renderStatus(matrix));
    return EXIT.ok;
  }
  const unmanaged = await findUnmanaged(manifest, drivers.secrets, os.homedir());
  print(
    context,
    { ...matrix, unmanaged },
    [renderStatus(matrix), '', renderUnmanaged(unmanaged)].join('\n'),
  );
  return EXIT.ok;
}

async function runPlan(context: Context, only?: string[]): Promise<number> {
  const { plan } = await loadPlanInputs(context, (entries) => filterOnly(entries, only));
  print(context, { entries: plan.entries, warnings: plan.warnings }, renderPlan(plan));
  return plan.entries.some((entry) => BLOCKED_ACTIONS.has(entry.action)) ? EXIT.blocked : EXIT.ok;
}

async function runApply(context: Context, only?: string[]): Promise<number> {
  const { state, plan, drivers, backupDir, run } = await loadPlanInputs(context, (entries) =>
    filterOnly(entries, only),
  );
  const outcome = await applyPlan(plan, state, drivers);
  await saveState(context.statePath, outcome.state);
  const command = only?.length ? `apply --only ${only.join(' --only ')}` : 'apply';
  const journaled = await journalRun(backupDir, command, outcome.journal);
  print(
    context,
    { results: outcome.results, warnings: plan.warnings, backupDir, run: journaled ? run : null },
    renderApply(outcome.results, plan.warnings) + undoHint(journaled ? run : null),
  );

  const hasProblems = outcome.results.some(
    (result) => result.error || BLOCKED_ACTIONS.has(result.entry.action),
  );
  return hasProblems ? EXIT.blocked : EXIT.ok;
}

type SecretMode = 'keychain' | 'env' | 'keep';

async function runImport(
  context: Context,
  options: { write: boolean; force: boolean; dryRun: boolean; secrets: SecretMode },
): Promise<number> {
  const home = os.homedir();
  const imported = await importFromTargets(await detectTargets(home), home);
  const extraction =
    options.secrets === 'keep' ? null : extractSecrets(imported.resources, options.secrets);
  const result = extraction ? { ...imported, resources: extraction.resources } : imported;
  const secrets = extraction?.secrets ?? [];
  const publicSecrets = secrets.map(({ scheme, name, resources }) => ({
    reference: `\${${scheme}:${name}}`,
    resources,
  }));

  const file = renderManifest(result, home);
  const keepsValues = options.secrets === 'keep';
  const suspected = keepsValues ? [] : result.resources.filter(hasSuspectedSecret).map(resourceId);

  const wouldOverwrite = !options.force && (await exists(context.manifestPath));
  if (!options.write || options.dryRun) {
    const resources = keepsValues ? result.resources : result.resources.map(hideSuspected);
    print(
      context,
      { ...result, resources, secrets: publicSecrets, suspected },
      (keepsValues ? file : renderManifest(result, home, 'screen')).trimEnd(),
    );
    if (!context.json && secrets.length > 0) {
      process.stderr.write(`\n${describeSecrets(secrets, options.secrets, false)}\n`);
    }
    if (!context.json && suspected.length > 0) {
      process.stderr.write(`\n${describeSuspected(suspected)}\n`);
    }
    if (options.write && wouldOverwrite) {
      process.stderr.write(`\n${context.manifestPath} already exists; --write needs --force.\n`);
    }
    return EXIT.ok;
  }
  if (wouldOverwrite) {
    process.stderr.write(`Refusing to overwrite ${context.manifestPath} (use --force).\n`);
    return EXIT.usage;
  }

  const stored =
    options.secrets === 'keychain' ? await storeSecrets(secrets, keychainStore()) : null;
  await mkdir(path.dirname(context.manifestPath), { recursive: true });
  await writeFile(context.manifestPath, file, { mode: PRIVATE_FILE_MODE });
  process.stdout.write(
    [
      `Wrote ${context.manifestPath} — ${result.resources.length} resources across ${result.targets.length} targets.`,
      ...(secrets.length > 0 ? [describeSecrets(secrets, options.secrets, true, stored)] : []),
      ...(suspected.length > 0 ? [describeSuspected(suspected)] : []),
      'Next: "loadout plan" should show only "adopt" entries; "loadout apply" records ownership without touching files.',
    ].join('\n') + '\n',
  );
  return EXIT.ok;
}

function describeSecrets(
  secrets: ExtractedSecret[],
  mode: SecretMode,
  written: boolean,
  stored?: Map<string, StoreResult> | null,
): string {
  const lines = secrets.map((secret) => {
    const status = stored?.get(secret.name);
    return `  \${${secret.scheme}:${secret.name}}  ← ${secret.resources.join(', ')}${status ? `  (${status})` : ''}`;
  });
  if (mode === 'keychain') {
    const head = written
      ? `Moved ${secrets.length} secret(s) to the keychain:`
      : `${secrets.length} secret(s) replaced by keychain references; --write stores them in the keychain:`;
    return [head, ...lines].join('\n');
  }
  return [
    `${secrets.length} secret(s) replaced by env references. Export them wherever "loadout apply" runs`,
    '(the current values are still in the target configs):',
    ...lines,
  ].join('\n');
}

/** Names the entries only: the point is to not repeat the value. */
function describeSuspected(entries: string[]): string {
  const count = entries.length === 1 ? '1 entry' : `${entries.length} entries`;
  return [
    `⚠ ${count} may still hold a secret in plain text; --write keeps the value, so check:`,
    ...entries.map((entry) => `  ${entry}`),
  ].join('\n');
}

function print(context: Context, data: unknown, text: string): void {
  process.stdout.write((context.json ? JSON.stringify(data, null, 2) : text) + '\n');
}

async function runToggle(
  context: Context,
  args: string[],
  options: { dryRun: boolean; apply: boolean },
): Promise<number> {
  const [resource, target, state] = args;
  if (!resource || !target || (state !== 'on' && state !== 'off')) {
    process.stderr.write(
      `Usage: loadout toggle <resource> <target> on|off [--dry-run] [--no-apply]\n`,
    );
    return EXIT.usage;
  }

  const { manifest, result, change } = await planToggle(context.manifestPath, {
    resource,
    target,
    enabled: state === 'on',
  });
  const summary = result.inheritedFrom
    ? `${result.resource} → ${result.target}: already on (inherited from ${result.inheritedFrom})`
    : result.changed
      ? `${result.resource} → ${result.target}: ${options.dryRun ? `would be ${state}` : state}  (to: ${JSON.stringify(result.before)} → ${JSON.stringify(result.after)})`
      : `${result.resource} → ${result.target}: already ${state}`;

  const saveManifest = async () => {
    if (change && !options.dryRun) await writeChange(change);
  };
  if (!options.apply || !result.changed) {
    await saveManifest();
    print(context, { ...(options.dryRun ? { dryRun: true } : {}), toggle: result }, summary);
    return EXIT.ok;
  }

  const inputs = await loadPlanInputs(
    context,
    (entries) => entries.filter((entry) => entry.resource === result.resource),
    manifest,
  );
  if (options.dryRun) {
    const { entries, warnings } = inputs.plan;
    print(
      context,
      { dryRun: true, toggle: result, entries, warnings },
      [summary, renderPlan(inputs.plan)].join('\n'),
    );
    return entries.some((entry) => BLOCKED_ACTIONS.has(entry.action)) ? EXIT.blocked : EXIT.ok;
  }
  await saveManifest();
  const outcome = await applyPlan(inputs.plan, inputs.state, inputs.drivers);
  await saveState(context.statePath, outcome.state);
  const journaled = await journalRun(
    inputs.backupDir,
    `toggle ${result.resource} ${result.target} ${state}`,
    outcome.journal,
    change,
  );
  const run = journaled ? inputs.run : null;

  const restart = `Restart sessions on ${result.target} for the change to load.`;
  print(
    context,
    {
      toggle: result,
      results: outcome.results,
      warnings: inputs.plan.warnings,
      restart: result.target,
      run,
    },
    [summary, renderApply(outcome.results, inputs.plan.warnings), restart].join('\n') +
      undoHint(run),
  );
  const hasProblems = outcome.results.some(
    (entry) => entry.error || BLOCKED_ACTIONS.has(entry.entry.action),
  );
  return hasProblems ? EXIT.blocked : EXIT.ok;
}

async function runCapture(
  context: Context,
  args: string[],
  options: { dryRun: boolean; apply: boolean; secrets: SecretMode },
): Promise<number> {
  const [query, target] = args;
  if (!query || !target) {
    process.stderr.write(
      'Usage: loadout capture <kind>:<name> <target> [--dry-run] [--no-apply]\n',
    );
    return EXIT.usage;
  }
  const plan = await planCapture(query, target, {
    manifestPath: context.manifestPath,
    home: os.homedir(),
    secrets: options.secrets,
    resolver: createDefaultResolver(),
  });
  const references = plan.secrets.map(({ scheme, name, resources }) => ({
    reference: `\${${scheme}:${name}}`,
    resources,
  }));
  const summary = {
    none: `${plan.resource} → ${plan.target}: already in the manifest`,
    'extend-to': `${plan.resource} → ${plan.target}: identical entry exists; ${options.dryRun ? 'would add' : 'added'} the target to "to"`,
    append: `${plan.resource} → ${plan.target}: ${options.dryRun ? 'would append' : 'appended'} to ${collapseHome(context.manifestPath)}`,
  }[plan.change];
  const details = [
    summary,
    ...(plan.entry ? ['', plan.entry, ''] : []),
    ...references.map(({ reference }) =>
      options.secrets === 'keychain'
        ? `secret ${options.dryRun ? 'would move' : 'moved'} to the keychain: ${reference}`
        : `secret replaced by ${reference}; export it wherever "loadout apply" runs`,
    ),
    ...(plan.suspected
      ? ['⚠ the entry may still hold a secret in plain text; the hidden value is kept as it is']
      : []),
  ].join('\n');
  const publicPlan = {
    resource: plan.resource,
    target: plan.target,
    change: plan.change,
    entry: plan.entry,
    ...(plan.suspected ? { suspected: true } : {}),
    secrets: references,
  };

  if (options.dryRun || plan.change === 'none') {
    print(context, { dryRun: options.dryRun, capture: publicPlan }, details);
    return EXIT.ok;
  }

  // Fails on a file that can't be read while nothing has been stored or written yet.
  if (options.apply) await loadPlanInputs(context);

  if (options.secrets === 'keychain' && plan.secrets.length > 0) {
    const store = keychainStore();
    for (const secret of plan.secrets) {
      const current = await store.read(secret.name);
      if (current !== undefined && current !== secret.value) {
        process.stderr.write(
          `keychain ${secret.name} already holds a different value; nothing changed. ` +
            `Store it under another name with "loadout secret set" and edit the entry by hand.\n`,
        );
        return EXIT.blocked;
      }
    }
    await storeSecrets(plan.secrets, store);
  }
  await writeChange(plan.manifestChange!);

  if (!options.apply) {
    print(context, { capture: publicPlan }, details);
    return EXIT.ok;
  }
  const inputs = await loadPlanInputs(context, (entries) =>
    entries.filter(({ resource, target }) => resource === plan.resource && target === plan.target),
  );
  const outcome = await applyPlan(inputs.plan, inputs.state, inputs.drivers);
  await saveState(context.statePath, outcome.state);
  const journaled = await journalRun(
    inputs.backupDir,
    `capture ${plan.resource} ${plan.target}`,
    outcome.journal,
    plan.manifestChange!,
  );
  const run = journaled ? inputs.run : null;
  print(
    context,
    { capture: publicPlan, results: outcome.results, warnings: inputs.plan.warnings, run },
    [details, renderApply(outcome.results, inputs.plan.warnings)].join('\n') + undoHint(run),
  );
  const hasProblems = outcome.results.some(
    (entry) => entry.error || BLOCKED_ACTIONS.has(entry.entry.action),
  );
  return hasProblems ? EXIT.blocked : EXIT.ok;
}

async function runSecret(context: Context, args: string[]): Promise<number> {
  const [action, given] = args;
  if ((action !== 'set' && action !== 'check') || !given) {
    process.stderr.write('Usage: loadout secret set|check <name>\n');
    return EXIT.usage;
  }
  const name = given.includes('/') ? given : `${KEYCHAIN_PREFIX}${given}`;
  const reference = `\${keychain:${name}}`;
  const store = keychainStore();

  if (action === 'check') {
    const present = (await store.read(name)) !== undefined;
    print(
      context,
      { name, reference, present },
      `${reference}: ${present ? 'present' : 'missing'}`,
    );
    return present ? EXIT.ok : EXIT.blocked;
  }

  if (process.stdin.isTTY) {
    process.stderr.write(
      `Pipe the value in so it never lands in shell history, e.g.: pbpaste | loadout secret set ${given}\n`,
    );
    return EXIT.usage;
  }
  const value = (await readStdin()).replace(/\r?\n$/, '');
  if (!value) {
    process.stderr.write('Nothing on stdin; nothing stored.\n');
    return EXIT.usage;
  }
  const result = (await storeSecrets([{ name, value }], store)).get(name)!;
  print(context, { name, reference, result }, `${result}: use ${reference} in the manifest`);
  return EXIT.ok;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function undoHint(run: string | null): string {
  return run ? `\nUndo with: loadout restore ${run}` : '';
}

async function runRelease(
  context: Context,
  args: string[],
  options: { dryRun: boolean },
): Promise<number> {
  const [resource, ...targets] = args;
  if (!resource) {
    process.stderr.write('Usage: loadout release <resource> [<target>...] [--dry-run]\n');
    return EXIT.usage;
  }
  const state = await loadState(context.statePath);
  const plan = await planRelease(context.manifestPath, state, { resource, targets });

  let run: string | null = null;
  if (!options.dryRun) {
    const outcome = await applyRelease(plan, state);
    await saveState(context.statePath, outcome.state);
    const next = newRun(context);
    const command = `release ${plan.resource} ${plan.targets.join(' ')}`;
    if (await journalRun(next.backupDir, command, outcome.journal, plan.manifest)) run = next.run;
  }

  const verb = options.dryRun ? 'would release' : 'released';
  const lines = [
    `${verb} ${plan.resource} on ${plan.targets.join(', ')}  (to: ${JSON.stringify(plan.before)} → ${JSON.stringify(plan.after)})`,
    ...(plan.released.length > 0
      ? [
          `  ownership ${options.dryRun ? 'to drop' : 'dropped'}; left in place:`,
          ...plan.released.map(({ unit, location }) => `    ${unit.target}: ${location}`),
        ]
      : ['  nothing was owned there; only the manifest changes']),
  ];
  const { manifest: _manifest, released, ...summary } = plan;
  print(
    context,
    {
      dryRun: options.dryRun,
      ...summary,
      released: released.map(({ key, unit, location }) => ({ key, target: unit.target, location })),
      run,
    },
    lines.join('\n') + undoHint(run),
  );
  return EXIT.ok;
}

async function runHistory(context: Context): Promise<number> {
  const runs = await listRuns(backupsRoot(context));
  print(context, { runs }, renderHistory(runs));
  return EXIT.ok;
}

async function runRestore(
  context: Context,
  id: string | undefined,
  options: { only?: string[]; dryRun: boolean },
): Promise<number> {
  if (!id) {
    process.stderr.write(
      'Usage: loadout restore <run>|latest [--only <resource>[@<target>]] [--dry-run]\n',
    );
    return EXIT.usage;
  }
  const root = backupsRoot(context);
  const journal = await loadJournal(root, id);
  const runId = id === 'latest' ? (await listRuns(root))[0]!.id : id;
  const state = await loadState(context.statePath);
  const { backupDir, run, drivers } = newRun(context);
  const targets = (await manifestIfAny(context))?.targets ?? [];
  const outcome = await restoreRun(journal, state, drivers, { ...options, targets });

  let journaled = false;
  if (!options.dryRun) {
    await saveState(context.statePath, outcome.state);
    const manifest =
      outcome.manifest === 'restored' && journal.manifest
        ? { ...journal.manifest, before: journal.manifest.after, after: journal.manifest.before }
        : undefined;
    journaled = await journalRun(backupDir, `restore ${runId}`, outcome.journal, manifest);
  }
  print(
    context,
    {
      restored: runId,
      dryRun: options.dryRun,
      results: outcome.results,
      manifest: outcome.manifest,
      run: journaled ? run : null,
    },
    renderRestore(runId, outcome, options.dryRun) + undoHint(journaled ? run : null),
  );
  return outcome.results.some((result) => result.error) ? EXIT.blocked : EXIT.ok;
}

async function runAdopt(
  context: Context,
  paths: string[],
  options: { into?: string; dryRun: boolean },
): Promise<number> {
  if (paths.length === 0 || !options.into) {
    process.stderr.write('Usage: loadout adopt <path>... --into <dir> [--dry-run]\n');
    return EXIT.usage;
  }
  const adoptOptions = {
    manifestPath: context.manifestPath,
    into: options.into,
    backupDir: path.join(path.dirname(context.statePath), 'backups', timestamp(), 'adopted'),
    home: os.homedir(),
  };

  const run = async () => {
    const results = [];
    let state = await loadState(context.statePath);
    for (const input of paths) {
      const plan = await planAdopt(input, adoptOptions);
      if (!options.dryRun) {
        state = await applyAdopt(plan, adoptOptions, state);
        await saveState(context.statePath, state);
      }
      results.push(plan);
    }
    return results;
  };

  const results = options.dryRun ? await run() : await locked(context, 'adopt', run);
  const verb = options.dryRun ? 'would adopt' : 'adopted';
  const lines = results.map(
    (plan) =>
      `${verb} ${plan.kind}:${plan.name} (${plan.target})  ${moveVerb(plan.mode, options.dryRun)} ${plan.source}`,
  );
  print(context, { dryRun: options.dryRun, adopted: results }, lines.join('\n'));
  return EXIT.ok;
}

function timestamp(): string {
  return new Date().toISOString().replaceAll(':', '-');
}

function moveVerb(mode: 'move' | 'link-to-identical', dryRun: boolean): string {
  if (mode === 'move') return dryRun ? 'would move to' : 'moved to';
  return dryRun ? 'would link to identical' : 'linked to identical';
}

async function runAgent(
  context: Context,
  args: string[],
  options: { out?: string; add: boolean; force: boolean },
): Promise<number> {
  const [action, name] = args;
  if (action !== 'extract' || !name || !options.out) {
    process.stderr.write('Usage: loadout agent extract <name> --out <file> [--add] [--force]\n');
    return EXIT.usage;
  }
  const out = expandHome(options.out);
  if (!options.force && (await exists(out))) {
    process.stderr.write(`Refusing to overwrite ${out} (use --force).\n`);
    return EXIT.usage;
  }

  const manifest = await loadManifest(context.manifestPath);
  const result = await extractAgent(manifest, name);
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, result.source);

  if (options.add) {
    await locked(context, 'agent extract', async () => {
      const text = await readFile(context.manifestPath, 'utf8');
      const entry = [
        '[[agent]]',
        `name = ${tomlValue(name)}`,
        `path = ${tomlValue(collapseHome(out))}`,
        `to = ${tomlValue(result.identical)}`,
      ].join('\n');
      const next = `${text.replace(/\n*$/, '')}\n\n${entry}\n`;
      await reparse(context.manifestPath, { [context.manifestPath]: next });
      await writeFile(context.manifestPath, next);
    });
  }

  const lines = [
    `Wrote ${out}`,
    `  reproduces exactly: ${result.identical.join(', ') || '(none)'}`,
    ...(result.differs.length ? [`  would rewrite:      ${result.differs.join(', ')}`] : []),
    ...result.warnings.map((warning) => `  ⚠ ${warning}`),
    options.add
      ? `  added [[agent]] "${name}" with to = ${JSON.stringify(result.identical)}; "loadout apply" adopts them`
      : '  next: add an [[agent]] entry (or re-run with --add)',
  ];
  print(context, { out, ...result, added: options.add }, lines.join('\n'));
  return EXIT.ok;
}
