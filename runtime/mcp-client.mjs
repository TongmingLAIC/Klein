import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function withMcp(origin, operation, name = 'scripted-demo-driver') {
  const client = new Client({ name, version: '0.3.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin)));
  try { return await operation(client); } finally { await client.close(); }
}

export function unwrap(result) {
  const data = result.structuredContent ?? JSON.parse(result.content[0].text);
  if (result.isError) throw Object.assign(new Error(data.message), { code: data.code });
  return data;
}
