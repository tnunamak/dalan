// Test tripwire for SQLite opens. Assigning sqlite.DatabaseSync does not reach code that wrote
// `import { DatabaseSync } from 'node:sqlite'`: syncBuiltinESMExports does not refresh node:sqlite.
// So serve every later import of node:sqlite from a wrapper whose DatabaseSync calls check(file, options) first.
import { registerHooks } from 'node:module';

const CHECK = Symbol.for('dalan.test.sqliteOpenCheck');
const sqlite = process.getBuiltinModule('node:sqlite');
const others = Object.keys(sqlite).filter(name => name !== 'DatabaseSync' && name !== 'default');
const wrapper = 'data:text/javascript,' + encodeURIComponent(`
const sqlite = process.getBuiltinModule('node:sqlite');
export class DatabaseSync extends sqlite.DatabaseSync {
  // A file: URL (the start fence's no-create open) names the same file as its path.
  constructor(file, ...rest) { globalThis[Symbol.for('dalan.test.sqliteOpenCheck')](file instanceof URL ? process.getBuiltinModule('node:url').fileURLToPath(file) : file, ...rest); super(file, ...rest); }
}
${others.map(name => `export const ${name} = sqlite.${name};`).join('\n')}
export default { ...sqlite, DatabaseSync };
`);

export function guardSqliteOpens(check) {
  globalThis[CHECK] = check;
  registerHooks({ resolve(specifier, context, next) {
    return specifier === 'node:sqlite' ? { url: wrapper, shortCircuit: true } : next(specifier, context);
  } });
}
