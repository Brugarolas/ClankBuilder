/* Clank's C ABI shim. Upstream structs contain compiler-dependent bit fields;
 * only JSON crosses the FFI boundary. The CLI uses this exact same implementation. */
#include <stdio.h>
#include <stddef.h>
#include "cpu_features_macros.h"

#if defined(CPU_FEATURES_ARCH_X86_64)
#include "cpuinfo_x86.h"
#define CLANK_INFO X86Info
#define CLANK_GET_INFO GetX86Info
#define CLANK_GET_NAME GetX86FeaturesEnumName
#define CLANK_GET_VALUE GetX86FeaturesEnumValue
#define CLANK_ENUM X86FeaturesEnum
#define CLANK_LAST X86_LAST_
#define CLANK_ARCH "x64"
#elif defined(CPU_FEATURES_ARCH_AARCH64)
#include "cpuinfo_aarch64.h"
#define CLANK_INFO Aarch64Info
#define CLANK_GET_INFO GetAarch64Info
#define CLANK_GET_NAME GetAarch64FeaturesEnumName
#define CLANK_GET_VALUE GetAarch64FeaturesEnumValue
#define CLANK_ENUM Aarch64FeaturesEnum
#define CLANK_LAST AARCH64_LAST_
#define CLANK_ARCH "arm64"
#else
#error "The Clank native CPU detector supports x86_64 and AArch64."
#endif

#if defined(CPU_FEATURES_OS_WINDOWS)
#define CLANK_EXPORT __declspec(dllexport)
#define CLANK_PLATFORM "win32"
#elif defined(CPU_FEATURES_OS_MACOS)
#define CLANK_EXPORT __attribute__((visibility("default")))
#define CLANK_PLATFORM "darwin"
#else
#define CLANK_EXPORT __attribute__((visibility("default")))
#define CLANK_PLATFORM "linux"
#endif

#if defined(CPU_FEATURES_ARCH_AARCH64) && defined(CPU_FEATURES_OS_MACOS)
#include <sys/sysctl.h>
static int ClankDarwinFeature(const char *name) {
  int enabled = 0;
  size_t size = sizeof(enabled);
  return sysctlbyname(name, &enabled, &size, NULL, 0) == 0 && enabled != 0;
}
/* Upstream's Darwin implementation predates these OS capability keys. Missing
 * keys safely remain false; never execute optional instructions to probe them. */
static void ClankDarwinSupplement(Aarch64Features *features) {
#define FEATURE(field, name) features->field |= ClankDarwinFeature("hw.optional.arm.FEAT_" name)
  FEATURE(sve, "SVE");
  FEATURE(sve2, "SVE2");
  FEATURE(sve2p1, "SVE2p1");
  FEATURE(sme, "SME");
  FEATURE(sme2, "SME2");
  FEATURE(sme2p1, "SME2p1");
  FEATURE(smei16i64, "SME_I16I64");
  FEATURE(smef64f64, "SME_F64F64");
  FEATURE(smei8i32, "SME_I8I32");
  FEATURE(smef16f32, "SME_F16F32");
  FEATURE(smeb16f32, "SME_B16F32");
  FEATURE(smef32f32, "SME_F32F32");
  FEATURE(smefa64, "SME_FA64");
  FEATURE(smei16i32, "SME_I16I32");
  FEATURE(smebi32i32, "SME_BI32I32");
  FEATURE(smeb16b16, "SME_B16B16");
  FEATURE(smef16f16, "SME_F16F16");
  FEATURE(svesha3, "SVE_SHA3");
  FEATURE(sveaes, "SVE_AES");
  FEATURE(svepmull, "SVE_PMULL128");
  FEATURE(svesm4, "SVE_SM4");
  FEATURE(svebf16, "SVE_BF16");
  FEATURE(svei8mm, "SVE_I8MM");
  FEATURE(svef32mm, "SVE_F32MM");
  FEATURE(svef64mm, "SVE_F64MM");
  FEATURE(svebitperm, "SVE_BitPerm");
  FEATURE(ebf16, "EBF16");
  FEATURE(sveebf16, "SVE_EBF16");
  FEATURE(cssc, "CSSC");
  FEATURE(mops, "MOPS");
  FEATURE(lrcpc3, "LRCPC3");
  FEATURE(lse128, "LSE128");
  FEATURE(rng, "RNG");
  FEATURE(sm3, "SM3");
  FEATURE(sm4, "SM4");
  FEATURE(mte, "MTE");
  FEATURE(mte3, "MTE3");
  FEATURE(paca, "PAuth");
  FEATURE(pacg, "PAuth");
#undef FEATURE
}
#endif

CLANK_EXPORT const char *clank_cpu_features_json(void) {
  static _Thread_local char buffer[32768];
  CLANK_INFO info = CLANK_GET_INFO();
#if defined(CPU_FEATURES_ARCH_AARCH64) && defined(CPU_FEATURES_OS_MACOS)
  ClankDarwinSupplement(&info.features);
#endif
  int length = snprintf(buffer, sizeof(buffer),
      "{\"schema\":1,\"platform\":\"%s\",\"architecture\":\"%s\",\"features\":{",
      CLANK_PLATFORM, CLANK_ARCH);
  if (length < 0 || (size_t)length >= sizeof(buffer)) return NULL;
  size_t used = (size_t)length;
  for (int i = 0; i < CLANK_LAST; ++i) {
    length = snprintf(buffer + used, sizeof(buffer) - used, "%s\"%s\":%s",
        i ? "," : "", CLANK_GET_NAME((CLANK_ENUM)i),
        CLANK_GET_VALUE(&info.features, (CLANK_ENUM)i) ? "true" : "false");
    if (length < 0 || (size_t)length >= sizeof(buffer) - used) return NULL;
    used += (size_t)length;
  }
  if (sizeof(buffer) - used < 3) return NULL;
  buffer[used++] = '}'; buffer[used++] = '}'; buffer[used] = '\0';
  return buffer;
}

#ifdef CLANK_CPU_FEATURES_CLI
int main(void) {
  const char *json = clank_cpu_features_json();
  if (!json) return 1;
  puts(json);
  return 0;
}
#endif
