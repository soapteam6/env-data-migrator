// Demo mode: starts two in-memory practice environments and the app pointed at them.
// Nothing here touches a real environment.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock } from './mock-dataverse.js';
import { sourceSchema, destSchema, sourceRows, destRows } from './fixtures.js';

const s = await createMock(sourceSchema(), sourceRows());
const d = await createMock(destSchema(), destRows());
console.log(`Practice environments are running.\n  Source ID:      ${s.url}\n  Destination ID: ${d.url}\nPaste those into the two Environment ID boxes.\n`);
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const child = spawn(process.execPath, [path.join(root, 'server.js'), ...process.argv.slice(2)], {
  stdio: 'inherit', env: { ...process.env, MIGRATOR_TEST_TOKEN: 'test-token' },
});
child.on('exit', code => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { child.kill(); process.exit(0); });
process.on('exit', () => child.kill());
