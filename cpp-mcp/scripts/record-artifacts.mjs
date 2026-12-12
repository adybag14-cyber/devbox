import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCheckedProcess } from '../../src/mcp-implementation.js';
import {collectDependencies} from './dependency-assurance.mjs';
import {inspectRuntimeFile} from './runtime-imports.mjs';
import {readRipgrepDependencyLock,assertRipgrepDependencyProvenance,assertRipgrepLockedPackages} from './ripgrep-dependencies.mjs';
import {readAndroidBuildBinding, assertAndroidArtifactBinding} from './android-artifact-binding.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const options = Object.fromEntries(process.argv.slice(2).map((arg, i, args) =>
  arg.startsWith('--') ? [arg.slice(2), args[i + 1]] : null).filter(Boolean));
const android = options.android;
assert(!android || ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86'].includes(android));
const packageRoot = path.resolve(options.package || path.join(repo, '.cpp-build/package'));
const bin = options.bin ?? (android ? '' : 'bin');
const extension = !android && process.platform === 'win32' ? '.exe' : '';
const run = async (file, args) => (await runCheckedProcess(file, args,
  { cwd: repo, timeoutMs: 30000, label: 'C++ artifact provenance' })).stdout.trim();
const gitSha = await run('git', ['rev-parse', 'HEAD']);
const sourceTree = await run('git', ['rev-parse', 'HEAD^{tree}']);
assert.match(gitSha, /^[a-f0-9]{40}$/);
assert.match(sourceTree, /^[a-f0-9]{40}$/);
assert.equal(await run('git', ['status', '--porcelain', '--untracked-files=all']), '', 'Release inputs require clean source');
const setupVersion = (await readFile(path.join(repo, 'cpp-bootstrap/VERSION'), 'utf8')).trim();
const portStatus = JSON.parse(await readFile(path.join(repo, 'cpp-mcp/port-status.json'), 'utf8'));
const releaseReady = portStatus.complete === true && portStatus.production_cutover_allowed === true;
let build, target, androidBuildBinding;
if (android) {
  const buildDirectory = path.resolve(options.build || path.join(repo, '.cpp-build/android', android));
  androidBuildBinding = await readAndroidBuildBinding(buildDirectory,
    {abi: android, gitSha, sourceTree, packageVersion: setupVersion});
  build = androidBuildBinding.build;
  target = `android-${android}`;
} else {
  const runtime = path.join(packageRoot, bin, 'devbox-mcp' + extension);
  build = JSON.parse(await run(runtime, ['--build-info']));
  assert.equal(build.implementation, 'cpp'); assert.equal(build.gitSha, gitSha);
  assert.equal(build.sourceTree, sourceTree); assert.equal(build.sourceDirty, false);
  assert.equal(typeof build.sanitizers, 'boolean');
  const parity = JSON.parse(await run(runtime, ['--parity-report']));
  assert.equal(parity.complete === true && parity.cutover_allowed === true, releaseReady);
  assert.equal(await run(path.join(packageRoot, bin, 'devbox-setup' + extension), ['--version']), `devbox-setup ${setupVersion} (C++)`);
  assert.match(await run(path.join(packageRoot, bin, 'devbox-tui' + extension), ['--version']), new RegExp(setupVersion.replaceAll('.', '\\.')));
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : '';
  assert(arch, 'Unsupported native release architecture');
  const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos'
    : process.report.getReport().header.glibcVersionRuntime ? 'linux' : 'linux-musl';
  target = `${os}-${arch}`;
}
assert.equal(build.packageVersion, setupVersion, 'Compiled native identity must match installer version');
assert(build.releaseTag === null || build.releaseTag === `bootstrap-v${setupVersion}`);
const binaries = [];
for (const name of ['devbox-mcp', 'devbox-setup', 'devbox-tui']) {
  const file = path.posix.join(bin, name + extension);
  const bytes = await readFile(path.join(packageRoot, file));
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert(bytes.length > 10000, `Invalid native binary ${file}`);
  if (android) assertAndroidArtifactBinding(androidBuildBinding, name, bytes);
  if (name === 'devbox-mcp' && !android) assert.equal(build.binarySha256, sha256);
  const runtime=await inspectRuntimeFile(path.join(packageRoot,file),{instrumented:build.sanitizers});
  binaries.push({ name, file, bytes: bytes.length, sha256, runtime });
}
const dependencyTriplet = android ? `${({'arm64-v8a':'arm64','armeabi-v7a':'arm',x86_64:'x64',x86:'x86'})[android]}-android-api21`
  : `${process.arch==='arm64'?'arm64':'x64'}-${process.platform==='win32'?'windows-static':process.platform==='darwin'?'osx':'linux'}`;
const optionalTools=[],bundledTools=[];
if(build.bundledRipgrep?.compiledIdentity) {
  assert.equal(build.bundledRipgrep.releaseQualified,true,'Local diagnostic tool builds are not release inputs');
  const tool=JSON.parse(await readFile(path.join(packageRoot,'share/devbox/bundled-ripgrep.json'),'utf8'));
  const pin=JSON.parse(await readFile(path.join(repo,'cpp-mcp/bundled-ripgrep.json'),'utf8'));
  const reviewed=await readRipgrepDependencyLock(pin);
  assertRipgrepDependencyProvenance(tool,pin,reviewed);
  assertRipgrepLockedPackages(tool.packages,reviewed.metadata);
  assert.equal(tool.qualified,true);assert.equal(tool.pcre2,false);assert.deepEqual(tool.features,[]);
  assert.equal(tool.sha256,build.bundledRipgrep.sha256);assert.equal(tool.source,build.bundledRipgrep.source);
  const fixtureBytes=await readFile(path.join(repo,'cpp-mcp/patches/ripgrep-atime-fixtures.json'));
  const fixtures=JSON.parse(fixtureBytes);
  assert.equal(tool.testFixtures?.scope,'test-fixtures-only');
  assert.equal(tool.testFixtures.upstreamSource,tool.source);assert.equal(tool.testFixtures.runtimeBinaryUnchanged,true);
  assert.equal(tool.testFixtures.descriptorSha256,createHash('sha256').update(fixtureBytes).digest('hex'));
  assert.deepEqual(tool.testFixtures.files,fixtures.files.map(({path,beforeSha256,afterSha256})=>({path,beforeSha256,afterSha256})));
  assert.deepEqual(tool.testFixtures.accessTimeProbes.map(row=>[row.spacingMs,row.reverse]),[[100,false],[100,true],[2000,false],[2000,true]]);
  const file=path.posix.join(bin,tool.file),bytes=await readFile(path.join(packageRoot,file));
  assert.equal(bytes.length,tool.bytes);assert.equal(createHash('sha256').update(bytes).digest('hex'),tool.sha256);
  const notice=await readFile(path.join(packageRoot,'share/devbox',tool.license),'utf8');
  assert.equal(createHash('sha256').update(notice).digest('hex'),tool.noticeSha256);
  const runtime=await inspectRuntimeFile(path.join(packageRoot,file));
  optionalTools.push({...build.bundledRipgrep,file,runtime,license:'share/devbox/'+tool.license,noticeSha256:tool.noticeSha256,testFixtures:tool.testFixtures,
    compiler:tool.compiler,target:tool.target,buildIdentity:tool.buildIdentity,dependencyLock:tool.dependencyLock});
  bundledTools.push({...tool,notice});
}
const assurance = await collectDependencies({
  installed:path.resolve(options.installed || path.join(repo,android?'.cpp-build/android/vcpkg_installed':'.cpp-build/vcpkg_installed')),
  triplet:dependencyTriplet,manifest:JSON.parse(await readFile(path.join(repo,'vcpkg.json'),'utf8')),
  output:packageRoot,sourceSha:gitSha,bundledTools,
  compilerRuntime:JSON.parse(await readFile(path.resolve(options.build || (android ? `.cpp-build/android/${android}` : '.cpp-build/ci'),'compiler-runtime.json'),'utf8')),
});
const manifest = { schema: 1, assurance, implementation: 'cpp', target, gitSha, sourceTree, setupVersion, releaseReady, build,
  dependencyBaseline: JSON.parse(await readFile(path.join(repo, 'vcpkg.json'), 'utf8'))['builtin-baseline'],
  ...(android ? { ndk: '29.0.14206865', minimumAndroidApi: 21, androidBuildBinding } : {}), binaries,optionalTools };
await writeFile(path.join(packageRoot, 'build-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest));
