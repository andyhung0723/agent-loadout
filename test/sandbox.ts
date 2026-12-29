import { spawn } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyPlan } from '../src/apply.ts';
import { Backup, Documents } from '../src/documents.ts';
import { parseManifest } from '../src/manifest.ts';
import { buildPlan, type Plan } from '../src/planner.ts';
import type { SecretResolver } from '../src/secrets.ts';
import { emptyState, type State } from '../src/state.ts';

const BIN = path.resolve(import.meta.dirname, '../bin/loadout.js');

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export const TARGETS = `
[targets.claude]
tool = "claude"
dir = "~/.claude"
tags = ["personal"]

[targets.claude-work]
tool = "claude"
dir = "~/.claude-work"
tags = ["work"]

[targets.codex]
tool = "codex"
dir = "~/.codex"
tags = ["personal"]

[sources]
mine = "~/src/skills"
`;

export class Sandbox {
  readonly home: string;
  secrets: Record<string, string> = {};

  private constructor(home: string) {
    this.home = home;
  }

  static async create(): Promise<Sandbox> {
    const sandbox = new Sandbox(await mkdtemp(path.join(os.tmpdir(), 'loadout-')));
    for (const dir of ['.claude', '.claude-work', '.codex']) {
      await mkdir(sandbox.path(dir, 'skills'), { recursive: true });
    }
    return sandbox;
  }

  async dispose(): Promise<void> {
    await rm(this.home, { recursive: true, force: true });
  }

  path(...segments: string[]): string {
    return path.join(this.home, ...segments);
  }

  async write(relative: string, content: string): Promise<void> {
    await mkdir(path.dirname(this.path(relative)), { recursive: true });
    await writeFile(this.path(relative), content);
  }

  async read(relative: string): Promise<string> {
    return readFile(this.path(relative), 'utf8');
  }

  async readJson(relative: string): Promise<any> {
    return JSON.parse(await this.read(relative));
  }

  manifest(body: string) {
    return parseManifest(TARGETS + body, this.home);
  }

  async plan(body: string, state: State = emptyState()): Promise<Plan> {
    return buildPlan(this.manifest(body), state, this.context());
  }

  async reconcile(body: string, state: State = emptyState()) {
    const context = this.context();
    const plan = await buildPlan(this.manifest(body), state, context);
    return { plan, ...(await applyPlan(plan, state, context)) };
  }

  /** Runs the real binary against this home, with a JSON file standing in for the keychain. */
  async cli(...args: string[]): Promise<CliResult> {
    return this.exec(process.execPath, [
      BIN,
      ...args,
      '--manifest',
      this.path('loadout.toml'),
      '--state',
      this.path('state/state.json'),
    ]);
  }

  async exec(command: string, args: string[], cwd = this.home): Promise<CliResult> {
    const { PATH, TMPDIR } = process.env;
    const child = spawn(command, args, {
      cwd,
      env: {
        PATH,
        TMPDIR,
        HOME: this.home,
        NO_COLOR: '1',
        GIT_CONFIG_NOSYSTEM: '1',
        LOADOUT_KEYCHAIN_FILE: this.path('keychain.json'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const code = await new Promise<number>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (exit) => resolve(exit ?? -1));
    });
    return { code, stdout, stderr };
  }

  /** Every file under the home with its mode and content, to prove a command changed nothing. */
  async snapshot(): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const entry of (await readdir(this.home, { recursive: true })).sort()) {
      const stats = await lstat(this.path(entry));
      const mode = (stats.mode & 0o777).toString(8);
      if (stats.isSymbolicLink()) files[entry] = `link ${await readlink(this.path(entry))}`;
      else if (stats.isDirectory()) files[entry] = `dir ${mode}`;
      else files[entry] = `file ${mode} ${await readFile(this.path(entry), 'utf8')}`;
    }
    return files;
  }

  context() {
    const resolver: SecretResolver = {
      resolve: async (ref) => this.secrets[`${ref.scheme}:${ref.name}`],
    };
    return {
      documents: new Documents(),
      backup: new Backup(this.path('.backups')),
      secrets: resolver,
    };
  }
}

export function actions(plan: Plan): string[] {
  return plan.entries.map((entry) => `${entry.action} ${entry.resource}@${entry.target}`).sort();
}
