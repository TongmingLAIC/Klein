import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const compiler = fileURLToPath(new URL('../compiler/', import.meta.url));
const result = spawnSync(process.env.COMPILER_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'),
  ['-X', 'utf8', '-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_*.py'], {
    cwd: compiler, stdio: 'inherit', windowsHide: true, env: { ...process.env, PYTHONPATH: compiler, PYTHONUTF8: '1', FCOMPILER_CHROME_BIN: process.env.FCOMPILER_CHROME_BIN ?? chromium.executablePath() }
  });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
