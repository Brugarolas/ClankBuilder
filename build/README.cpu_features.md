# CPU capabilities

`cpuFeatures: true` is the project/build default. Disable injection with
`cpuFeatures: false`, `builder.setCPUFeatures(false)` or `--no-cpu-features`.
This also disables automatic compiler ISA flags.
The bootstrap project `cpu_features.build.ts` always disables it, including when
build overrides are provided. Its own C sources never depend on the detector.

Every macro is defined as 1 (true) or 0 (false). Use `#if CLANK_CPU_...`, since
`#ifdef` tests existence rather than the boolean value. The generated header is
force-included in all C/C++ translation units, with no includes needed in source
files. Assembly is excluded. Its content participates in incremental invalidation;
unchanged builds do not rewrite it or start compiler Workers. Explicit `defines`
can override individual features before the header is read.

## Build-script API

```ts
import getCpuFeatures, { hasCpuFeature, getHostCpuFeatures, getCrossCpuFeatures } from './cpu_arch.ts';
// These named functions are also exported by index.ts and clank-builder on NPM.
const features = await getCpuFeatures();
if (features.CLANK_CPU_ARM_NEON) { /* configure a native ARM implementation */ }
if (await hasCpuFeature('CLANK_CPU_X86_AVX2')) { /* configure an x86 implementation */ }
const host = await getHostCpuFeatures();
console.log(host.architecture, host.platform, host.source); // source: ffi or helper
console.log(host.features); // raw cpu_features names and booleans
const deployment = getCrossCpuFeatures('x64', { CLANK_CPU_X86_AVX2: false });
console.log(deployment.CLANK_CPU_X86_AVX2); // false, without loading the host detector
```

`getCpuFeatures()` and `getHostCpuFeatures()` describe the CPU/OS capabilities
of the process executing the script, including under emulation. Cross builds use
the deployment assumptions below, and `getCrossCpuFeatures()` queries those
assumptions without loading a native detector. Unsupported native hosts still
receive all-false macros; missing/invalid native assets on supported hosts are an
error. Cross profiles never affect native detection.

## Editable cross-compilation profiles

| Destination architecture | True by default | False by default |
| --- | --- | --- |
| x86_64 (`x64`) | AES, SSE, SSE2, SSE3, SSSE3, SSE4.1, SSE4.2, SSE4A, AVX, AVX2, BMI1, BMI2, FMA3 | VAES, every AVX512 subset, FMA4 and all other unspecified features |
| ARM64 (`arm64`) / ARM32 (`arm`) | AES, NEON/ASIMD | SVE, SVE2, SME, SME2, their subfeatures and all other unspecified features |
| Other architectures | None | All features |

These are deployment assumptions. They are used for every registered cross
triple, including one matching the host, and for foreign native-style toolchains.
The exported `DEFAULT_CROSS_CPU_FEATURES` lists the built-in assumptions.

```ts
import ProjectBuilder, { getCrossCpuFeatures, type CpuFeatureOverrides } from './index.ts';
const legacy: CpuFeatureOverrides = {
  CLANK_CPU_X86_AVX: false,
  CLANK_CPU_X86_AVX2: false,
  CLANK_CPU_X86_FMA3: false,
};
const build = new ProjectBuilder({ crossCpuFeatures: legacy });
build.addCrossTarget('x86_64-linux-musl', {
  crossCpuFeatures: { CLANK_CPU_X86_SSE42: false },
});
// Optional per-invocation overrides:
await build.build({ crossCpuFeatures: { CLANK_CPU_X86_AES: false } });
// Query exactly the same profile layers in the build script:
const profile = getCrossCpuFeatures('x64', legacy, { CLANK_CPU_X86_SSE42: false });
```

Layers are applied in this order: built-in defaults, project settings,
`build()` overrides, destination `addCrossTarget()` settings. Only specified
features change. Independent feature flags are not enabled/disabled implicitly;
for an older CPU without AVX, override AVX, AVX2 and FMA3 as shown above.

Canonical names and aliases are interchangeable in configuration: overriding
`SSE42` also changes `SSE4_2`, `BMI` changes `BMI1`, `NEON` changes `ASIMD`, and so
on. Contradictory aliases within one layer, unknown names and non-boolean values
are rejected. Overrides for another CPU family are ignored, so one project can
configure x86 and ARM together. CPU families outside x86 and ARM remain all false.

The generated header remains an incremental input. Changing a destination's
profile invalidates only the affected destination, and a warm build starts no
Workers. `cpuFeatures: false` disables both native and assumed profile injection.
Existing explicit `defines` can still override individual generated macros.

## Compiler instruction-set flags

Clank automatically enables the detected/configured instruction sets for GNU-style
Clang, GCC and MinGW C/C++ drivers. x86 uses individual options such as `-mavx2`,
`-mfma`, `-mpclmul` and `-mavx512bf16`. AArch64 uses one combined
`-march=armv8-a+...` argument, with Clang `-target-feature` arguments where an
extension has no accepted `-march` spelling. ARM32 selects its available FPU and
extensions without changing the floating-point ABI. Zig C/C++ cross compilation
uses `-mcpu=baseline+...` and the selected destination's profile.

Every x86 and ARM detector field is accounted for in exhaustive compiler catalogs.
Some capabilities have no independent compiler switch: for example TSC, enhanced
REP implementations, the second AVX512 FMA execution unit, OS ID-register access
and generic timer events. They remain queryable. Compiler-version limitations
are checked with tiny C and C++ object compilations, including the assembler;
the generated target code is discarded and never executed. Ignored backend
features are rejected even when the compiler exits successfully. A batched
probe is split only when needed. Results are cached per process. `--verbose`
lists enabled features for which the selected toolchain has no accepted option.
`--dry-run` uses cached results or displays unverified candidates without
launching compiler probes.

Flags apply to C/C++ compilation and `TaskContext.compileFlags()`, including
configure checks. Assembly and native Zig source compilation keep their explicit
settings. MSVC-style drivers keep their existing behavior. The final arguments
participate in normal compile/cache fingerprints; an unchanged build starts no
compiler Workers.

Explicit project or target `-march=...`, `-mcpu=...`, `-mfpu=...`, `--target`/
`-target` or `-arch` settings suppress automatic ISA selection for that
language/target. Other user flags follow the automatic options; for example
`cFlags: ['-mno-avx2']` overrides the generated `-mavx2`. `defines` still changes
the preprocessor macros only, and `getCpuFeatures()` describes hardware/OS
capabilities even when an older compiler cannot enable a feature. Compilers
can imply prerequisite extensions when enabling an ISA; configure a consistent
deployment profile or choose an explicit baseline for distributed binaries.

`cpuCompilerFlags(compiler, definitions)` exposes the same resolution to build
scripts, returning `{ flags, unsupported }`. With `{ probe: false }` as its
third argument it returns cached results or unverified candidate flags.

Compiler references: [GCC x86](https://gcc.gnu.org/onlinedocs/gcc/x86-Options.html),
[GCC AArch64](https://gcc.gnu.org/onlinedocs/gcc/AArch64-Options.html),
[GCC ARM](https://gcc.gnu.org/onlinedocs/gcc/ARM-Options.html),
[Clang arguments](https://clang.llvm.org/docs/ClangCommandLineReference.html).

## Macro catalog

All native names in the vendored x86/AArch64 headers are covered, plus ARM32
names (false on AArch64 when not applicable). Features from the other CPU family
are always false. A capability unavailable through the OS API is reported false.

### x86

Prefix every name below with `CLANK_CPU_X86_`:

```text
FPU TSC CX8 CLFSH MMX AES ERMS F16C FMA4 FMA3 VAES VPCLMULQDQ BMI1 HLE BMI2 RTM RDSEED
CLFLUSHOPT CLWB SSE SSE2 SSE3 SSSE3 SSE4_1 SSE4_2 SSE4A AVX AVX_VNNI AVX2 AVX512F
AVX512CD AVX512ER AVX512PF AVX512BW AVX512DQ AVX512VL AVX512IFMA AVX512VBMI AVX512VBMI2
AVX512VNNI AVX512BITALG AVX512VPOPCNTDQ AVX512_4VNNIW AVX512_4VBMI2 AVX512_SECOND_FMA
AVX512_4FMAPS AVX512_BF16 AVX512_VP2INTERSECT AVX512_FP16 AMX_BF16 AMX_TILE AMX_INT8
AMX_FP16 PCLMULQDQ SMX SGX CX16 SHA POPCNT MOVBE RDRND DCA SS ADX LZCNT GFNI MOVDIRI
MOVDIR64B FS_REP_MOV FZ_REP_MOVSB FS_REP_STOSB FS_REP_CMPSB_SCASB LAM UAI
```

### ARM

Prefix every name below with `CLANK_CPU_ARM_`:

```text
FP ASIMD EVTSTRM AES PMULL SHA1 SHA2 CRC32 ATOMICS FPHP ASIMDHP CPUID ASIMDRDM JSCVT
FCMA LRCPC DCPOP SHA3 SM3 SM4 ASIMDDP SHA512 SVE ASIMDFHM DIT USCAT ILRCPC FLAGM SSBS SB
PACA PACG DCPODP SVE2 SVEAES SVEPMULL SVEBITPERM SVESHA3 SVESM4 FLAGM2 FRINT SVEI8MM
SVEF32MM SVEF64MM SVEBF16 I8MM BF16 DGH RNG BTI MTE ECV AFP RPRES MTE3 SME SMEI16I64
SMEF64F64 SMEI8I32 SMEF16F32 SMEB16F32 SMEF32F32 SMEFA64 WFXT EBF16 SVEEBF16 CSSC RPRFM
SVE2P1 SME2 SME2P1 SMEI16I32 SMEBI32I32 SMEB16B16 SMEF16F16 MOPS HBC SVEB16B16 LRCPC3
LSE128 FPMR LUT FAMINMAX F8CVT F8FMA F8DP4 F8DP2 F8E4M3 F8E5M2 SMELUTV2 SMEF8F16
SMEF8F32 SMESF8FMA SMESF8DP4 SMESF8DP2 POE SWP HALF THUMB FASTMULT FPA VFP EDSP JAVA
IWMMXT CRUNCH THUMBEE NEON VFPV3 VFPV3D16 TLS VFPV4 IDIVA IDIVT VFPD32 LPAE
```

### Aliases

`SSE` means the original SSE instruction set. `SSE41` / `SSE42` select SSE4.1 /
SSE4.2 specifically. `AVX512` means AVX512F, not every AVX512 subset. `FMA` means
FMA3; FMA4 is independently exposed. There is no separate x86 FMA2 instruction
set; `AVX512_SECOND_FMA` describes a second execution unit, not an FMA ISA version.

| Alias | Underlying macro |
| --- | --- |
| `CLANK_CPU_X86_SSE41` | `CLANK_CPU_X86_SSE4_1` |
| `CLANK_CPU_X86_SSE42` | `CLANK_CPU_X86_SSE4_2` |
| `CLANK_CPU_X86_BMI` | `CLANK_CPU_X86_BMI1` |
| `CLANK_CPU_X86_FMA` | `CLANK_CPU_X86_FMA3` |
| `CLANK_CPU_X86_AVX512` | `CLANK_CPU_X86_AVX512F` |
| `CLANK_CPU_ARM_NEON` | `CLANK_CPU_ARM_ASIMD` |
| `CLANK_CPU_ARM_LSE` | `CLANK_CPU_ARM_ATOMICS` |
| `CLANK_CPU_ARM_DOTPROD` | `CLANK_CPU_ARM_ASIMDDP` |
| `CLANK_CPU_ARM_FP16` | `CLANK_CPU_ARM_FPHP` |
| `CLANK_CPU_ARM_RDM` | `CLANK_CPU_ARM_ASIMDRDM` |
| `CLANK_CPU_ARM_FHM` | `CLANK_CPU_ARM_ASIMDFHM` |
| `CLANK_CPU_ARM_SHA256` | `CLANK_CPU_ARM_SHA2` |
| `CLANK_CPU_X86_AVX512_F` | `CLANK_CPU_X86_AVX512F` |
| `CLANK_CPU_X86_AVX512_CD` | `CLANK_CPU_X86_AVX512CD` |
| `CLANK_CPU_X86_AVX512_ER` | `CLANK_CPU_X86_AVX512ER` |
| `CLANK_CPU_X86_AVX512_PF` | `CLANK_CPU_X86_AVX512PF` |
| `CLANK_CPU_X86_AVX512_BW` | `CLANK_CPU_X86_AVX512BW` |
| `CLANK_CPU_X86_AVX512_DQ` | `CLANK_CPU_X86_AVX512DQ` |
| `CLANK_CPU_X86_AVX512_VL` | `CLANK_CPU_X86_AVX512VL` |
| `CLANK_CPU_X86_AVX512_IFMA` | `CLANK_CPU_X86_AVX512IFMA` |
| `CLANK_CPU_X86_AVX512_VBMI` | `CLANK_CPU_X86_AVX512VBMI` |
| `CLANK_CPU_X86_AVX512_VBMI2` | `CLANK_CPU_X86_AVX512VBMI2` |
| `CLANK_CPU_X86_AVX512_VNNI` | `CLANK_CPU_X86_AVX512VNNI` |
| `CLANK_CPU_X86_AVX512_BITALG` | `CLANK_CPU_X86_AVX512BITALG` |
| `CLANK_CPU_X86_AVX512_VPOPCNTDQ` | `CLANK_CPU_X86_AVX512VPOPCNTDQ` |
| `CLANK_CPU_X86_RDRAND` | `CLANK_CPU_X86_RDRND` |
| `CLANK_CPU_ARM_SVE_AES` | `CLANK_CPU_ARM_SVEAES` |
| `CLANK_CPU_ARM_SVE_PMULL` | `CLANK_CPU_ARM_SVEPMULL` |
| `CLANK_CPU_ARM_SVE_BITPERM` | `CLANK_CPU_ARM_SVEBITPERM` |
| `CLANK_CPU_ARM_SVE_SHA3` | `CLANK_CPU_ARM_SVESHA3` |
| `CLANK_CPU_ARM_SVE_SM4` | `CLANK_CPU_ARM_SVESM4` |
| `CLANK_CPU_ARM_SVE_I8MM` | `CLANK_CPU_ARM_SVEI8MM` |
| `CLANK_CPU_ARM_SVE_F32MM` | `CLANK_CPU_ARM_SVEF32MM` |
| `CLANK_CPU_ARM_SVE_F64MM` | `CLANK_CPU_ARM_SVEF64MM` |
| `CLANK_CPU_ARM_SVE_BF16` | `CLANK_CPU_ARM_SVEBF16` |
| `CLANK_CPU_ARM_SVE_EBF16` | `CLANK_CPU_ARM_SVEEBF16` |
| `CLANK_CPU_ARM_SME_I16I64` | `CLANK_CPU_ARM_SMEI16I64` |
| `CLANK_CPU_ARM_SME_F64F64` | `CLANK_CPU_ARM_SMEF64F64` |
| `CLANK_CPU_ARM_SME_I8I32` | `CLANK_CPU_ARM_SMEI8I32` |
| `CLANK_CPU_ARM_SME_F16F32` | `CLANK_CPU_ARM_SMEF16F32` |
| `CLANK_CPU_ARM_SME_B16F32` | `CLANK_CPU_ARM_SMEB16F32` |
| `CLANK_CPU_ARM_SME_F32F32` | `CLANK_CPU_ARM_SMEF32F32` |
| `CLANK_CPU_ARM_SME_FA64` | `CLANK_CPU_ARM_SMEFA64` |
| `CLANK_CPU_ARM_SME_I16I32` | `CLANK_CPU_ARM_SMEI16I32` |
| `CLANK_CPU_ARM_SME_BI32I32` | `CLANK_CPU_ARM_SMEBI32I32` |
| `CLANK_CPU_ARM_SME_B16B16` | `CLANK_CPU_ARM_SMEB16B16` |
| `CLANK_CPU_ARM_SME_F16F16` | `CLANK_CPU_ARM_SMEF16F16` |
| `CLANK_CPU_ARM_SME_LUTV2` | `CLANK_CPU_ARM_SMELUTV2` |
| `CLANK_CPU_ARM_SME_F8F16` | `CLANK_CPU_ARM_SMEF8F16` |
| `CLANK_CPU_ARM_SME_F8F32` | `CLANK_CPU_ARM_SMEF8F32` |
| `CLANK_CPU_ARM_SME_SF8FMA` | `CLANK_CPU_ARM_SMESF8FMA` |
| `CLANK_CPU_ARM_SME_SF8DP4` | `CLANK_CPU_ARM_SMESF8DP4` |
| `CLANK_CPU_ARM_SME_SF8DP2` | `CLANK_CPU_ARM_SMESF8DP2` |

## Native assets

```sh
npm run build:cpu-features:native # local development bootstrap, native compiler
npm run build:cpu-features        # all eight variants, requires Zig
```

Clank builds a static core, a shared FFI library and a probe executable for each
variant. Only the shared library and the probe are packaged under `native/`.
The variants are Windows/Linux/macOS x86_64/ARM64 plus Linux musl x86_64/ARM64.
Linux glibc binaries target glibc 2.17. Musl is selected from the current process's
loaded libraries. The C wrapper exposes JSON so no compiler-dependent bit-field
layout crosses the ABI. It supplements older upstream Darwin detection with
OS capability keys for SME/SVE and other recent ARM extensions.

Bun uses `bun:ffi`; Node uses the standalone probe. The probe also provides a
fallback for Bun platforms/versions without working FFI. Detection is cached per
process and never executes optional instructions merely to test support. AVX
capabilities respect the OS register-state support checked by cpu_features.

NPM builds include all native variants and `native/LICENSE.cpu_features`
(Apache-2.0); users installing NPM need neither Zig nor another C compiler.
Foreign binaries are cross-compiled here; runtime validation on their own OS/CPU
remains separate from build validation.

Sources: [Google cpu_features](https://github.com/google/cpu_features),
[Bun FFI](https://bun.sh/docs/runtime/ffi),
[Intel architecture manuals](https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html).
