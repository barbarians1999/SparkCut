// Self-contained WSOLA (Waveform Similarity Overlap-Add) kernel executed in a reusable
// inline Blob Web Worker during browser/Electron playback so 2x/4x/8x pitch-preserving
// audio stretching never blocks the main UI/render thread.
// Falls back seamlessly to synchronous execution in Node/tests or if Worker creation fails.

function createWsolaKernel(): (
  inputPcm: Float32Array,
  sampleRate: number,
  speed: number,
  channels: number,
) => Float32Array {
  const hannCache = new Map<number, Float32Array>();
  const getHann = (winSize: number): Float32Array => {
    let cached = hannCache.get(winSize);
    if (!cached) {
      cached = new Float32Array(winSize);
      for (let i = 0; i < winSize; i += 1) {
        cached[i] = 0.5 * (1 - Math.cos((2 * Math.PI * (i + 0.5)) / winSize));
      }
      if (hannCache.size >= 16) hannCache.clear();
      hannCache.set(winSize, cached);
    }
    return cached;
  };

  return (inputPcm, sampleRate, speed, channels = 1) => {
    const ch = Math.max(1, Math.floor(channels));
    const totalFrames = Math.floor(inputPcm.length / ch);
    if (totalFrames <= 0 || !Number.isFinite(speed) || speed === 0) {
      return new Float32Array(0);
    }
    const absSpeed = Math.abs(speed);
    const reverse = speed < 0;

    let src: Float32Array;
    if (reverse) {
      src = new Float32Array(totalFrames * ch);
      for (let f = 0; f < totalFrames; f += 1) {
        const srcIdx = (totalFrames - 1 - f) * ch;
        const dstIdx = f * ch;
        for (let c = 0; c < ch; c += 1) {
          src[dstIdx + c] = inputPcm[srcIdx + c]!;
        }
      }
    } else {
      src = inputPcm;
    }

    if (Math.abs(absSpeed - 1) < 1e-4) {
      return reverse ? src : src.slice(0, totalFrames * ch);
    }

    const outFrames = Math.max(1, Math.round(totalFrames / absSpeed));
    const sr = Math.max(8000, sampleRate);
    let winSize = Math.round((0.04 * sr) / 2) * 2;
    winSize = Math.min(
      winSize,
      Math.floor(totalFrames / 2) * 2,
      Math.max(32, Math.floor(outFrames / 2) * 2),
    );

    if (winSize < 16 || totalFrames < 32 || outFrames < 16) {
      const out = new Float32Array(outFrames * ch);
      for (let f = 0; f < outFrames; f += 1) {
        const s = Math.min(totalFrames - 1, Math.floor(f * absSpeed));
        for (let c = 0; c < ch; c += 1) {
          out[f * ch + c] = src[s * ch + c]!;
        }
      }
      return out;
    }

    const hs = winSize >> 1;
    const ha = hs * absSpeed;
    const tolerance = Math.min(hs, Math.max(16, Math.round(0.015 * sr)));
    const hann = getHann(winSize);
    const out = new Float32Array(outFrames * ch);
    const winSum = new Float32Array(outFrames);

    let mono: Float32Array;
    if (ch === 1) {
      mono = src;
    } else if (ch === 2) {
      mono = new Float32Array(totalFrames);
      for (let f = 0; f < totalFrames; f += 1) {
        const base = f << 1;
        mono[f] = (src[base]! + src[base + 1]!) * 0.5;
      }
    } else {
      mono = new Float32Array(totalFrames);
      const invCh = 1 / ch;
      for (let f = 0; f < totalFrames; f += 1) {
        let s = 0;
        const base = f * ch;
        for (let c = 0; c < ch; c += 1) s += src[base + c]!;
        mono[f] = s * invCh;
      }
    }

    const overlapAdd = (srcStart: number, dstStart: number) => {
      const count = Math.min(winSize, totalFrames - srcStart, outFrames - dstStart);
      if (count <= 0) return;
      if (ch === 2) {
        for (let i = 0; i < count; i += 1) {
          const w = hann[i]!;
          winSum[dstStart + i] = winSum[dstStart + i]! + w;
          const sBase = (srcStart + i) << 1;
          const dBase = (dstStart + i) << 1;
          out[dBase] = out[dBase]! + src[sBase]! * w;
          out[dBase + 1] = out[dBase + 1]! + src[sBase + 1]! * w;
        }
        return;
      }
      if (ch === 1) {
        for (let i = 0; i < count; i += 1) {
          const w = hann[i]!;
          winSum[dstStart + i] = winSum[dstStart + i]! + w;
          out[dstStart + i] = out[dstStart + i]! + src[srcStart + i]! * w;
        }
        return;
      }
      for (let i = 0; i < count; i += 1) {
        const w = hann[i]!;
        winSum[dstStart + i] = winSum[dstStart + i]! + w;
        const sBase = (srcStart + i) * ch;
        const dBase = (dstStart + i) * ch;
        for (let c = 0; c < ch; c += 1) {
          out[dBase + c] = out[dBase + c]! + src[sBase + c]! * w;
        }
      }
    };

    let prevSrcPos = 0;
    overlapAdd(0, 0);

    let m = 1;
    for (let outPos = hs; outPos < outFrames; outPos += hs, m += 1) {
      const naturalPos = Math.min(Math.max(0, totalFrames - winSize), prevSrcPos + hs);
      const nominalTarget = Math.min(Math.max(0, totalFrames - winSize), Math.round(m * ha));
      const searchLo = Math.max(0, nominalTarget - tolerance);
      const searchHi = Math.min(totalFrames - winSize, nominalTarget + tolerance);

      let bestPos = nominalTarget;
      let bestScore = -Infinity;
      const cmpLen = Math.min(hs, totalFrames - naturalPos, totalFrames - searchHi);

      if (cmpLen >= 16 && searchHi > searchLo) {
        const coarseStep = sr >= 24_000 && cmpLen >= 256 ? 8 : sr >= 24_000 ? 4 : 2;
        let refEnergy = 0;
        for (let i = 0; i < cmpLen; i += coarseStep) {
          const r = mono[naturalPos + i]!;
          refEnergy += r * r;
        }
        if (refEnergy > 1e-10) {
          let coarseBest = nominalTarget;
          for (let pos = searchLo; pos <= searchHi; pos += coarseStep) {
            let dot = 0;
            let candEnergy = 0;
            for (let i = 0; i < cmpLen; i += coarseStep) {
              const r = mono[naturalPos + i]!;
              const s = mono[pos + i]!;
              dot += r * s;
              candEnergy += s * s;
            }
            const score =
              candEnergy > 1e-10
                ? dot >= 0
                  ? (dot * dot) / candEnergy
                  : -((dot * dot) / candEnergy)
                : -1e30;
            if (score > bestScore) {
              bestScore = score;
              coarseBest = pos;
            }
          }
          let medBest = coarseBest;
          if (coarseStep > 2) {
            bestScore = -Infinity;
            const medLo = Math.max(searchLo, coarseBest - coarseStep);
            const medHi = Math.min(searchHi, coarseBest + coarseStep);
            const medInnerStep = cmpLen >= 256 ? 4 : 2;
            for (let pos = medLo; pos <= medHi; pos += 2) {
              let dot = 0;
              let candEnergy = 0;
              for (let i = 0; i < cmpLen; i += medInnerStep) {
                const r = mono[naturalPos + i]!;
                const s = mono[pos + i]!;
                dot += r * s;
                candEnergy += s * s;
              }
              const score =
                candEnergy > 1e-10
                  ? dot >= 0
                    ? (dot * dot) / candEnergy
                    : -((dot * dot) / candEnergy)
                  : -1e30;
              if (score > bestScore) {
                bestScore = score;
                medBest = pos;
              }
            }
          }
          bestPos = medBest;
          bestScore = -Infinity;
          const fineRadius = coarseStep > 2 ? 2 : coarseStep;
          const fineLo = Math.max(searchLo, medBest - fineRadius);
          const fineHi = Math.min(searchHi, medBest + fineRadius);
          const fineInnerStep = cmpLen >= 256 ? 2 : 1;
          for (let pos = fineLo; pos <= fineHi; pos += 1) {
            let dot = 0;
            let candEnergy = 0;
            for (let i = 0; i < cmpLen; i += fineInnerStep) {
              const r = mono[naturalPos + i]!;
              const s = mono[pos + i]!;
              dot += r * s;
              candEnergy += s * s;
            }
            const score =
              candEnergy > 1e-10
                ? dot >= 0
                  ? (dot * dot) / candEnergy
                  : -((dot * dot) / candEnergy)
                : -1e30;
            if (score > bestScore) {
              bestScore = score;
              bestPos = pos;
            }
          }
        }
      }

      overlapAdd(bestPos, outPos);
      prevSrcPos = bestPos;
    }

    for (let f = 0; f < outFrames; f += 1) {
      const ws = winSum[f]!;
      if (ws > 1e-12 && Math.abs(ws - 1) > 1e-5) {
        const inv = 1 / ws;
        const base = f * ch;
        for (let c = 0; c < ch; c += 1) {
          out[base + c] = out[base + c]! * inv;
        }
      }
    }
    return out;
  };
}

export const runWsolaSync = createWsolaKernel();

let sharedWorker: Worker | null = null;
let sharedWorkerUrl: string | null = null;
let workerDisabled = false;
let nextReqId = 1;
const pendingReqs = new Map<
  number,
  { resolve: (out: Float32Array) => void; reject: (err: unknown) => void }
>();

function ensureWorker(): Worker | null {
  if (workerDisabled) return null;
  if (sharedWorker) return sharedWorker;
  if (
    typeof Worker === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    workerDisabled = true;
    return null;
  }
  try {
    const src = `
const kernel = (${createWsolaKernel.toString()})();
self.onmessage = (ev) => {
  const { id, pcm, sampleRate, speed, channels } = ev.data;
  try {
    const out = kernel(pcm, sampleRate, speed, channels);
    self.postMessage({ id, out }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: err && err.message ? err.message : String(err) });
  }
};
`;
    const blob = new Blob([src], { type: 'text/javascript' });
    sharedWorkerUrl = URL.createObjectURL(blob);
    const w = new Worker(sharedWorkerUrl);
    w.onmessage = (ev: MessageEvent<{ id: number; out?: Float32Array; error?: string }>) => {
      const msg = ev.data;
      const entry = pendingReqs.get(msg.id);
      if (!entry) return;
      pendingReqs.delete(msg.id);
      if (msg.error !== undefined || !msg.out) {
        entry.reject(new Error(msg.error ?? 'wsola worker failed'));
      } else {
        entry.resolve(msg.out);
      }
    };
    w.onerror = () => {
      workerDisabled = true;
      for (const entry of pendingReqs.values()) {
        entry.reject(new Error('wsola worker error'));
      }
      pendingReqs.clear();
      terminateWsolaWorker();
    };
    sharedWorker = w;
    return w;
  } catch {
    workerDisabled = true;
    return null;
  }
}

export function terminateWsolaWorker(): void {
  if (sharedWorker) {
    try {
      sharedWorker.terminate();
    } catch {
      // ignore
    }
    sharedWorker = null;
  }
  if (sharedWorkerUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(sharedWorkerUrl);
    } catch {
      // ignore
    }
    sharedWorkerUrl = null;
  }
}

export async function renderWsolaOffMainThread(
  inputPcm: Float32Array,
  sampleRate: number,
  speed: number,
  channels = 1,
): Promise<Float32Array> {
  // Tiny inputs finish in <0.2ms synchronously — skip worker round-trip overhead.
  if (inputPcm.length < 16384 || Math.abs(Math.abs(speed) - 1) < 1e-4) {
    return runWsolaSync(inputPcm, sampleRate, speed, channels);
  }
  const w = ensureWorker();
  if (!w) {
    return runWsolaSync(inputPcm, sampleRate, speed, channels);
  }
  const id = nextReqId++;
  // Copy only the input view into a transferable buffer so callers retain their slice intact.
  const copy = new Float32Array(inputPcm.length);
  copy.set(inputPcm);
  try {
    return await new Promise<Float32Array>((resolve, reject) => {
      pendingReqs.set(id, { resolve, reject });
      w.postMessage({ id, pcm: copy, sampleRate, speed, channels }, [copy.buffer]);
    });
  } catch {
    return runWsolaSync(inputPcm, sampleRate, speed, channels);
  }
}
