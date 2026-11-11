import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
export const intakeMigrationTags = Object.freeze([
  '0000_authentication', '0001_authentication_evidence', '0002_authenticator_version',
  '0003_session_references', '0004_case_foundation', '0005_filing_request_names',
  '0006_tax_filing_case_names', '0007_passkey_credential_uniqueness', '0008_session_access_policy',
  '0009_staff_workspace', '0010_tax_filing_case_intake',
]);

/** Copy only the reviewed historical prefix into an already-owned fixture.
 * The normal Drizzle migrator remains responsible for applying this copy. */
export async function copyIntakeMigrationPrefix(directory) {
  assert.match(directory, /^\/tmp\/tax-filing-case-schema-[A-Za-z0-9]+$/);
  const active = JSON.parse(await readFile(path.join(migrations, 'meta/_journal.json'), 'utf8'));
  const entries = active.entries.slice(0, intakeMigrationTags.length);
  assert.deepEqual(entries.map(entry => entry.tag), intakeMigrationTags);
  const folder = path.join(directory, 'registered-prefix-0010');
  await mkdir(path.join(folder, 'meta'), { recursive: true });
  await writeFile(path.join(folder, 'meta/_journal.json'), JSON.stringify({ ...active, entries }));
  for (const entry of entries) {
    await writeFile(path.join(folder, `${entry.tag}.sql`),
      await readFile(path.join(migrations, `${entry.tag}.sql`)));
  }
  return folder;
}
