// Bounded WebGL2 WebGLTexture & WebGLFramebuffer pool keyed by (width, height)
// with LRU eviction for long (>10 min) timelines.

export interface PooledTarget {
  width: number;
  height: number;
  fb: WebGLFramebuffer;
  tex: WebGLTexture;
  bytes: number;
  lastUsedSeq: number;
}

export interface PooledTexture {
  width: number;
  height: number;
  tex: WebGLTexture;
  bytes: number;
  lastUsedSeq: number;
}

export interface TexturePoolStats {
  pooledTargets: number;
  pooledTextures: number;
  activeTargets: number;
  activeTextures: number;
  pooledBytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface TexturePoolOptions {
  maxPooledBytes?: number;
  maxEntries?: number;
}

export interface TexturePoolInUseSnapshot {
  readonly targets: ReadonlySet<PooledTarget>;
  readonly textures: ReadonlySet<PooledTexture>;
}

const DEFAULT_MAX_POOLED_BYTES = 256 * 1024 * 1024; // 256 MB
const DEFAULT_MAX_ENTRIES = 64;

export class TexturePool {
  private readonly gl: WebGL2RenderingContext;
  private readonly maxPooledBytes: number;
  private readonly maxEntries: number;
  private readonly freeTargets = new Map<string, PooledTarget[]>();
  private readonly freeTextures = new Map<string, PooledTexture[]>();
  private readonly inUseTargets = new Set<PooledTarget>();
  private readonly inUseTextures = new Set<PooledTexture>();
  private seq = 0;
  private pooledBytes = 0;
  private pooledCount = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private disposed = false;

  constructor(gl: WebGL2RenderingContext, options: TexturePoolOptions = {}) {
    this.gl = gl;
    this.maxPooledBytes = Math.max(4 * 1024 * 1024, options.maxPooledBytes ?? DEFAULT_MAX_POOLED_BYTES);
    this.maxEntries = Math.max(4, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  }

  private bucketKey(width: number, height: number): string {
    return `${width}x${height}`;
  }

  private createConfiguredTexture(width: number, height: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL2 createTexture failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    return tex;
  }

  acquireTarget(width: number, height: number): PooledTarget {
    if (this.disposed) throw new Error('TexturePool already disposed');
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const key = this.bucketKey(w, h);
    const list = this.freeTargets.get(key);
    const reused = list?.pop();
    if (reused) {
      this.hits += 1;
      this.pooledBytes -= reused.bytes;
      this.pooledCount -= 1;
      reused.lastUsedSeq = ++this.seq;
      this.inUseTargets.add(reused);
      if (list && list.length === 0) this.freeTargets.delete(key);
      return reused;
    }

    this.misses += 1;
    const gl = this.gl;
    const tex = this.createConfiguredTexture(w, h);
    const fb = gl.createFramebuffer();
    if (!fb) {
      gl.deleteTexture(tex);
      throw new Error('WebGL2 createFramebuffer failed');
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);

    const target: PooledTarget = {
      width: w,
      height: h,
      fb,
      tex,
      bytes: w * h * 4,
      lastUsedSeq: ++this.seq,
    };
    this.inUseTargets.add(target);
    return target;
  }

  releaseTarget(target: PooledTarget): void {
    if (!this.inUseTargets.delete(target)) return;
    if (this.disposed) {
      this.gl.deleteFramebuffer(target.fb);
      this.gl.deleteTexture(target.tex);
      return;
    }
    target.lastUsedSeq = ++this.seq;
    const key = this.bucketKey(target.width, target.height);
    let list = this.freeTargets.get(key);
    if (!list) {
      list = [];
      this.freeTargets.set(key, list);
    }
    list.push(target);
    this.pooledBytes += target.bytes;
    this.pooledCount += 1;
    this.evictIfNeeded();
  }

  acquireTexture(width: number, height: number): PooledTexture {
    if (this.disposed) throw new Error('TexturePool already disposed');
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const key = this.bucketKey(w, h);
    const list = this.freeTextures.get(key);
    const reused = list?.pop();
    if (reused) {
      this.hits += 1;
      this.pooledBytes -= reused.bytes;
      this.pooledCount -= 1;
      reused.lastUsedSeq = ++this.seq;
      this.inUseTextures.add(reused);
      if (list && list.length === 0) this.freeTextures.delete(key);
      return reused;
    }

    this.misses += 1;
    const tex = this.createConfiguredTexture(w, h);
    const entry: PooledTexture = {
      width: w,
      height: h,
      tex,
      bytes: w * h * 4,
      lastUsedSeq: ++this.seq,
    };
    this.inUseTextures.add(entry);
    return entry;
  }

  releaseTexture(entry: PooledTexture): void {
    if (!this.inUseTextures.delete(entry)) return;
    if (this.disposed) {
      this.gl.deleteTexture(entry.tex);
      return;
    }
    entry.lastUsedSeq = ++this.seq;
    const key = this.bucketKey(entry.width, entry.height);
    let list = this.freeTextures.get(key);
    if (!list) {
      list = [];
      this.freeTextures.set(key, list);
    }
    list.push(entry);
    this.pooledBytes += entry.bytes;
    this.pooledCount += 1;
    this.evictIfNeeded();
  }

  captureInUse(): TexturePoolInUseSnapshot {
    return {
      targets: new Set(this.inUseTargets),
      textures: new Set(this.inUseTextures),
    };
  }

  releaseAcquiredSince(snapshot: TexturePoolInUseSnapshot): void {
    const leakedTargets = [...this.inUseTargets].filter((t) => !snapshot.targets.has(t));
    for (const t of leakedTargets) {
      this.releaseTarget(t);
    }
    const leakedTextures = [...this.inUseTextures].filter((t) => !snapshot.textures.has(t));
    for (const tx of leakedTextures) {
      this.releaseTexture(tx);
    }
  }

  private evictIfNeeded(): void {
    while (this.pooledBytes > this.maxPooledBytes || this.pooledCount > this.maxEntries) {
      let oldestKind: 'target' | 'texture' | null = null;
      let oldestKey = '';
      let oldestIndex = -1;
      let oldestSeq = Infinity;

      for (const [key, list] of this.freeTargets) {
        for (let i = 0; i < list.length; i += 1) {
          if (list[i]!.lastUsedSeq < oldestSeq) {
            oldestSeq = list[i]!.lastUsedSeq;
            oldestKind = 'target';
            oldestKey = key;
            oldestIndex = i;
          }
        }
      }
      for (const [key, list] of this.freeTextures) {
        for (let i = 0; i < list.length; i += 1) {
          if (list[i]!.lastUsedSeq < oldestSeq) {
            oldestSeq = list[i]!.lastUsedSeq;
            oldestKind = 'texture';
            oldestKey = key;
            oldestIndex = i;
          }
        }
      }

      if (!oldestKind || oldestIndex < 0) break;

      if (oldestKind === 'target') {
        const list = this.freeTargets.get(oldestKey)!;
        const [victim] = list.splice(oldestIndex, 1);
        if (list.length === 0) this.freeTargets.delete(oldestKey);
        if (victim) {
          this.gl.deleteFramebuffer(victim.fb);
          this.gl.deleteTexture(victim.tex);
          this.pooledBytes -= victim.bytes;
          this.pooledCount -= 1;
          this.evictions += 1;
        }
      } else {
        const list = this.freeTextures.get(oldestKey)!;
        const [victim] = list.splice(oldestIndex, 1);
        if (list.length === 0) this.freeTextures.delete(oldestKey);
        if (victim) {
          this.gl.deleteTexture(victim.tex);
          this.pooledBytes -= victim.bytes;
          this.pooledCount -= 1;
          this.evictions += 1;
        }
      }
    }
  }

  stats(): TexturePoolStats {
    let pooledTargets = 0;
    for (const list of this.freeTargets.values()) pooledTargets += list.length;
    let pooledTextures = 0;
    for (const list of this.freeTextures.values()) pooledTextures += list.length;
    return {
      pooledTargets,
      pooledTextures,
      activeTargets: this.inUseTargets.size,
      activeTextures: this.inUseTextures.size,
      pooledBytes: this.pooledBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const list of this.freeTargets.values()) {
      for (const t of list) {
        gl.deleteFramebuffer(t.fb);
        gl.deleteTexture(t.tex);
      }
    }
    this.freeTargets.clear();
    for (const list of this.freeTextures.values()) {
      for (const t of list) {
        gl.deleteTexture(t.tex);
      }
    }
    this.freeTextures.clear();
    for (const t of this.inUseTargets) {
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.tex);
    }
    this.inUseTargets.clear();
    for (const t of this.inUseTextures) {
      gl.deleteTexture(t.tex);
    }
    this.inUseTextures.clear();
    this.pooledBytes = 0;
    this.pooledCount = 0;
  }
}
