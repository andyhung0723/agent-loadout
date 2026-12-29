/**
 * What each command accepts. Anything else is refused before the command runs: an ignored
 * `--dry-run` or a forgotten `--only` would otherwise change more than was asked for.
 */
interface CommandShape {
  options: readonly string[];
  /** How many arguments may follow the command. */
  maxArguments: number;
  hint?: (unexpected: string) => string;
}

const COMMON_OPTIONS = ['manifest', 'state', 'json'];

const suggestOnly = (command: string) => (unexpected: string) =>
  `to limit it to one resource: loadout ${command} --only ${unexpected}`;

const COMMANDS: Record<string, CommandShape> = {
  status: { options: ['unmanaged'], maxArguments: 0 },
  plan: { options: ['only', 'dry-run'], maxArguments: 0, hint: suggestOnly('plan') },
  apply: { options: ['only', 'dry-run'], maxArguments: 0, hint: suggestOnly('apply') },
  import: { options: ['write', 'force', 'secrets', 'dry-run'], maxArguments: 0 },
  adopt: { options: ['into', 'dry-run'], maxArguments: Infinity },
  agent: { options: ['out', 'add', 'force'], maxArguments: 2 },
  capture: { options: ['secrets', 'no-apply', 'dry-run'], maxArguments: 2 },
  secret: { options: [], maxArguments: 2 },
  toggle: { options: ['no-apply', 'dry-run'], maxArguments: 3 },
  release: { options: ['dry-run'], maxArguments: Infinity },
  prune: { options: ['keep', 'older-than', 'dry-run'], maxArguments: 0 },
  history: { options: [], maxArguments: 0 },
  restore: { options: ['only', 'dry-run'], maxArguments: 1 },
};

/** The reason a call can't be run as written, or null. Unknown commands are left to the caller. */
export function describeMisuse(
  command: string | undefined,
  args: readonly string[],
  givenOptions: readonly string[],
): string | null {
  if (command === undefined || !Object.hasOwn(COMMANDS, command)) return null;
  const shape = COMMANDS[command]!;

  const accepted = [...shape.options, ...COMMON_OPTIONS];
  const unknown = givenOptions.filter((option) => !accepted.includes(option));
  if (unknown.length > 0) {
    return [
      `loadout ${command} does not take ${listOptions(unknown)}; nothing was changed.`,
      `It takes: ${listOptions(accepted)}`,
    ].join('\n');
  }

  if (args.length <= shape.maxArguments) return null;
  if (command === 'secret') {
    return 'loadout secret takes only a name; nothing was stored. Pipe the value in: pbpaste | loadout secret set <name>';
  }
  const unexpected = args[shape.maxArguments]!;
  const hint = shape.hint ? `; ${shape.hint(unexpected)}` : '';
  return `loadout ${command}: unexpected argument "${unexpected}"; nothing was changed${hint}`;
}

function listOptions(names: readonly string[]): string {
  return [...new Set(names)].map((name) => `--${name}`).join(', ');
}
