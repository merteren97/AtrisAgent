// The user runs a named Cloudflare tunnel or ngrok outside AtrisAgent.
// Pin one specific remote root and keep the main gateway off the public route.
export function stableEndpoint(chat: string, env: NodeJS.ProcessEnv = process.env) {
  if (!chat || env.ATRIS_MCP_ROOT !== chat) return;
  const origin = env.ATRIS_MCP_ORIGIN ?? '';
  const port = Number(env.ATRIS_MCP_PORT);
  if (!/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(origin)
    || origin.length > 261 || origin.endsWith('.trycloudflare.com')
    || origin.endsWith('.localhost') || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw Error('Invalid stable MCP origin or port.');
  }
  return { origin, port };
}
