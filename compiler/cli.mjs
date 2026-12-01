// All paths supplied by the caller are relative to their current directory.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('.', import.meta.url));
const command = process.env.COMPILER_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
const result = spawnSync(command, ['-X', 'utf8', '-m', 'fcompiler.cli', ...process.argv.slice(2)], {
  stdio: 'inherit', windowsHide: true, env: { ...process.env, PYTHONPATH: root, PYTHONUTF8: '1' }
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
