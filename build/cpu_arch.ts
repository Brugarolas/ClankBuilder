/** CPU capabilities available to the process running the project build script. */
import { normalizeArchitecture } from './arch.ts';
import { cpuFeaturesForTarget, type CpuFeatureDefinitions, type CpuFeatureMacro } from './src/cpu-features.ts';
export * from './src/cpu-features.ts';

/** Same named booleans as the macros injected into native C/C++ builds. */
export async function getCpuFeatures(): Promise<CpuFeatureDefinitions> {
  return cpuFeaturesForTarget({ architecture: normalizeArchitecture(process.arch), platform: process.platform });
}

/** Query a specific feature, including aliases such as SSE42, NEON and AVX512. */
export async function hasCpuFeature(feature: CpuFeatureMacro): Promise<boolean> {
  const features = await getCpuFeatures();
  if (!Object.hasOwn(features, feature)) throw new Error(`Unknown CPU feature: ${feature}`);
  return features[feature];
}

export default getCpuFeatures;
