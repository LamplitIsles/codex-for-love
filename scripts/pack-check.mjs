import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { requireAuthMarker } from '../apps/partner/runtime/frontend-contract.ts';
import { S2_BINARY_SHA256 } from './s2-release.mjs';
import { createHash } from 'node:crypto';

const root = resolve(import.meta.dirname, '..');
const directory = 'packages/codex-for-love';
const name = '@lamplitisles/codex-for-love';
const partnerRequire = createRequire(join(root, 'apps', 'partner', 'package.json'));
const { parse } = partnerRequire('smol-toml');
const temporary = await mkdtemp(join(tmpdir(), 'cfl-pack-check-'));
try {
  const path = join(root, directory);
  const packed = Object.values(JSON.parse(execFileSync('npm', ['pack', '--json', '--dry-run'], { cwd: path, encoding: 'utf8' })))[0];
  const files = new Set(packed.files.map((file) => file.path));
  const manifest = JSON.parse(await readFile(join(path, 'package.json'), 'utf8'));
  if (manifest.repository?.type !== 'git' || manifest.repository?.url !== 'git+https://github.com/LamplitIsles/codex-for-love.git') throw new Error(`${name} repository must match the case-sensitive GitHub provenance identity LamplitIsles/codex-for-love.`);
  if (manifest.name !== name || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(manifest.version)) throw new Error(`${name} has an unexpected identity.`);
  if (['install', 'preinstall', 'postinstall'].some((key) => key in (manifest.scripts ?? {}))) throw new Error(`${name} ships an install hook.`);
  const runtimeVersions = { sharp: partnerRequire('sharp/package.json').version, koffi: partnerRequire('koffi').version };
  if (createHash('sha256').update(await readFile(join(path, 'vendor/bin/s2'))).digest('hex') !== S2_BINARY_SHA256) throw new Error(`${name} has an invalid S2 executable.`);
  const adapterRequire = createRequire(partnerRequire.resolve('@livestore/adapter-node'));
  const sqliteRequire = createRequire(adapterRequire.resolve('@livestore/sqlite-wasm'));
  const wasm = await readFile(sqliteRequire.resolve('@livestore/wa-sqlite/dist/wa-sqlite.node.wasm'));
  if (!(await readFile(join(path, 'vendor/runtime/wa-sqlite.node.wasm'))).equals(wasm)) throw new Error(`${name} has an invalid LiveStore SQLite runtime.`);
  if (!files.has('vendor/licenses/s2-0.52.0-MIT.txt')) throw new Error(`${name} omits the S2 license.`);
  for (const [dependency, version] of Object.entries(runtimeVersions)) {
    if (manifest.dependencies?.[dependency] !== version) throw new Error(`${name} must depend on the same installed ${dependency} version as the Partner build.`);
  }
  if ([...files].some((file) => file.includes('.git') || file.endsWith('.tgz'))) throw new Error(`${name} contains a source-control or nested archive file.`);
  for (const file of ['vendor/licenses/elevenlabs/tr46@0.0.3/LICENSE', 'vendor/licenses/elevenlabs/@elevenlabs__elevenlabs-js@2.75.0/LICENSE', 'bin/codex-for-love.mjs', 'vendor/runtime/cli.mjs', 'vendor/runtime/companion-mcp.mjs', 'vendor/runtime/session-start-hook.mjs', 'vendor/source.json', 'vendor/ecosystem-mcp.example.toml', 'vendor/licenses/NotoSansSC-OFL-1.1.txt', 'vendor/licenses/chord-1.0.0-MIT.txt', 'vendor/licenses/contracts/typebox@1.3.34/license', 'vendor/licenses/contracts/marked@18.0.14/LICENSE', 'vendor/licenses/lamplit-app-Apache-2.0.txt', 'vendor/licenses/lamplit-app-IMPORTS.md', 'vendor/licenses/jaminzhou-codex-app-server-client-MIT.txt', 'vendor/licenses/openai-codex-generated-Apache-2.0.txt', 'vendor/licenses/yauzl-3.2.0-MIT.txt', 'vendor/licenses/buffer-crc32-0.2.13-MIT.txt', 'vendor/licenses/pend-1.2.0-MIT.txt']) if (!files.has(file)) throw new Error(`${name} omits ${file}.`);
  if ([...files].some(file => file.startsWith('vendor/build/'))) throw new Error(`${name} contains bundled browser resources.`);
  const source = JSON.parse(await readFile(join(path, 'vendor/source.json'), 'utf8'));
  requireAuthMarker(source.contracts, `${name} runtime contract metadata`);
  const contracts = Object.entries(source.contracts ?? {}).filter(([key]) => key.startsWith('dist/'));
  if ('browser' in source || !contracts.length || contracts.some(([, value]) => typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value))) throw new Error(`${name} has invalid runtime contract metadata.`);
  for (const dependency of ['better-auth@1.7.14', '@better-auth__passkey@1.7.14', '@better-auth__oauth-provider@1.7.14', '@simplewebauthn__server@13.3.3']) {
    if (![...files].some(file => file.startsWith(`vendor/licenses/auth/${dependency}/`))) throw new Error(`${name} omits the ${dependency} license.`);
  }
  for (const dependency of ['ajv@8.20.0', 'fast-deep-equal@3.1.3', 'fast-uri@3.1.7', 'json-schema-traverse@1.0.0', 'require-from-string@2.0.2', 'ws@8.21.1']) {
    if (![...files].some(file => file.startsWith(`vendor/licenses/codex-sdk/${dependency}/`))) throw new Error(`${name} omits the ${dependency} license.`);
  }
  if (![...files].some(file => file.startsWith('vendor/licenses/alarms/luxon@3.7.2/'))) throw new Error(`${name} omits the Luxon license.`);
  const ecosystemServers = parse(await readFile(join(path, 'vendor', 'ecosystem-mcp.example.toml'), 'utf8')).mcp_servers;
  if (Object.keys(ecosystemServers ?? {}).sort().join(',') !== 'flicknote,web') throw new Error(`${name} has an unexpected ecosystem MCP template.`);
  if (JSON.stringify(manifest).includes('github:')) throw new Error(`${name} exposes a Git dependency.`);
  if (Object.keys(manifest.optionalDependencies ?? {}).some(name => name.startsWith('@lamplitisles/codex-for-love-'))) throw new Error('Native npm packages must not be selected.');
  console.log(`${name}: ${packed.size} bytes, ${files.size} files`);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
