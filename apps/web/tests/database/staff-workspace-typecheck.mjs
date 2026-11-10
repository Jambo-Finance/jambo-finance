import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, URL } from 'node:url';
import process from 'node:process';
const app = fileURLToPath(new URL('../../', import.meta.url));
const ts = createRequire(path.join(app, 'package.json'))('typescript');
const config = ts.readConfigFile(path.join(app, 'tsconfig.json'), ts.sys.readFile);
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, app);
const roots = ['next-env.d.ts', 'src/database/staff-workspace.ts', ...['contracts', 'validation', 'access', 'services', 'http-handler'].map(name => `src/server/staff-workspace/${name}.ts`)];
const program = ts.createProgram(roots.map(name => path.join(app, name)), {
  ...parsed.options, incremental: false, noEmit: true,
});
const errors = ts.getPreEmitDiagnostics(program);
if (errors.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(errors, {
    getCurrentDirectory: () => app, getCanonicalFileName: name => name, getNewLine: () => '\n',
  }));
  process.exitCode = 1;
} else process.stdout.write('Staff Workspace backend dependency closure: TypeScript passed, no emit or shared cache.\n');
