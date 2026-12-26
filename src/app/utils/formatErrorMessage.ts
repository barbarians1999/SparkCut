const IPC_REMOTE_ERROR_PREFIX =
  /^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/;

export function stripIpcErrorPrefix(raw: string): string {
  let msg = raw.trim();
  for (let i = 0; i < 2; i += 1) {
    const next = msg.replace(IPC_REMOTE_ERROR_PREFIX, '').trim();
    if (next === msg) break;
    msg = next;
  }
  return msg || raw;
}

export function formatUserErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return stripIpcErrorPrefix(raw);
}
