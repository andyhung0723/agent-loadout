import { parse as readToml, TomlError } from 'smol-toml';
import type { Plain } from './values.ts';

/** Shown as one line. Parsers quote the text they stop at, and that can be a secret. */
export class FileError extends Error {}

export function parseJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    const [, line, column] = /\(line (\d+) column (\d+)\)$/.exec((error as Error).message) ?? [];
    throw new FileError(`${file}: invalid JSON${line ? placeOf(line, column) : ''}`);
  }
}

export function parseToml(file: string, text: string): Plain {
  try {
    return readToml(text);
  } catch (error) {
    throw new FileError(`${file}: ${describeTomlError(error)}`);
  }
}

export function describeTomlError(error: unknown): string {
  return `invalid TOML${error instanceof TomlError ? placeOf(error.line, error.column) : ''}`;
}

function placeOf(line: unknown, column: unknown): string {
  return ` (line ${line}, column ${column})`;
}
