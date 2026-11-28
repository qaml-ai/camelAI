/**
 * Timing-aware `--shard` for CI.
 *
 * vitest's default sequencer splits test FILES across shards by path hash, so a
 * shard's wall time is luck: in the worker suite one file can cost 10x another
 * (each boots its own workerd and imports the whole worker), and the slowest
 * shard sets the job time. `TimingsSequencer` instead packs files greedily
 * (longest first, into the lightest shard) using the per-file wall times in
 * `config/vitest-shard-timings.json`, and runs the heaviest files first inside a
 * shard so `--maxWorkers` keeps busy to the end. Files missing from the file get
 * the median known time; with no timings at all it falls back to the default.
 *
 * `TimingsReporter` writes the per-file wall time of a run (environment +
 * prepare + collect/import + setup + tests) to `$VITEST_SHARD_TIMINGS_OUT` when
 * that variable is set. CI sets it per shard and uploads the files as the
 * `shard-timings-*` artifacts; refresh the committed file from a green run with
 * `node scripts/update-shard-timings.mjs <run-id>`. Timings only need to be
 * roughly right, so refresh when a shard drifts noticeably, not on every change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BaseSequencer, type TestModule, type TestSpecification } from 'vitest/node';

export const SHARD_TIMINGS_PATH = path.resolve(__dirname, 'config/vitest-shard-timings.json');

function toKey(root: string, moduleId: string): string {
  return path.relative(root, moduleId).split(path.sep).join('/');
}

function loadTimings(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(SHARD_TIMINGS_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(
        (entry): entry is [string, number] => typeof entry[1] === 'number' && entry[1] > 0,
      ),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

export function planShards(
  weights: Array<{ key: string; weight: number }>,
  count: number,
): Array<Array<{ key: string; weight: number }>> {
  const bins = Array.from({ length: count }, () => ({ total: 0, files: [] as Array<{ key: string; weight: number }> }));
  const ordered = [...weights].sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const file of ordered) {
    let target = bins[0];
    for (const bin of bins) {
      if (bin.total < target.total || (bin.total === target.total && bin.files.length < target.files.length)) target = bin;
    }
    target.total += file.weight;
    target.files.push(file);
  }
  return bins.map((bin) => bin.files);
}

export class TimingsSequencer extends BaseSequencer {
  private weigh(files: TestSpecification[]): Map<TestSpecification, number> | null {
    const timings = loadTimings();
    const root = this.ctx.config.root;
    const known = files.map((spec) => timings[toKey(root, spec.moduleId)]).filter((ms): ms is number => ms !== undefined);
    if (known.length === 0) return null;
    const fallback = median(known);
    return new Map(files.map((spec) => [spec, timings[toKey(root, spec.moduleId)] ?? fallback]));
  }

  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const weights = this.weigh(files);
    const shard = this.ctx.config.shard;
    if (!weights || !shard) return super.shard(files);
    const root = this.ctx.config.root;
    const byKey = new Map(files.map((spec) => [toKey(root, spec.moduleId), spec]));
    const plan = planShards(
      files.map((spec) => ({ key: toKey(root, spec.moduleId), weight: weights.get(spec) ?? 0 })),
      shard.count,
    );
    return plan[shard.index - 1].map(({ key }) => byKey.get(key)!);
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const weights = this.weigh(files);
    if (!weights) return super.sort(files);
    const root = this.ctx.config.root;
    return [...files].sort((a, b) => {
      const diff = (weights.get(b) ?? 0) - (weights.get(a) ?? 0);
      if (diff !== 0) return diff;
      const keyA = toKey(root, a.moduleId);
      const keyB = toKey(root, b.moduleId);
      return keyA < keyB ? -1 : keyA > keyB ? 1 : 0;
    });
  }
}

export class TimingsReporter {
  private root = process.cwd();

  onInit(ctx: { config: { root: string } }): void {
    this.root = ctx.config.root;
  }

  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    const out = process.env.VITEST_SHARD_TIMINGS_OUT;
    if (!out) return;
    const timings: Record<string, number> = {};
    for (const module of testModules) {
      const d = module.diagnostic();
      const ms = d.environmentSetupDuration + d.prepareDuration + d.collectDuration + d.setupDuration + d.duration;
      timings[toKey(this.root, module.moduleId)] = Math.round(ms);
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(timings, null, 2)}\n`);
  }
}
