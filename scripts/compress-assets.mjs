#!/usr/bin/env node
/**
 * Compresses GLB models into `.glb.gz` payloads that the frontend inflates at
 * load time (see `src/lib/compressedGltf.ts`).
 *
 * Usage:
 *   node scripts/compress-assets.mjs            # write .glb.gz, keep originals
 *   node scripts/compress-assets.mjs --replace  # write .glb.gz, delete .glb
 *
 * Re-run after adding a new `public/models/*.glb` asset.
 */
import { gzip, gunzipSync } from "node:zlib";
import { promisify } from "node:util";
import { readdir, readFile, writeFile, unlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const gzipAsync = promisify(gzip);
const root = fileURLToPath(new URL("..", import.meta.url));
const modelsDir = join(root, "public", "models");
const replace = process.argv.includes("--replace");

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const entries = await readdir(modelsDir);
const models = entries.filter((name) => name.endsWith(".glb"));

if (models.length === 0) {
  console.log("No source .glb files found in public/models. Nothing to do.");
  console.log("Only .glb.gz payloads are present; the frontend loads those directly.");
  process.exit(0);
}

let originalTotal = 0;
let compressedTotal = 0;

for (const name of models) {
  const sourcePath = join(modelsDir, name);
  const targetPath = `${sourcePath}.gz`;
  const raw = await readFile(sourcePath);
  const compressed = await gzipAsync(raw, { level: 9 });

  if (!gunzipSync(compressed).equals(raw)) {
    throw new Error(`Round-trip verification failed for ${name}.`);
  }

  await writeFile(targetPath, compressed);
  originalTotal += raw.byteLength;
  compressedTotal += compressed.byteLength;

  const ratio = (100 - (compressed.byteLength / raw.byteLength) * 100).toFixed(1);
  console.log(
    `${name}: ${formatMb(raw.byteLength)} -> ${formatMb(compressed.byteLength)} (-${ratio}%)`,
  );

  if (replace) {
    await unlink(sourcePath);
  }
}

const saved = 100 - (compressedTotal / originalTotal) * 100;
console.log(
  `\nDone. ${formatMb(originalTotal)} -> ${formatMb(compressedTotal)} (-${saved.toFixed(1)}%).`,
);
if (!replace) {
  console.log("Originals kept. Pass --replace to delete the .glb sources.");
}
