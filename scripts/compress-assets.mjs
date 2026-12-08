#!/usr/bin/env node
/**
 * Compresses GLB models into `.glb.gz` payloads and splits any file that is too
 * large for a single static asset host.
 *
 * Cloudflare Workers static assets (and Cloudflare Pages) reject files larger
 * than 25 MiB, so we target 20 MiB chunks. The frontend (src/lib/compressedGltf.ts)
 * reads `src/data/modelParts.json`, downloads every chunk in order, joins them,
 * and inflates the gzip payload in memory.
 *
 * Usage:
 *   node scripts/compress-assets.mjs            # write .glb.gz, keep .glb sources
 *   node scripts/compress-assets.mjs --replace  # write .glb.gz, delete .glb sources
 *
 * Re-run after adding a new `public/models/*.glb` asset. The script is
 * idempotent: it can rebuild the chunks from already-split parts.
 */
import { gzip, gunzipSync } from "node:zlib";
import { promisify } from "node:util";
import { readdir, readFile, writeFile, unlink, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const gzipAsync = promisify(gzip);
const root = fileURLToPath(new URL("..", import.meta.url));
const modelsDir = join(root, "public", "models");
const manifestPath = join(root, "src", "data", "modelParts.json");
const replace = process.argv.includes("--replace");

const GZ_SUFFIX = ".glb.gz";
const PART_PATTERN = /^(.*\.glb\.gz)\.part(\d+)$/;
const CLOUDFLARE_MAX_BYTES = 25 * 1024 * 1024;
// Keep a safety margin below the Cloudflare limit.
const CHUNK_BYTES = 20 * 1024 * 1024;

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function compressSources() {
  const names = await readdir(modelsDir);
  const sources = names.filter((name) => name.endsWith(".glb"));

  for (const name of sources) {
    const sourcePath = join(modelsDir, name);
    const targetPath = `${sourcePath}.gz`;
    const raw = await readFile(sourcePath);
    const compressed = await gzipAsync(raw, { level: 9 });

    if (!gunzipSync(compressed).equals(raw)) {
      throw new Error(`Round-trip verification failed for ${name}.`);
    }

    await writeFile(targetPath, compressed);
    console.log(`${name}: ${formatMb(raw.byteLength)} -> ${formatMb(compressed.byteLength)}`);

    if (replace) {
      await unlink(sourcePath);
    }
  }

  return sources.length;
}

async function collectModelGroups() {
  const names = await readdir(modelsDir);
  const bases = new Set();
  const partGroups = new Map();

  for (const name of names) {
    if (name.endsWith(GZ_SUFFIX)) {
      bases.add(name);
    }
    const match = name.match(PART_PATTERN);
    if (match) {
      const base = match[1];
      bases.add(base);
      if (!partGroups.has(base)) {
        partGroups.set(base, []);
      }
      partGroups.get(base).push({ index: Number(match[2]), name });
    }
  }

  return { names, bases, partGroups };
}

async function loadCompressedPayload(base, names, partGroups) {
  if (names.includes(base)) {
    return readFile(join(modelsDir, base));
  }

  const parts = (partGroups.get(base) ?? []).sort((a, b) => a.index - b.index);
  if (parts.length === 0) {
    return null;
  }

  const buffers = await Promise.all(parts.map((part) => readFile(join(modelsDir, part.name))));
  return Buffer.concat(buffers);
}

async function writeChunks(base, compressed) {
  const parts = [];

  if (compressed.byteLength <= CHUNK_BYTES) {
    await writeFile(join(modelsDir, base), compressed);
    parts.push({ file: base, bytes: compressed.byteLength });
    return parts;
  }

  const count = Math.ceil(compressed.byteLength / CHUNK_BYTES);
  for (let index = 0; index < count; index += 1) {
    const start = index * CHUNK_BYTES;
    const end = Math.min(compressed.byteLength, start + CHUNK_BYTES);
    const slice = compressed.subarray(start, end);
    const file = `${base}.part${String(index + 1).padStart(2, "0")}`;
    await writeFile(join(modelsDir, file), slice);
    parts.push({ file, bytes: slice.byteLength });
  }

  return parts;
}

const sourceCount = await compressSources();
const { names, bases, partGroups } = await collectModelGroups();

if (bases.size === 0) {
  console.log("No models found. Nothing to do.");
  process.exit(0);
}

const manifest = {};

for (const base of [...bases].sort()) {
  const compressed = await loadCompressedPayload(base, names, partGroups);
  if (!compressed) {
    continue;
  }

  const glb = gunzipSync(compressed);
  if (glb.subarray(0, 4).toString("ascii") !== "glTF") {
    throw new Error(`${base} does not contain a valid GLB payload.`);
  }

  // Remove the previous layout (single file and/or old chunks) before writing.
  for (const part of partGroups.get(base) ?? []) {
    await unlink(join(modelsDir, part.name));
  }
  if (names.includes(base)) {
    await unlink(join(modelsDir, base));
  }

  const parts = await writeChunks(base, compressed);
  const total = parts.reduce((sum, part) => sum + part.bytes, 0);
  if (total !== compressed.byteLength) {
    throw new Error(`Chunk size mismatch for ${base}.`);
  }

  manifest[base] = { bytes: compressed.byteLength, parts };

  const layout = parts.length === 1 ? "single file" : `${parts.length} chunks`;
  console.log(`${base}: ${formatMb(compressed.byteLength)} -> ${layout}`);
}

await mkdir(dirname(manifestPath), { recursive: true });
await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`\nWrote ${manifestPath}`);
console.log(
  `Chunk limit: ${formatMb(CHUNK_BYTES)} (Cloudflare rejects assets >= ${formatMb(CLOUDFLARE_MAX_BYTES)}).`,
);
if (sourceCount > 0 && !replace) {
  console.log("Original .glb sources kept. Pass --replace to delete them.");
}
