// Meridian Quality Momentum — sandbox entrypoint (predicted-stocks-week-01).
//
// The make.fun grader runs this file offline (Node 22, no secrets, no
// network). Its single job is to place the bind receipt, PREDICTED.json,
// into the output directory byte-for-byte, twice in a row, identically.
//
// The live equities bot lives in node/bot.mjs and runs on the entrant's
// own machine against api.predicted.gg; nothing here trades.
//
// Directory handling is deliberately minimal: the grader owns /output
// (a mounted directory belonging to another user), so this program must
// never create, remove, or chmod that directory itself — doing so fails
// with EPERM/EBUSY and exits non-zero. It only writes the one file
// inside it. Locally, MAKEFUN_BOT_DIR / MAKEFUN_OUTPUT_DIR can point at
// scratch folders for testing; the output folder must already exist.

import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const sourcePath: string = join(botDir, 'PREDICTED.json');
const targetPath: string = join(outputDir, 'PREDICTED.json');

function fail(stage: string, err: unknown): never {
  const detail: string = err instanceof Error ? err.message : String(err);
  console.error(`meridian-entrypoint: ${stage} failed (${detail})`);
  process.exit(1);
}

// Read the receipt as raw bytes so the copy is exact — no JSON
// re-serialisation that could reorder keys or change whitespace and
// break the byte-identical double-run check.
let receiptBytes: Buffer;
try {
  receiptBytes = readFileSync(sourcePath);
} catch (err) {
  fail(`reading ${sourcePath}`, err);
}

if (receiptBytes.length === 0) {
  console.error(`meridian-entrypoint: ${sourcePath} is empty`);
  process.exit(1);
}

// The scorer's bind_file gate caps PREDICTED.json at 16,384 bytes;
// refuse to publish an oversized file instead of failing silently
// downstream with a less obvious message.
if (receiptBytes.length > 16384) {
  console.error(
    `meridian-entrypoint: ${sourcePath} is ${receiptBytes.length} bytes, over the 16384-byte bind limit`,
  );
  process.exit(1);
}

// Sanity-check the shape before publishing: a malformed bind file is
// better caught here with a clear message than by the sealed scorer.
try {
  const parsed: unknown = JSON.parse(receiptBytes.toString('utf8'));
  const doc = parsed as { handle?: unknown; order?: unknown; receipt?: unknown };
  if (typeof doc.handle !== 'string' || doc.handle.length === 0) {
    throw new Error('missing string field "handle"');
  }
  if (doc.order === null || typeof doc.order !== 'object') {
    throw new Error('missing object field "order"');
  }
  if (doc.receipt === null || typeof doc.receipt !== 'object') {
    throw new Error('missing object field "receipt"');
  }
} catch (err) {
  fail('validating PREDICTED.json', err);
}

try {
  writeFileSync(targetPath, receiptBytes);
} catch (err) {
  fail(`writing ${targetPath}`, err);
}

// Make the produced file readable by whoever collects the output.
// This chmods only the file we just wrote, never the directory.
try {
  chmodSync(targetPath, 0o644);
} catch {
  // A read-only permission tweak must not fail an otherwise good copy.
}

console.log(`meridian-entrypoint: copied ${receiptBytes.length} bytes to ${targetPath}`);
