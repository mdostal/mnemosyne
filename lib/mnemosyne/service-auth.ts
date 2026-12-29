/**
 * The Authorization header TypeScript callers send to the :8477 service
 * (src/server.mjs). Mirrors src/api-auth.mjs's clientAuthHeader() (PANT-1398):
 * the admin token when this process holds it (it passes both the read gate
 * and the write gate), else the API token from MNEMOSYNE_API_TOKEN or the
 * file named by MNEMOSYNE_API_TOKEN_FILE (the local vault drops it there),
 * else nothing. Read at call time so tests can stub the env per test. Never
 * throws; the service's 401/403 names what is missing.
 *
 * mn-06 (mnemosyne#101): also MNEMOSYNE_ADMIN_TOKEN_FILE, and with no token
 * set at all, the files `mnemosyne install` keeps in
 * <MNEMOSYNE_HOME>/secrets/{admin,api}-token.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function readQuiet(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

export function mnemosyneAuthHeader(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const adminFile = (env.MNEMOSYNE_ADMIN_TOKEN_FILE || '').trim();
  const apiFile = (env.MNEMOSYNE_API_TOKEN_FILE || '').trim();
  const home = (env.MNEMOSYNE_HOME || '').trim();
  const token =
    (env.MNEMOSYNE_ADMIN_TOKEN || '').trim() ||
    (adminFile && readQuiet(adminFile)) ||
    (env.MNEMOSYNE_API_TOKEN || '').trim() ||
    (apiFile && readQuiet(apiFile)) ||
    (home && (readQuiet(join(home, 'secrets', 'admin-token')) || readQuiet(join(home, 'secrets', 'api-token')))) ||
    '';
  return token ? { authorization: `Bearer ${token}` } : {};
}
