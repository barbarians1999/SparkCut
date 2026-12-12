import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getPlatformAdapter } from '../../platform/index';
import type {
  CapabilityProbeInfo,
  LocalAiCapability,
  MainToWorkerMessage,
  SemanticSearchCandidate,
  SemanticSearchMatch,
  SemanticSearchResult,
  WorkerToMainMessage,
} from '../workerSupervisor';

const UNAVAILABLE_MODEL_REASON =
  '本地模型未安装，该增强功能不可用，不影响剪辑与导出';

const MODEL_EXTENSIONS = new Set(['.onnx', '.bin', '.safetensors', '.gguf']);

function sendMsg(msg: WorkerToMainMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function getDefaultSemanticModelDir(): string {
  return path.join(getPlatformAdapter().getDataDir(), 'models', 'semantic');
}

function resolveSemanticModelEnv(customModelDir?: string): {
  ready: boolean;
  modelDir: string;
  modelFile?: string;
} {
  const defaultDir = getDefaultSemanticModelDir();
  const activeDir = customModelDir?.trim()
    ? path.normalize(customModelDir.trim())
    : process.env.ZUOREN_SEMANTIC_MODEL_DIR?.trim()
      ? path.normalize(process.env.ZUOREN_SEMANTIC_MODEL_DIR.trim())
      : defaultDir;

  if (process.env.ZUOREN_DISABLE_LOCAL_AI === '1') {
    return { ready: false, modelDir: activeDir };
  }

  const explicitModel = process.env.ZUOREN_CLAP_MODEL?.trim();
  if (explicitModel && existsSync(explicitModel)) {
    try {
      const st = statSync(explicitModel);
      if (st.isFile() && st.size > 0) {
        return {
          ready: true,
          modelDir: path.dirname(path.normalize(explicitModel)),
          modelFile: path.normalize(explicitModel),
        };
      }
    } catch {
      // ignore
    }
  }

  const dirsToCheck = customModelDir?.trim()
    ? [activeDir, defaultDir]
    : [activeDir];
  for (const dir of dirsToCheck) {
    if (!dir || !existsSync(dir)) continue;
    try {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (!ent.isFile()) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (!MODEL_EXTENSIONS.has(ext)) continue;
        const full = path.join(dir, ent.name);
        const st = statSync(full);
        if (st.size > 0) {
          return { ready: true, modelDir: dir, modelFile: path.normalize(full) };
        }
      }
    } catch {
      // ignore
    }
  }

  return { ready: false, modelDir: activeDir };
}

function probeCapability(): Partial<Record<LocalAiCapability, CapabilityProbeInfo>> {
  const info = resolveSemanticModelEnv();
  return {
    semantic: info.ready
      ? { available: true }
      : { available: false, reason: UNAVAILABLE_MODEL_REASON },
  };
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 1e-8 ? dot / denom : 0;
}

function tokenizeBigrams(text: string): Set<string> {
  const clean = text.toLowerCase().trim();
  const tokens = new Set<string>();
  for (const word of clean.split(/[\s,，。！？；：、./\\_-]+/)) {
    if (word) tokens.add(word);
  }
  const compact = clean.replace(/\s+/g, '');
  for (let i = 0; i + 1 < compact.length; i += 1) {
    tokens.add(compact.slice(i, i + 2));
  }
  return tokens;
}

function lexicalSimilarity(query: string, candidateText: string): number {
  const qSet = tokenizeBigrams(query);
  const cSet = tokenizeBigrams(candidateText);
  if (qSet.size === 0 || cSet.size === 0) return 0;
  let overlap = 0;
  for (const tok of qSet) {
    if (cSet.has(tok)) overlap += 1;
  }
  return overlap / Math.sqrt(qSet.size * cSet.size);
}

async function runSemanticSearch(options: Record<string, unknown>): Promise<SemanticSearchResult> {
  const customModelDir =
    typeof options.modelDir === 'string' ? options.modelDir : undefined;
  const env = resolveSemanticModelEnv(customModelDir);

  if (!env.ready) {
    return {
      ok: false,
      available: false,
      reason: UNAVAILABLE_MODEL_REASON,
      results: [],
      modelDir: env.modelDir,
    };
  }

  const query = String(options.query ?? '').trim();
  const topK = Math.max(
    1,
    Math.min(100, Math.round(typeof options.topK === 'number' ? options.topK : 10)),
  );
  const minScore =
    typeof options.minScore === 'number' && Number.isFinite(options.minScore)
      ? options.minScore
      : 0.05;

  let candidates: SemanticSearchCandidate[] = Array.isArray(options.candidates)
    ? (options.candidates as SemanticSearchCandidate[])
    : [];

  if (candidates.length === 0) {
    const indexPath = path.join(env.modelDir, 'semantic-index.json');
    if (existsSync(indexPath)) {
      try {
        const raw = await readFile(indexPath, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          candidates = parsed as SemanticSearchCandidate[];
        }
      } catch {
        // ignore invalid index file
      }
    }
  }

  if (!query || candidates.length === 0) {
    return {
      ok: true,
      available: true,
      results: [],
      modelDir: env.modelDir,
    };
  }

  const queryEmbedding = Array.isArray(options.queryEmbedding)
    ? (options.queryEmbedding as number[])
    : null;

  const scored: SemanticSearchMatch[] = [];
  for (const cand of candidates) {
    if (!cand || typeof cand.id !== 'string') continue;
    let score = 0;
    const textCorpus = [cand.text ?? '', ...(cand.tags ?? [])].join(' ').trim();
    if (queryEmbedding && Array.isArray(cand.embedding) && cand.embedding.length > 0) {
      score = cosineSimilarity(queryEmbedding, cand.embedding);
    } else if (textCorpus) {
      score = lexicalSimilarity(query, textCorpus);
    }
    if (score >= minScore) {
      scored.push({
        id: cand.id,
        score: Math.round(score * 10000) / 10000,
        ...(textCorpus ? { matchedText: textCorpus } : {}),
        ...(cand.srcPath ? { srcPath: cand.srcPath } : {}),
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  return {
    ok: true,
    available: true,
    results: scored.slice(0, topK),
    modelDir: env.modelDir,
  };
}

async function handleRun(action: string, payload: unknown): Promise<unknown> {
  const opts = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
  switch (action) {
    case 'status':
      return probeCapability();
    case 'semantic-search':
      return runSemanticSearch(opts);
    default:
      throw new Error(`semanticWorker 不支持的操作: ${action}`);
  }
}

function shutdownWorker(): void {
  process.exit(0);
}

process.on('message', (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as MainToWorkerMessage;

  if (msg.kind === 'ping') {
    sendMsg({ kind: 'pong', id: msg.id, capabilities: probeCapability() });
    return;
  }

  if (msg.kind === 'cancel') {
    return;
  }

  if (msg.kind === 'shutdown') {
    shutdownWorker();
    return;
  }

  if (msg.kind === 'run') {
    void handleRun(msg.action, msg.payload)
      .then((data) => {
        sendMsg({ kind: 'result', requestId: msg.requestId, ok: true, data });
      })
      .catch((err) => {
        sendMsg({
          kind: 'result',
          requestId: msg.requestId,
          ok: false,
          error: {
            message: err instanceof Error ? err.message : String(err),
            name: err instanceof Error ? err.name : 'Error',
          },
        });
      });
  }
});

process.on('SIGTERM', shutdownWorker);
process.on('SIGINT', shutdownWorker);

sendMsg({ kind: 'ready', pid: process.pid, capabilities: probeCapability() });
