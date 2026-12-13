import { readFile, writeFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import { satisfies, valid } from 'semver';

const version = process.argv[2];
if (!version || !valid(version)) throw new Error('用法：pnpm host:prepare <DSH 精确版本>');
async function manifest(name: string) {
  const response = await fetch(`https://registry.npmjs.org/@deepseek-ai%2f${name}/${version}`);
  if (!response.ok)
    throw new Error(`无法读取 ${name} ${version} 的清单（HTTP ${response.status}）`);
  return response.json();
}

const [cliManifest, protocolManifest] = await Promise.all([
  manifest('dsh'),
  manifest('dsh-typert-protocol'),
]);
const cli = z
  .object({
    version: z.literal(version),
    engines: z.object({ node: z.string().min(1) }),
    dependencies: z.object({ '@deepseek-ai/schemastery': z.string().min(1) }),
  })
  .parse(cliManifest);
const protocol = z
  .object({
    version: z.literal(version),
    dependencies: z.object({ zod: z.string().min(1) }),
    peerDependencies: z.object({ '@deepseek-ai/cordis': z.string().min(1) }),
  })
  .parse(protocolManifest);

const versions = z.record(z.string(), z.string());
const manifestSchema = z.looseObject({
  engines: versions.optional(),
  dependencies: versions.optional(),
  devDependencies: versions.optional(),
  peerDependencies: versions.optional(),
});

const paths = ['package.json', 'packages/plugin/package.json', 'packages/devtools/package.json'];
const manifests = await Promise.all(
  paths.map(async (path) => {
    const source = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(await readFile(path, 'utf8')));
    const parsed = manifestSchema.parse(source);
    if (parsed.engines?.node) parsed.engines.node = cli.engines.node;
    // 验证范围内的另一个构建不应收窄发布声明；跨范围巡检只声明待测版本。
    if (parsed.engines?.dsh && !satisfies(version, parsed.engines.dsh, { includePrerelease: true }))
      parsed.engines.dsh = version;
    for (const deps of [parsed.dependencies, parsed.devDependencies, parsed.peerDependencies]) {
      if (!deps) continue;
      for (const name of Object.keys(deps)) {
        if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
          deps[name] =
            deps === parsed.peerDependencies ? (parsed.engines?.dsh ?? version) : version;
        if (name === '@deepseek-ai/cordis') deps[name] = protocol.peerDependencies[name];
        if (name === '@deepseek-ai/schemastery') deps[name] = cli.dependencies[name];
        if (name === 'zod') deps[name] = protocol.dependencies.zod;
      }
    }
    return JSON.stringify({ ...source, ...parsed }, null, 2) + '\n';
  }),
);
const workspacePath = 'pnpm-workspace.yaml';
const workspace = parseDocument(await readFile(workspacePath, 'utf8'));
if (workspace.errors.length) throw workspace.errors[0];
workspace.setIn(['overrides', 'zod'], protocol.dependencies.zod);
for (const [i, path] of paths.entries()) await writeFile(path, manifests[i]!);
await writeFile(workspacePath, workspace.toString());
