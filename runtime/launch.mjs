import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { createWriteStream, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = name => join(root, name);
export function permissionArgs(directory, extraRead = []) {
  const dependencies = join(root, 'node_modules');
  // Node checks resolved module files when this checkout uses a junction.
  // Grant that dependency directory only, never its enclosing workspace.
  const reads = [source('runtime'), dependencies, realpathSync(dependencies), join(root, 'package.json'), directory, ...extraRead];
  return ['--permission', ...new Set(reads.map(path => `--allow-fs-read=${path}`)), `--allow-fs-write=${directory}`];
}
export async function launchService({ directory, port = 0, env = {}, extraRead = [] }) {
  await mkdir(directory, { recursive: true });
  const temporaryDir = join(directory, 'tmp');
  await mkdir(temporaryDir, { recursive: true });
  const child = spawn(process.execPath, [...permissionArgs(directory, extraRead), source('runtime/server.mjs')], {
    cwd: source('runtime'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, NODE_OPTIONS: '', TEMP: temporaryDir, TMP: temporaryDir, TMPDIR: temporaryDir,
      RUNTIME_PORT: String(port), RUNTIME_DATA_DIR: directory, ...env }
  });
  child.stdout.pipe(createWriteStream(join(directory, 'stdout.log')));
  child.stderr.pipe(createWriteStream(join(directory, 'stderr.log')));
  let errorOutput = '';
  child.stderr.on('data', data => { errorOutput = (errorOutput + data).slice(-12000); });
  const messages = [];
  child.on('message', message => messages.push(message));
  const ready = await new Promise((done, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Runtime startup timeout: ${errorOutput}`)); }, 30000);
    const failed = (code, signal) => { clearTimeout(timer); reject(new Error(`Runtime exited (${code ?? signal}): ${errorOutput}`)); };
    child.once('exit', failed); child.once('error', error => { clearTimeout(timer); reject(error); });
    child.on('message', message => {
      if (message.type !== 'ready') return;
      clearTimeout(timer); child.removeListener('exit', failed); done(message);
    });
  });
  return { ...ready, child, messages, directory, async stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(done => {
      const timer = setTimeout(() => child.kill(), 5000);
      child.once('exit', () => { clearTimeout(timer); done(); });
      if (child.connected) child.send({ type: 'shutdown' }); else child.kill();
    });
  } };
}
export async function freePort() {
  const server = createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  await new Promise(done => server.close(done));
  return port;
}
