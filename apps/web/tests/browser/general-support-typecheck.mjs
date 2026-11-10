import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
const config = ts.readConfigFile(path.join(app, 'tsconfig.json'), ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, app);
const roots = ['next-env.d.ts', 'src/database/general-support.ts',
  'src/server/staff-workspace/access.ts', 'src/features/staff-workspace/frame.tsx',
  'src/features/staff-workspace/overview.tsx', 'src/features/client-account/home.tsx',
  'src/features/authentication/continuation.ts', 'tests/browser/general-support-fixture.tsx'];
for (const folder of ['src/features/general-support', 'src/server/general-support',
  'src/app/[locale]/(staff)/staff/work/general-support',
  'src/app/[locale]/(client)/account/support', 'src/app/[locale]/(public)/support', 'src/app/api/general-support']) {
  roots.push(...(await readdir(path.join(app, folder), { recursive: true }))
    .filter(name => /\.tsx?$/.test(name)).map(name => path.join(folder, name)));
}
const program = ts.createProgram(roots.map(name => path.join(app, name)), {
  ...parsed.options, noEmit: true, incremental: false,
});
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => app, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }));
  process.exitCode = 1;
} else process.stdout.write('General support schema/services/API/Staff+Account+guest routes, UI and dependency closure: TypeScript passed; no emit or shared cache.\n');
