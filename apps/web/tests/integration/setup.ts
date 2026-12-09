/**
 * Loads the repository-root `.env.local` into `process.env` for the integration
 * suite.
 *
 * Vitest does not load Next.js env files, and the values are not exported into
 * the shell, so the file is parsed directly. Existing environment variables
 * always win, which lets CI inject its own project credentials.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENV_FILE = fileURLToPath(new URL('../../../../.env.local', import.meta.url));

function loadEnvFile(path: string): void {
  let contents: string;
  try {
    contents = readFileSync(path, 'utf8');
  } catch {
    return;
  }

  for (const rawLine of contents.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf('=');
    if (separator === -1) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key.length === 0 || process.env[key] !== undefined) {
      continue;
    }
    process.env[key] = value;
  }
}

loadEnvFile(ENV_FILE);
