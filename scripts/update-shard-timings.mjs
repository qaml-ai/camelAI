#!/usr/bin/env node
/**
 * Refresh config/vitest-shard-timings.json from a CI run's `shard-timings-*`
 * artifacts (written by TimingsReporter in vitest-shard-timings.ts).
 *
 *   node scripts/update-shard-timings.mjs <run-id>        # downloads via `gh run download`
 *   node scripts/update-shard-timings.mjs --dir <folder>  # already-downloaded artifacts
 *
 * Every shard of a run covers a disjoint set of files, so the merge is a plain
 * union; entries for test files that no longer exist are dropped.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = path.join(repoRoot, 'config/vitest-shard-timings.json');

const args = process.argv.slice(2);
let dir;
if (args[0] === '--dir' && args[1]) {
  dir = path.resolve(args[1]);
} else if (args[0] && /^\d+$/.test(args[0])) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-timings-'));
  execFileSync('gh', ['run', 'download', args[0], '--pattern', 'shard-timings-*', '--dir', dir], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
} else {
  console.error('usage: node scripts/update-shard-timings.mjs <run-id> | --dir <folder>');
  process.exit(2);
}

function* jsonFiles(folder) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) yield* jsonFiles(full);
    else if (entry.name.endsWith('.json')) yield full;
  }
}

const merged = {};
let sources = 0;
for (const file of jsonFiles(dir)) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  sources += 1;
  for (const [key, ms] of Object.entries(parsed)) {
    if (typeof ms !== 'number' || !(ms > 0)) continue;
    if (!fs.existsSync(path.join(repoRoot, key))) continue;
    merged[key] = Math.max(merged[key] ?? 0, Math.round(ms));
  }
}
if (sources === 0) {
  console.error(`No timing files found under ${dir}`);
  process.exit(1);
}

const sorted = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
fs.writeFileSync(outputPath, `${JSON.stringify(sorted, null, 2)}\n`);
const total = Object.values(sorted).reduce((sum, ms) => sum + ms, 0);
console.log(`Wrote ${Object.keys(sorted).length} file timings (${(total / 1000).toFixed(0)}s total) from ${sources} shard reports to ${path.relative(repoRoot, outputPath)}`);
