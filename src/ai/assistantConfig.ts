import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveUserDataRoot } from '../core/projectStore';

export type AssistantProvider = 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'custom';
export type StockProviderId = 'pexels' | 'pixabay' | 'freesound';
export type AssistantStorageMode = 'safeStorage' | 'fallback';

export const ASSISTANT_PROVIDERS: readonly AssistantProvider[] = [
  'openai',
  'anthropic',
  'gemini',
  'deepseek',
  'custom',
] as const;

export const STOCK_PROVIDERS: readonly StockProviderId[] = [
  'pexels',
  'pixabay',
  'freesound',
] as const;

export interface ProviderDefaultSpec {
  provider: AssistantProvider;
  labelZh: string;
  labelEn: string;
  defaultBaseUrl: string;
  defaultModel: string;
}

export const PROVIDER_DEFAULTS: Record<AssistantProvider, ProviderDefaultSpec> = {
  openai: {
    provider: 'openai',
    labelZh: 'OpenAI',
    labelEn: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
  },
  anthropic: {
    provider: 'anthropic',
    labelZh: 'Anthropic (Claude)',
    labelEn: 'Anthropic (Claude)',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-3-5-sonnet-latest',
  },
  gemini: {
    provider: 'gemini',
    labelZh: 'Google Gemini',
    labelEn: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash',
  },
  deepseek: {
    provider: 'deepseek',
    labelZh: 'DeepSeek',
    labelEn: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
  },
  custom: {
    provider: 'custom',
    labelZh: '自定义兼容接口',
    labelEn: 'Custom OpenAI-Compatible',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5:14b',
  },
};

export interface SecretCipher {
  encrypt(plain: string): Buffer;
  decrypt(buf: Buffer): string;
}

export interface SafeStorageLike {
  isEncryptionAvailable?: () => boolean;
  encryptString(value: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface SanitizedStockProviderStatus {
  configured: boolean;
  maskedKey?: string;
}

export interface SanitizedAssistantConfig {
  configured: boolean;
  provider: AssistantProvider;
  baseUrl: string;
  model: string;
  maskedKey?: string;
  storageMode: AssistantStorageMode;
  stockProviders: Record<StockProviderId, SanitizedStockProviderStatus>;
}

export interface AssistantConfigPatch {
  provider?: AssistantProvider;
  baseUrl?: string;
  model?: string;
  /**
   * Non-empty string sets/replaces the encrypted API key.
   * `null` clears the stored API key.
   * `undefined` or `''` preserves the existing key unless `clearApiKey: true` is passed.
   */
  apiKey?: string | null;
  clearApiKey?: boolean;
  stockKeys?: Partial<Record<StockProviderId, string | null>>;
}

export interface ResolvedAssistantSecrets {
  provider: AssistantProvider;
  baseUrl: string;
  model: string;
  apiKey?: string;
  stockKeys: Partial<Record<StockProviderId, string>>;
  storageMode: AssistantStorageMode;
}

export interface AssistantConfigStoreOptions {
  userDataRoot?: string;
  dataDir?: string;
  cipher?: SecretCipher;
  isEncryptionAvailable?: () => boolean;
}

interface StoredConfigEnvelope {
  version: 1;
  storageMode: AssistantStorageMode;
  provider: AssistantProvider;
  baseUrl: string;
  model: string;
  encryptedApiKey?: string;
  stockKeys?: Partial<Record<StockProviderId, string>>;
  updatedAt: string;
}

const CONFIG_FILENAME = 'ai-config.enc';

export function maskSecret(secret: string | undefined | null): string | undefined {
  if (!secret || typeof secret !== 'string') return undefined;
  const trimmed = secret.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 4) return '****';
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 2)}***${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
}

export function normalizeProvider(raw: unknown): AssistantProvider {
  if (
    raw === 'openai' ||
    raw === 'anthropic' ||
    raw === 'gemini' ||
    raw === 'deepseek' ||
    raw === 'custom'
  ) {
    return raw;
  }
  return 'openai';
}

export function createSafeStorageCipher(
  safeStorage: SafeStorageLike | null | undefined,
): { cipher?: SecretCipher; available: boolean } {
  if (!safeStorage) {
    return { available: false };
  }
  let available = true;
  if (typeof safeStorage.isEncryptionAvailable === 'function') {
    try {
      available = Boolean(safeStorage.isEncryptionAvailable());
    } catch {
      available = false;
    }
  }
  if (!available) {
    return { available: false };
  }
  return {
    available: true,
    cipher: {
      encrypt: (plain: string) => safeStorage.encryptString(plain),
      decrypt: (buf: Buffer) => safeStorage.decryptString(buf),
    },
  };
}

function createFallbackLocalCipher(userDataRoot: string): SecretCipher {
  const key = createHash('sha256')
    .update(`zuoren-jiandao-2|${os.hostname()}|${os.userInfo().username}|${path.resolve(userDataRoot)}`)
    .digest();
  return {
    encrypt(plain: string): Buffer {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([Buffer.from('FB01', 'ascii'), iv, tag, enc]);
    },
    decrypt(buf: Buffer): string {
      if (buf.length < 4 + 12 + 16 || buf.subarray(0, 4).toString('ascii') !== 'FB01') {
        throw new Error('Invalid fallback secret envelope');
      }
      const iv = buf.subarray(4, 16);
      const tag = buf.subarray(16, 32);
      const data = buf.subarray(32);
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    },
  };
}

async function writeAtomicUtf8(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  await rename(tmpPath, filePath);
}

export class AssistantConfigStore {
  private readonly userDataRoot: string;
  private readonly configPath: string;
  private readonly injectedCipher?: SecretCipher;
  private readonly encryptionCheck?: () => boolean;
  private readonly fallbackCipher: SecretCipher;

  constructor(opts: AssistantConfigStoreOptions = {}) {
    this.userDataRoot = opts.userDataRoot ?? opts.dataDir ?? resolveUserDataRoot();
    this.configPath = path.join(this.userDataRoot, CONFIG_FILENAME);
    this.injectedCipher = opts.cipher;
    this.encryptionCheck = opts.isEncryptionAvailable;
    this.fallbackCipher = createFallbackLocalCipher(this.userDataRoot);
  }

  getConfigPath(): string {
    return this.configPath;
  }

  private getActiveStorageMode(): AssistantStorageMode {
    if (!this.injectedCipher) return 'fallback';
    if (this.encryptionCheck) {
      try {
        if (!this.encryptionCheck()) return 'fallback';
      } catch {
        return 'fallback';
      }
    }
    return 'safeStorage';
  }

  private encryptSecret(plain: string, mode: AssistantStorageMode): string {
    const cipher = mode === 'safeStorage' && this.injectedCipher ? this.injectedCipher : this.fallbackCipher;
    return cipher.encrypt(plain).toString('base64');
  }

  private decryptSecret(encoded: string | undefined, mode: AssistantStorageMode): string | undefined {
    if (!encoded) return undefined;
    const buf = Buffer.from(encoded, 'base64');
    if (mode === 'safeStorage') {
      if (this.injectedCipher) {
        try {
          const plain = this.injectedCipher.decrypt(buf).trim();
          return plain || undefined;
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    try {
      const plain = this.fallbackCipher.decrypt(buf).trim();
      return plain || undefined;
    } catch {
      return undefined;
    }
  }

  private async readEnvelope(): Promise<StoredConfigEnvelope> {
    const defaults = PROVIDER_DEFAULTS.openai;
    const activeMode = this.getActiveStorageMode();
    if (!existsSync(this.configPath)) {
      return {
        version: 1,
        storageMode: activeMode,
        provider: 'openai',
        baseUrl: defaults.defaultBaseUrl,
        model: defaults.defaultModel,
        stockKeys: {},
        updatedAt: new Date(0).toISOString(),
      };
    }
    try {
      const raw = await readFile(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredConfigEnvelope>;
      const provider = normalizeProvider(parsed.provider);
      const pDef = PROVIDER_DEFAULTS[provider];
      const storageMode: AssistantStorageMode =
        parsed.storageMode === 'safeStorage' ? 'safeStorage' : 'fallback';
      return {
        version: 1,
        storageMode,
        provider,
        baseUrl:
          typeof parsed.baseUrl === 'string' && parsed.baseUrl.trim()
            ? parsed.baseUrl.trim()
            : pDef.defaultBaseUrl,
        model:
          typeof parsed.model === 'string' && parsed.model.trim()
            ? parsed.model.trim()
            : pDef.defaultModel,
        ...(typeof parsed.encryptedApiKey === 'string'
          ? { encryptedApiKey: parsed.encryptedApiKey }
          : {}),
        stockKeys:
          parsed.stockKeys && typeof parsed.stockKeys === 'object' ? { ...parsed.stockKeys } : {},
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    } catch {
      return {
        version: 1,
        storageMode: activeMode,
        provider: 'openai',
        baseUrl: defaults.defaultBaseUrl,
        model: defaults.defaultModel,
        stockKeys: {},
        updatedAt: new Date(0).toISOString(),
      };
    }
  }

  async resolveRuntimeSecrets(): Promise<ResolvedAssistantSecrets> {
    const env = await this.readEnvelope();
    const apiKey = this.decryptSecret(env.encryptedApiKey, env.storageMode);
    const stockKeys: Partial<Record<StockProviderId, string>> = {};
    for (const sp of STOCK_PROVIDERS) {
      const dec = this.decryptSecret(env.stockKeys?.[sp], env.storageMode);
      if (dec) {
        stockKeys[sp] = dec;
      }
    }
    return {
      provider: env.provider,
      baseUrl: env.baseUrl,
      model: env.model,
      ...(apiKey ? { apiKey } : {}),
      stockKeys,
      storageMode: this.getActiveStorageMode(),
    };
  }

  async getSanitizedConfig(): Promise<SanitizedAssistantConfig> {
    const secrets = await this.resolveRuntimeSecrets();
    const maskedKey = maskSecret(secrets.apiKey);
    const stockProviders: Record<StockProviderId, SanitizedStockProviderStatus> = {
      pexels: {
        configured: Boolean(secrets.stockKeys.pexels),
        ...(secrets.stockKeys.pexels ? { maskedKey: maskSecret(secrets.stockKeys.pexels) } : {}),
      },
      pixabay: {
        configured: Boolean(secrets.stockKeys.pixabay),
        ...(secrets.stockKeys.pixabay ? { maskedKey: maskSecret(secrets.stockKeys.pixabay) } : {}),
      },
      freesound: {
        configured: Boolean(secrets.stockKeys.freesound),
        ...(secrets.stockKeys.freesound ? { maskedKey: maskSecret(secrets.stockKeys.freesound) } : {}),
      },
    };
    return {
      configured: Boolean(secrets.apiKey),
      provider: secrets.provider,
      baseUrl: secrets.baseUrl,
      model: secrets.model,
      ...(maskedKey ? { maskedKey } : {}),
      storageMode: secrets.storageMode,
      stockProviders,
    };
  }

  async updateConfig(patch: AssistantConfigPatch): Promise<SanitizedAssistantConfig> {
    const currentSecrets = await this.resolveRuntimeSecrets();
    const targetMode = this.getActiveStorageMode();

    const nextProvider =
      patch.provider !== undefined ? normalizeProvider(patch.provider) : currentSecrets.provider;
    const providerDefaults = PROVIDER_DEFAULTS[nextProvider];

    const nextBaseUrl =
      typeof patch.baseUrl === 'string' && patch.baseUrl.trim()
        ? patch.baseUrl.trim()
        : patch.provider !== undefined && patch.provider !== currentSecrets.provider
          ? providerDefaults.defaultBaseUrl
          : currentSecrets.baseUrl || providerDefaults.defaultBaseUrl;

    const nextModel =
      typeof patch.model === 'string' && patch.model.trim()
        ? patch.model.trim()
        : patch.provider !== undefined && patch.provider !== currentSecrets.provider
          ? providerDefaults.defaultModel
          : currentSecrets.model || providerDefaults.defaultModel;

    let nextApiKey = currentSecrets.apiKey;
    if (patch.clearApiKey === true || patch.apiKey === null) {
      nextApiKey = undefined;
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
      nextApiKey = patch.apiKey.trim();
    }

    const nextStockKeys: Partial<Record<StockProviderId, string>> = {
      ...currentSecrets.stockKeys,
    };
    if (patch.stockKeys && typeof patch.stockKeys === 'object') {
      for (const sp of STOCK_PROVIDERS) {
        if (!(sp in patch.stockKeys)) continue;
        const val = patch.stockKeys[sp];
        if (val === null) {
          delete nextStockKeys[sp];
        } else if (typeof val === 'string' && val.trim()) {
          nextStockKeys[sp] = val.trim();
        }
      }
    }

    const encryptedStockKeys: Partial<Record<StockProviderId, string>> = {};
    for (const sp of STOCK_PROVIDERS) {
      const val = nextStockKeys[sp];
      if (val) {
        encryptedStockKeys[sp] = this.encryptSecret(val, targetMode);
      }
    }

    const envelope: StoredConfigEnvelope = {
      version: 1,
      storageMode: targetMode,
      provider: nextProvider,
      baseUrl: nextBaseUrl,
      model: nextModel,
      ...(nextApiKey ? { encryptedApiKey: this.encryptSecret(nextApiKey, targetMode) } : {}),
      stockKeys: encryptedStockKeys,
      updatedAt: new Date().toISOString(),
    };

    await writeAtomicUtf8(this.configPath, JSON.stringify(envelope, null, 2));
    return this.getSanitizedConfig();
  }
}

export async function getSanitizedAssistantConfig(
  opts?: AssistantConfigStoreOptions,
): Promise<SanitizedAssistantConfig> {
  return new AssistantConfigStore(opts).getSanitizedConfig();
}

export async function updateAssistantConfig(
  patch: AssistantConfigPatch,
  opts?: AssistantConfigStoreOptions,
): Promise<SanitizedAssistantConfig> {
  return new AssistantConfigStore(opts).updateConfig(patch);
}
