// Pipe input can arrive incrementally and may be nonblocking on the host.
// Async iteration waits for readiness instead of surfacing readFileSync EAGAIN.
export async function readJSONStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
