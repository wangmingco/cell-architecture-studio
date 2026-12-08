import { useSyncExternalStore } from "react";
import { GLTFLoader, type GLTF } from "three/examples/jsm/loaders/GLTFLoader.js";
import modelPartsJson from "../data/modelParts.json";

type ModelAssetPart = {
  file: string;
  bytes: number;
};

type ModelAssetEntry = {
  bytes: number;
  parts: ModelAssetPart[];
};

const modelParts = modelPartsJson as Record<string, ModelAssetEntry>;

type AssetProgress = {
  active: boolean;
  loaded: number;
  total: number;
};

type ProgressEntry = {
  loaded: number;
  total: number;
};

type GltfCacheEntry =
  | { status: "pending"; promise: Promise<GLTF> }
  | { status: "ready"; gltf: GLTF }
  | { status: "error"; error: unknown };

const progressEntries = new Map<string, ProgressEntry>();
const progressListeners = new Set<() => void>();
const gltfCache = new Map<string, GltfCacheEntry>();

let progressSnapshot: AssetProgress = { active: false, loaded: 0, total: 0 };

function publishProgress() {
  let loaded = 0;
  let total = 0;
  for (const entry of progressEntries.values()) {
    loaded += entry.loaded;
    total += entry.total;
  }
  progressSnapshot = { active: progressEntries.size > 0, loaded, total };
  progressListeners.forEach((listener) => listener());
}

function startProgress(url: string) {
  progressEntries.set(url, { loaded: 0, total: 0 });
  publishProgress();
}

function updateProgress(url: string, loaded: number, total: number) {
  progressEntries.set(url, { loaded, total });
  publishProgress();
}

function endProgress(url: string) {
  progressEntries.delete(url);
  publishProgress();
}

export function subscribeAssetProgress(listener: () => void): () => void {
  progressListeners.add(listener);
  return () => {
    progressListeners.delete(listener);
  };
}

export function getAssetProgress(): AssetProgress {
  return progressSnapshot;
}

export function useAssetProgress(): AssetProgress {
  return useSyncExternalStore(subscribeAssetProgress, getAssetProgress, getAssetProgress);
}

function isGzip(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 2) {
    return false;
  }
  const header = new Uint8Array(buffer, 0, 2);
  return header[0] === 0x1f && header[1] === 0x8b;
}

async function gunzip(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error(
      "This browser cannot decompress gzip assets. Please use a modern browser.",
    );
  }
  const stream = new Blob([buffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

function assetFileName(url: string): string {
  const slash = url.lastIndexOf("/");
  return slash >= 0 ? url.slice(slash + 1) : url;
}

function assetDirectory(url: string): string {
  const slash = url.lastIndexOf("/");
  return slash >= 0 ? url.slice(0, slash + 1) : "";
}

function mergeChunks(chunks: Uint8Array[], byteLength: number): ArrayBuffer {
  const merged = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged.buffer as ArrayBuffer;
}

async function fetchSingleAsset(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to load ${url} (${response.status})`);
  }

  const declaredTotal = Number(response.headers.get("content-length") ?? "0");
  const total = Number.isFinite(declaredTotal) ? declaredTotal : 0;
  if (!response.body || total <= 0) {
    const buffer = await response.arrayBuffer();
    onProgress?.(buffer.byteLength, buffer.byteLength);
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  onProgress?.(0, total);

  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      onProgress?.(received, total);
    }
  }

  return mergeChunks(chunks, received);
}

async function fetchAssetParts(
  url: string,
  entry: ModelAssetEntry,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const directory = assetDirectory(url);
  const output = new Uint8Array(entry.bytes);
  let offset = 0;
  onProgress?.(0, entry.bytes);

  for (const part of entry.parts) {
    const partUrl = directory + part.file;
    const response = await fetch(partUrl);
    if (!response.ok) {
      throw new Error(`Failed to load ${partUrl} (${response.status})`);
    }

    const partStart = offset;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          continue;
        }
        if (offset + value.byteLength > entry.bytes) {
          throw new Error(`Unexpected extra bytes in ${partUrl}`);
        }
        output.set(value, offset);
        offset += value.byteLength;
        onProgress?.(offset, entry.bytes);
      }
    } else {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (offset + bytes.byteLength > entry.bytes) {
        throw new Error(`Unexpected extra bytes in ${partUrl}`);
      }
      output.set(bytes, offset);
      offset += bytes.byteLength;
      onProgress?.(offset, entry.bytes);
    }

    if (offset - partStart !== part.bytes) {
      throw new Error(
        `Model chunk ${part.file} is ${offset - partStart} bytes, expected ${part.bytes}.`,
      );
    }
  }

  if (offset !== entry.bytes) {
    throw new Error(`Model asset ${url} is incomplete.`);
  }

  return output.buffer as ArrayBuffer;
}

/**
 * Downloads an asset (joining Cloudflare-safe chunks when necessary) and
 * transparently inflates it when the payload is gzip.
 *
 * This handles both cases on purpose: most static hosts serve `.glb.gz` as raw
 * bytes (so we inflate manually), but a host that sets `Content-Encoding: gzip`
 * will let the browser inflate it first. Checking the gzip magic bytes keeps
 * both paths working.
 */
export async function fetchAssetBuffer(
  url: string,
  onProgress?: (loaded: number, total: number) => void,
): Promise<ArrayBuffer> {
  const entry = modelParts[assetFileName(url)];
  let buffer: ArrayBuffer;

  if (!entry || entry.parts.length === 1) {
    // A single `.glb.gz` file may be served with `Content-Encoding: gzip`, in
    // which case the browser has already inflated it. Read it dynamically and
    // let the gzip magic check decide whether another inflate is needed.
    const file = entry ? assetDirectory(url) + entry.parts[0].file : url;
    buffer = await fetchSingleAsset(file, onProgress);
  } else {
    buffer = await fetchAssetParts(url, entry, onProgress);
  }

  return isGzip(buffer) ? gunzip(buffer) : buffer;
}

/**
 * Suspense-aware GLB loader for gzip-compressed models.
 *
 * Calling this during render either returns a parsed GLTF, throws a promise
 * that Suspense can await, or rethrows a cached error. Parsed models are cached
 * per URL so switching specimens does not re-download or re-parse.
 */
export function useGltfAsset(url: string): GLTF {
  const cached = gltfCache.get(url);
  if (cached) {
    if (cached.status === "ready") {
      return cached.gltf;
    }
    if (cached.status === "error") {
      throw cached.error;
    }
    throw cached.promise;
  }

  startProgress(url);

  const promise = (async () => {
    try {
      const buffer = await fetchAssetBuffer(url, (loaded, total) =>
        updateProgress(url, loaded, total),
      );
      const loader = new GLTFLoader();
      return await new Promise<GLTF>((resolve, reject) => {
        loader.parse(buffer, "", resolve, reject);
      });
    } catch (error) {
      gltfCache.set(url, { status: "error", error });
      throw error;
    } finally {
      endProgress(url);
    }
  })();

  gltfCache.set(url, { status: "pending", promise });

  promise.then(
    (gltf) => {
      gltfCache.set(url, { status: "ready", gltf });
    },
    () => {
      // Errors are already stored by the async loader above.
    },
  );

  throw promise;
}
