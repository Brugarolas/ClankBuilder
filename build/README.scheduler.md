# Clank Builder — global action DAG and scheduler

Copy the files in this archive over the existing Clank Builder directory, preserving the `src/` layout. Existing project definitions, including `tinypy.build.ts`, do not need to be replaced. `build-project.ts` is the original example project, not a TinyPy configuration.

## Architecture

- `src/graph/build-graph.ts`: action IR, input/output producer discovery, explicit dependency edges, duplicate-output/cycle validation, iterative topological traversal, bottom-up critical-path estimates.
- `src/scheduler/scheduler.ts`: global resource-aware ready queue, priority heaps grouped by resource requirements, weighted CPU reservations, per-pool limits, memory admission, failure draining, and scheduler metrics.
- `src/scheduler/resources.ts`: portable host memory sampling, Linux MemAvailable, runtime-provided process/container memory information where available, and optional load feedback.
- `src/scheduler/jobserver.ts`: GNU make FIFO token support on POSIX and conservative single-slot fallback for other advertised jobserver protocols.
- `main-builder.ts`: integrates the scheduler with compilation, assembly, archives, links, preparation tasks, both PGO build phases, cache persistence and the existing compilation database.

An archive depends on its own objects, not on completion of unrelated archives. Executable/shared-library links depend on their required transitive build artifacts. Independent compilation actions may run simultaneously across targets. Known file dependencies are inferred from declared inputs and outputs, and previously discovered compiler dependency files.

Preparation tasks use a separate DAG before source discovery, since arbitrary existing callbacks can create new files or directories for `sourceTree()`. The preparation pool defaults to one. Independent callbacks can be run concurrently with `--task-jobs`; declare all inputs, outputs and dependencies before enabling it. A task cannot consume a target built during the same invocation in this version. PGO training/merging and cross-platform matrices remain outer orchestration steps; the compiler scheduler runs within each build phase.

## Usage

From the TinyPy root, using the existing project file:

```sh
bun run build/tinypy.build.ts --release --compiler mingw --jit on --allocator mimalloc --jobs 8 --verbose
bun run build/tinypy.build.ts --release --compiler mingw --jit on --allocator mimalloc --jobs 8 --pgo auto --lto full --verbose
```

Optional limits:

| Option | Meaning | Default |
| --- | --- | --- |
| `--jobs N` | Global CPU reservation slots | Existing default, at most 16 |
| `--compile-jobs N` | Concurrent compile/assemble actions | Global job count |
| `--archive-jobs N` | Concurrent archive actions | min(2, jobs) |
| `--link-jobs N` | Concurrent link actions | 1 |
| `--task-jobs N` | Concurrent preparation actions | 1 |
| `--memory-mib N` | Total estimated memory reservations | Detected total memory minus reserve |
| `--max-load N` | Optional POSIX one-minute system load threshold | Disabled |
| `--no-adaptive` | Disable live free-memory and load checks; keep configured reservations | Adaptive enabled |
| `--no-jobserver` | Disable parent GNU make jobserver integration | Enabled |

Project-level configuration:

```ts
const builder = new ProjectBuilder({
  jobs: 12,
  scheduler: {
    pools: { compile: 12, archive: 2, link: 1, task: 1 },
    memoryMiB: 8192,
    reserveMiB: 1024,
    adaptive: true,
    jobserver: true,
  },
});
```

Targets may override `compileMemoryMiB`, `linkMemoryMiB` and `linkCpuWeight`. Build tasks may set `memoryMiB` and `cpuWeight`. Default estimates: C 512 MiB, C++ 768 MiB, Zig 1024 MiB, assembly 64 MiB, archive 128 MiB, normal link 1024 MiB, LTO link 2048 MiB, task/PGO training/profile merge 512 MiB. LTO links reserve two CPU slots, other actions one, capped by the global job count. The default reserve is min(1024 MiB, 15% of detected memory).

On macOS, available memory includes free, inactive and purgeable pages, sampled
with `vm_stat` at most once per 250 ms. Using only `os.freemem()` can force a
build to run serially while reclaimable memory is available; older Bun versions
also report only free pages through `process.availableMemory()`. If `vm_stat`
is unavailable, Clank falls back to the runtime's available-memory counter or
`os.freemem()`. Linux continues to use `MemAvailable` and runtime/container
limits. The total configured budget and system reserve apply to every platform.

These are scheduling estimates, not measured per-process RSS or enforced memory/thread limits. If no action fits and nothing is running, one action runs alone with a warning instead of deadlocking. Compiler/linker internal threading is not controlled by the scheduler. Live load checks are meaningful on POSIX, not Windows. FIFO jobserver tokens are returned on completion and ordinary failures; abrupt termination is not handled by a dedicated signal supervisor. Inherited anonymous pipe and Windows semaphore jobservers fall back to serial execution; they are not full protocol implementations.

Cache schema v3 includes persistent file hashes, directory listings and output
fingerprints, plus an optional `timings` object containing an exponential moving
average of successful actual action durations (70% previous, 30% new). Cache hits
do not replace measurements. Cache writes are grouped at preparation/final phase
boundaries, including after a normal action failure. An interruption marker
invalidates potentially inconsistent metadata and bypasses artifact restoration.
A process lock beside the output directory covers the complete build, PGO or
cross-target pipeline and `clean()`. A second writer is rejected; dead local lock
owners are recovered on the next invocation. The independent `.clank-cache/`
artifact store uses atomic entry/blob commits and survives `clean()`.

`BuildResult.scheduler` reports total completed actions, peak active actions, peak reserved CPU slots and peak reserved MiB (aggregated across stages for PGO and cross-target matrices). Active actions include cache checks; these figures are not measured system CPU usage or RSS. `--verbose` prints the peak report. Timings are local to the build configuration. Existing limitations in toolchain detection, profile formats, dependency scanning and system-library discovery remain.

## Tests

The tests use Node's built-in test runner, TypeScript stripping, and no package dependencies:

```sh
node --experimental-strip-types --test tests/*.test.ts
```

Run from the Clank Builder directory. Node 22.16 was used for verification. The compiler integration tests use installed native GCC or Clang (with llvm-profdata/LLD for Clang PGO+LTO); Linux is used for shared-library testing. FIFO testing needs `mkfifo`. Unsupported platform/toolchain cases skip where specified. Tested: global overlap, file dependencies, critical path, memory/pools, failure draining, FIFO tokens, large DAG, diamond archive linking, generated code, cache reuse and recovery, target selection, dry run, shared library/PIC, and automatic PGO+LTO. TinyPy's build script was type-checked, but the complete TinyPy source tree and Windows/MinGW/Bun runtime were not available here.

## Clang PGO value profiling

Clang instrumentation now reserves an average of 256 static value-profile nodes
per site (`-mllvm -vp-counters-per-site=256`), instead of relying on LLVM's small
default. The option is injected into C/C++ compilation in `--pgo generate`
(including the instrumentation phase of `--pgo auto`), not into archive/link
commands, assembly, the final optimized compilation, or GCC/MinGW GCC.
Both Full LTO and ThinLTO were tested with Clang 17. Existing command fingerprints
invalidate instrumented objects when the reservation changes.

Override the average reservation using `pgoValueCountersPerSite: 64` in project
settings, a build override of the same name, or `--pgo-value-counters-per-site 64`.
The supported configuration range is 1–256 (default 256). This is an allocation
budget, not a change to LLVM's runtime per-site value limit. Do not separately
pass `-vp-counters-per-site` through C/C++ flags; LLVM rejects duplicate options.
Larger reservations increase the size of the instrumented binary and its memory
requirements, not the size of the final binary through this instrumentation.

Automatic PGO checks the actual runtime stderr after each successful training
invocation. If LLVM reports exhausted static counters, Clank stops before merging
that training run or starting the optimized build and suggests a larger budget.
Warnings remain visible. Manual training (`--pgo generate` followed by externally
run workloads and `--pgo use`) is outside this check. Existing merged profiles from
previous successful runs are not deleted by a failed new training run.

The regression fixture exercises 128 indirect-call sites with 24 targets each.
With Clang 17, the old one-counter reservation emits ten warnings and records
1,152 site/target pairs; a reservation of 32 records all 3,072 without warnings.
The tests verify that incomplete automatic profiles are rejected, flag changes
invalidate the cached object, the final optimized build omits the reservation
flag, and all values are present in the merged profile. Linux was used for these
regression tests; TinyPy and Windows/MinGW remain to be tested on their real host.
