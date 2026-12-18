/** Build the Clank library and publish the prepared package with Bun. */
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateDtsBundle } from 'dts-bundle-generator';
import { buildCpuFeatures } from '../build/cpu_features.build.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = join(root, 'dist');

async function buildPackage(): Promise<void> {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  if (manifest.private) throw new Error('Cannot publish a private package.');
  const nodeTypes = manifest.dependencies?.['@types/node'] ?? manifest.devDependencies?.['@types/node'];
  if (!nodeTypes) throw new Error('@types/node is required by the public TypeScript declarations.');

  console.log(`Building ${manifest.name}@${manifest.version}...`);
  // Generate types before replacing the previous build. This also type-checks the API.
  const [declarations] = generateDtsBundle([
    {
      filePath: join(root, 'build/index.ts'),
      libraries: { allowedTypesLibraries: ['node'] },
      output: { noBanner: true },
    },
  ], { preferredConfigPath: join(root, 'build/tsconfig.json') });
  if (!declarations) throw new Error('No TypeScript declarations were generated.');

  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  await buildCpuFeatures({ outputDirectory: join(outputDir, 'native') });
  // Bun bundles and tree-shakes by default. Keep all exports of build/index.ts.
  const bundle = await Bun.build({
    entrypoints: [join(root, 'build/index.ts')],
    outdir: outputDir,
    naming: 'index.js',
    target: 'node',
    format: 'esm',
    splitting: false,
    packages: 'external',
    minify: { syntax: true, whitespace: true, identifiers: true },
    sourcemap: 'none',
  });
  if (!bundle.success) throw new AggregateError(bundle.logs, 'Bun could not build the library.');

  const publishedManifest = {
    ...manifest,
    main: './index.js',
    types: './index.d.ts',
    exports: { '.': { types: './index.d.ts', import: './index.js', default: './index.js' } },
    files: ['index.js', 'index.d.ts', 'README.md', 'LICENSE', 'native/'],
    dependencies: { ...manifest.dependencies, '@types/node': nodeTypes },
  };
  delete publishedManifest.scripts;
  delete publishedManifest.devDependencies;

  await Promise.all([
    writeFile(join(outputDir, 'index.d.ts'), declarations),
    writeFile(join(outputDir, 'package.json'), JSON.stringify(publishedManifest, null, 2) + '\n'),
    copyFile(join(root, 'README.md'), join(outputDir, 'README.md')),
    copyFile(join(root, 'LICENSE'), join(outputDir, 'LICENSE')),
  ]);
  await copyFile(join(root, 'modules/cpu_features/LICENSE'), join(outputDir, 'native/LICENSE.cpu_features'));
  console.log(`Package ready in ${outputDir}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      help: { type: 'boolean', short: 'h' },
      'build-only': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      tag: { type: 'string' },
      access: { type: 'string' },
      registry: { type: 'string' },
      otp: { type: 'string' },
      'auth-type': { type: 'string' },
    },
  });
  if (values.help) {
    console.log(`Usage: npm run upload:npm -- [options]

  --build-only       Generate dist/ without publishing
  --dry-run          Build and preview the npm package without publishing
  --tag NAME         Release tag (Bun defaults to latest)
  --access LEVEL     public or restricted
  --registry URL     Override the npm registry
  --otp CODE         npm one-time password
  --auth-type TYPE   npm authentication type (web or legacy)
  -h, --help         Show this help

Without --build-only or --dry-run, the package is published with bun publish.
Authentication uses your npm configuration or NPM_CONFIG_TOKEN.`);
    return;
  }

  await buildPackage();
  if (values['build-only']) return;

  // Bun 1.2's publish --dry-run still requires credentials; pack previews the same files offline.
  const bunArgs = values['dry-run'] ? ['pm', 'pack', '--dry-run', '--ignore-scripts'] : ['publish'];
  if (!values['dry-run']) {
    for (const [name, value] of Object.entries(values)) {
      if (name === 'build-only' || name === 'help' || value === undefined || value === false) continue;
      bunArgs.push(`--${name}`);
      if (typeof value === 'string') bunArgs.push(value);
    }
  }
  const child = Bun.spawn([process.execPath, ...bunArgs], {
    cwd: outputDir,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const code = await child.exited;
  if (code !== 0) throw new Error(`Bun packaging/publishing failed with exit code ${code}.`);
}

if (import.meta.main) {
  await main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
