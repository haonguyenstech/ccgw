import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HOME_DIR } from './config.mjs';

export function saveApiKey(provider, key) {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const tempFile = path.join(HOME_DIR, `${provider}-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tempFile, key + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(tempFile, path.join(HOME_DIR, `${provider}.key`));
  } finally {
    fs.rmSync(tempFile, { force: true });
  }
}

export function readApiKey(provider, envName, source, envFile) {
  if (source === 'saved') return fs.readFileSync(path.join(HOME_DIR, `${provider}.key`), 'utf8').trim();
  if (envFile) {
    const env = fs.readFileSync(envFile, 'utf8');
    const pattern = String.raw`^[ \t]*(?:export[ \t]+)?${envName}[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#]*))`;
    const entry = env.match(new RegExp(pattern, 'm'));
    return (entry?.[1] ?? entry?.[2] ?? entry?.[3] ?? '').trim();
  }
  return process.env[envName]?.trim() || '';
}
