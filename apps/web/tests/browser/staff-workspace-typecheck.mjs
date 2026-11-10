import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
const config = ts.readConfigFile(path.join(app, 'tsconfig.json'), ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, app);
const folders = ['src/features/staff-workspace', 'src/app/[locale]/(staff)', 'src/app/[locale]/(staff-invitation)', 'src/app/api/staff-workspace'];
const roots = ['next-env.d.ts', 'src/server/staff-workspace/transport.ts', 'src/server/staff-workspace/invitation-email.ts', 'src/proxy.ts'];
for (const folder of folders) roots.push(...(await readdir(path.join(app, folder), { recursive: true }))
  .filter(name => /\.tsx?$/.test(name)).map(name => path.join(folder, name)));
const program = ts.createProgram(roots.map(name => path.join(app, name)), { ...parsed.options, incremental: false, noEmit: true });
const errors = ts.getPreEmitDiagnostics(program);
if (errors.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(errors, {
    getCurrentDirectory: () => app, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }));
  process.exitCode = 1;
} else process.stdout.write('Staff Workspace routes, UI and server dependency closure: TypeScript passed; no shared cache or emit.\n');
