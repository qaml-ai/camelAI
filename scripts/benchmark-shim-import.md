# Shim import benchmark

Run `bun scripts/benchmark-shim-import.ts` from the repository root. The default is
one baseline import from `dfb6c4c56`, then one working-tree import, each containing
500,000 generated rows. `--rows`, `--baseline`, and `--latency-ms` are optional.
Use `--variant after` for a new working-tree measurement against an already
recorded baseline, and `--output /tmp/shim-benchmark.jsonl` to save exact results.

The harness runs the actual generated export shim, supervisor migration loop,
and generated importer in local workerd, using separate source, target, and
supervisor Worker isolates with real Durable Object SQLite storage. Its one
structural adapter mounts the importer through a target DO binding instead of a
native facet. It requires no account credentials, makes no production calls,
and rejects all outbound requests from the fixture Workers. Miniflare requires
permission to bind local loopback sockets.

Seeding, compilation, and independent verification are outside the timed import.
Each revision starts with the same generated five-column, 500,000-row table
(108.8 MiB SQLite database, including 184 bytes of text payload per row). A
deleted high ID makes the AUTOINCREMENT sequence larger than the largest live
ID. The timed path checks every page SHA-256 and the final migration receipt;
the harness then independently hashes every row in fixed 5,000-row chunks and
compares the source and target sequence. It also checks the completed receipt
and removal of the checkpoint.

## Local result, 2026-11-29

One run per revision, no synthetic delay:

| Revision | Import time | Rows/s | Export pages | Import requests |
| --- | ---: | ---: | ---: | ---: |
| Baseline `dfb6c4c56` | 14.800 s | 33,783 | 500 | 500 |
| Final working tree | 8.575 s | 58,306 | 50 | 50 |

Both imports completed in one budgeted call and produced equal sequences and
the same independent full-row digest:
`7aa47ebed6e0fd7b0f9d622cda6d8122c39551e769342e8d27774ad306e76300`.

The baseline was run once. The first working-tree measurement was 9.264 s
(53,975 rows/s, 1.60×); after reusing the serialized export rows for byte counting,
digest, and response, a final after-only run produced the value above.

This is **1.73× local throughput** and **10× fewer export/import requests**.
It does not establish a 5× production speedup: local workerd has no WAN delay,
and the baseline is already much faster than the reported production 1,500
rows/s. The remaining local time includes SQLite writes, JSON serialization,
and digest verification. Native facets, cross-colo latency, and production load
are not reproduced.

`--latency-ms N` adds a clearly synthetic delay before each shim and importer
request, including setup and finalization requests. Use it only to evaluate
round-trip sensitivity; it is not a production measurement.

## Round-trip sensitivity, 2026-11-29

One additional 500,000-row run per revision, with an artificial **300 ms before
each source and importer request**:

| Revision | Import time | Rows/s | Export pages | Import requests | Budgeted calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline `dfb6c4c56` | 317.044 s | 1,577 | 500 | 500 | 16 |
| Final working tree | 26.179 s | 19,099 | 51 | 50 | 2 |

This is **12.11× throughput in the synthetic latency scenario**. All page
digests, final receipts, independent full-row digests, and exact sequence checks passed. The
extra export request in the working tree is a speculative next page discarded
at a budget boundary, then fetched again from the durable checkpoint.

The added latency was chosen to produce a baseline near the reported production
1,500 rows/s. It is a controlled model of round-trip sensitivity, not a measured
production RTT or a demonstrated production speedup. No production calls were
made. Old installed shims still cap pages at their legacy limits; uploading the
new shim is necessary for the larger export pages measured here.

## Validation

The requested regression files passed individually: 63 dispatcher migration
tests, 22 Dynamic Workers runtime tests, 44 migration CLI tests, and 6 focused
export pagination tests (135 total). Targeted oxlint also passed.

The standalone dispatcher typecheck reports 88 existing diagnostics (103 output
lines). After normalizing the absolute checkout path, its output is identical to
the `dfb6c4c56` baseline; this change adds no dispatcher typecheck diagnostics.
