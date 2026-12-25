import type { IncomingMessage, ServerResponse } from 'node:http';

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers?: Record<string, string>,
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 1024 * 1024,
  opts?: { allowEmpty?: boolean },
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeds ${maxBytes} bytes limit`);
    }
    chunks.push(buf);
  }
  if (total === 0) {
    if (opts?.allowEmpty) return {};
    throw new Error('Empty request body');
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
