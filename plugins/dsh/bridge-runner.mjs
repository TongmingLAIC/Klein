// Thin wrapper around upstream runtime/edge/bridge.mjs so the dsh plugin can
// pass initialInput (the CLI entrypoint does not expose it). Zero changes to
// the upstream file. Prints the same "Pairing code:" line the plugin parses.
//
//   node plugins/dsh/bridge-runner.mjs <engineDir> <bundle> <targetUrl> <port> <inputJson> <evidenceDir>
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';

const [engineDir, compilerBundle, targetUrl, port, inputJson, evidenceDir] = process.argv.slice(2);
if (!engineDir || !compilerBundle || !targetUrl) {
  console.error('usage: bridge-runner.mjs <engineDir> <bundle> <targetUrl> [port] [inputJson] [evidenceDir]');
  process.exit(2);
}
const { startBridge } = await import(pathToFileURL(join(resolve(engineDir), 'runtime', 'bridge.mjs')).href);
const bridge = await startBridge({
  port: port ? Number(port) : 4319,
  directory: evidenceDir ? resolve(evidenceDir) : resolve('output/bridge', new Date().toISOString().replaceAll(':', '-')),
  compilerBundle, targetUrl,
});
console.log(`Edge Runtime ready on 127.0.0.1:${bridge.port}`);
console.log(`Pairing code: ${bridge.token}`);
console.log(`Evidence: ${bridge.directory}`);
const stop = async () => { try { await bridge.close(); } catch {} process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
