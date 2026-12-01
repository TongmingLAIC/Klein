import {join, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'

// Plugin config comes from the OpenClaw host (openclaw.json plugin entries),
// surfaced to the entry as api.pluginConfig. Credential-like values are never
// configured here: login is manual in the browser the plugin opens, and the
// A2A token lives in the host-managed token file.

export interface WorkflowPluginConfig {
  /** Plugin package root: the A2A host, runtime snapshot and default graphs dir. */
  pluginRoot: string
  graphsDir: string
  a2aPort: number
  tokenFile: string
  nodePath: string
}

// dist/config.js sits at the plugin package root's dist/, and the runtime
// snapshot (`npm run plugin:pack` in the repository) is generated directly
// into that root — so a plugin installed without a repository checkout still
// finds integrations/a2a/host.mjs, runtime/ and graphs/.
const bundledPluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

export function resolveConfig(raw: Record<string, unknown> | undefined | null): WorkflowPluginConfig {
  const graphsOverride = typeof raw?.graphsDir === 'string' ? raw.graphsDir.trim() : ''
  const a2aPort = typeof raw?.a2aPort === 'number' && Number.isInteger(raw.a2aPort) && raw.a2aPort > 0 && raw.a2aPort < 65536
    ? raw.a2aPort
    : 4621
  const tokenFile = typeof raw?.tokenFile === 'string' && raw.tokenFile.trim() ? raw.tokenFile.trim() : join(bundledPluginRoot, 'output', 'a2a', 'token')
  const nodePath = typeof raw?.nodePath === 'string' && raw.nodePath.trim() ? raw.nodePath.trim() : process.execPath
  return {
    pluginRoot: bundledPluginRoot,
    graphsDir: graphsOverride || join(bundledPluginRoot, 'graphs'),
    a2aPort,
    tokenFile,
    nodePath
  }
}
