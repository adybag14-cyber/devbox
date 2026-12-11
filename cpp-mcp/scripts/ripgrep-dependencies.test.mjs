import assert from 'node:assert/strict';
import filesystem,{link,mkdtemp,mkdir,readFile,readdir,realpath,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';
import {dependencyHash,readRipgrepDependencyLock,applyRipgrepDependencyLock,ripgrepBuildIdentity,
  assertRipgrepDependencyProvenance,assertRipgrepLockedPackages} from './ripgrep-dependencies.mjs';

const base=path.resolve('.cpp-build/ripgrep-dependency-tests');
await mkdir(base,{recursive:true});
const source='e89fff89ac9af12e8d4ce9d5fd07beb408ca730f';
const compiler='rustc 1.97.1 (qualification fixture)',target='x86_64-unknown-linux-musl';
async function fixture(body) {
  const root=await mkdtemp(path.join(base,'case-'));
  try {
    const before='[[package]]\nname = "serde_json"\nversion = "1.0.150"\n'+
      'source = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "'+'a'.repeat(64)+'"\n';
    const after=before.replace('1.0.150','1.0.157').replace('a'.repeat(64),'b'.repeat(64));
    const spec={schema:1,scope:'dependency-lock-only',upstreamSource:source,upstreamTag:'15.2.0',path:'Cargo.lock',
      beforeSha256:dependencyHash(before),afterSha256:dependencyHash(after),
      update:{name:'serde_json',fromVersion:'1.0.150',fromChecksum:'a'.repeat(64),version:'1.0.157',checksum:'b'.repeat(64)},
      advisories:['RUSTSEC-2026-0649']};
    const bytes=()=>Buffer.from(JSON.stringify(spec));
    const pin=()=>({source,signedTag:'15.2.0',version:'15.2.0',rust:'1.97.1',profile:'release-lto',features:[],pcre2:false,
      dependencyLock:{descriptor:'patches/ripgrep-cargo-lock.json',descriptorSha256:dependencyHash(bytes()),sha256:spec.afterSha256}});
    const reviewed=()=>readRipgrepDependencyLock(pin(),bytes());
    await writeFile(path.join(root,'Cargo.lock'),before);
    await body({root,before,after,spec,bytes,pin,reviewed});
  } finally {
    const resolved=await realpath(root),parent=await realpath(base);
    assert.equal(path.dirname(resolved),parent);assert(path.basename(resolved).startsWith('case-'));
    await rm(resolved,{recursive:true,force:false});
  }
}
test('builds the exact patched lock, leaves source files alone, and restores raw CRLF bytes even on failure',()=>fixture(async f=>{
  const original=f.before.replaceAll('\n','\r\n');
  await writeFile(path.join(f.root,'Cargo.lock'),original);
  await writeFile(path.join(f.root,'main.rs'),'runtime source\n');
  await assert.rejects((async()=>{
    const applied=await applyRipgrepDependencyLock(f.root,await f.reviewed());
    try {
      const built=await readFile(path.join(f.root,'Cargo.lock'));
      assert.equal(built.toString(),f.after);
      assert.equal(dependencyHash(built),applied.metadata.sha256);
      assert.equal(await readFile(path.join(f.root,'main.rs'),'utf8'),'runtime source\n');
      throw new Error('compile failure');
    } finally {await applied.restore();}
  })(),/compile failure/u);
  assert.equal(await readFile(path.join(f.root,'Cargo.lock'),'utf8'),original);
}));
test('rejects upstream drift, a wrong derived lock and descriptor drift before changing Cargo.lock',()=>fixture(async f=>{
  const file=path.join(f.root,'Cargo.lock');
  await writeFile(file,'external edit\n');
  await assert.rejects(applyRipgrepDependencyLock(f.root,await f.reviewed()),/Upstream dependency lock changed/u);
  assert.equal(await readFile(file,'utf8'),'external edit\n');
  await writeFile(file,f.before);
  f.spec.afterSha256='0'.repeat(64);
  await assert.rejects(applyRipgrepDependencyLock(f.root,await f.reviewed()),/Derived dependency lock differs/u);
  const pin=f.pin();pin.dependencyLock.descriptorSha256='0'.repeat(64);
  await assert.rejects(readRipgrepDependencyLock(pin,f.bytes()),/descriptor pin differs/u);
  assert.equal(await readFile(file,'utf8'),f.before);
}));
test('rejects another source pin and any path outside the exact upstream Cargo.lock',()=>fixture(async f=>{
  const pin=f.pin();pin.source='0'.repeat(40);
  await assert.rejects(readRipgrepDependencyLock(pin,f.bytes()));
  f.spec.path='../Cargo.lock';
  await assert.rejects(f.reviewed(),/Only the upstream lock may change/u);
  assert.equal(await readFile(path.join(f.root,'Cargo.lock'),'utf8'),f.before);
}));
test('refuses aliased files and does not overwrite external edits while restoring',()=>fixture(async f=>{
  const file=path.join(f.root,'Cargo.lock'),alias=path.join(f.root,'external.lock');
  await link(file,alias);
  await assert.rejects(applyRipgrepDependencyLock(f.root,await f.reviewed()),/unaliased regular lock/u);
  assert.equal(await readFile(alias,'utf8'),f.before);
  await rm(alias);
  const applied=await applyRipgrepDependencyLock(f.root,await f.reviewed());
  await writeFile(file,'external edit\n');
  await assert.rejects(applied.restore(),/Dependency lock changed during qualification/u);
  assert.equal(await readFile(file,'utf8'),'external edit\n');
}));
test('the build cache changes with the derived lock, descriptor, source, compiler, target and profile',()=>fixture(async f=>{
  const pin=f.pin(),reviewed=await f.reviewed(),lock=reviewed.metadata;
  const original=ripgrepBuildIdentity(pin,lock,compiler,target);
  const identities=[
    ripgrepBuildIdentity(pin,{...lock,sha256:'0'.repeat(64)},compiler,target),
    ripgrepBuildIdentity(pin,{...lock,descriptorSha256:'0'.repeat(64)},compiler,target),
    ripgrepBuildIdentity({...pin,source:'0'.repeat(40)},lock,compiler,target),
    ripgrepBuildIdentity(pin,lock,compiler+' changed',target),
    ripgrepBuildIdentity(pin,lock,compiler,'aarch64-unknown-linux-musl'),
    ripgrepBuildIdentity({...pin,profile:'release'},lock,compiler,target)];
  assert(identities.every(identity=>identity!==original));
  assert.equal(new Set(identities).size,identities.length);
  assert.throws(()=>ripgrepBuildIdentity({...pin,pcre2:true},lock,compiler,target));
  assert.throws(()=>ripgrepBuildIdentity({...pin,features:['pcre2']},lock,compiler,target));
}));
test('artifact validation rejects old manifests, stale cache identities and inventory-only relabelling',()=>fixture(async f=>{
  const pin=f.pin(),reviewed=await f.reviewed();
  const tool={source,version:pin.version,compiler,target,dependencyLock:reviewed.metadata,
    buildIdentity:ripgrepBuildIdentity(pin,reviewed.metadata,compiler,target)};
  assertRipgrepDependencyProvenance(tool,pin,reviewed);
  assert.throws(()=>assertRipgrepDependencyProvenance({...tool,dependencyLock:undefined},pin,reviewed));
  assert.throws(()=>assertRipgrepDependencyProvenance({...tool,buildIdentity:'0'.repeat(64)},pin,reviewed));
  assert.throws(()=>assertRipgrepDependencyProvenance({...tool,dependencyLock:{...tool.dependencyLock,sha256:'0'.repeat(64)}},pin,reviewed));
  const row={name:'serde_json',version:'1.0.157',ecosystem:'crates.io',bundledTool:'ripgrep'};
  assertRipgrepLockedPackages([row],reviewed.metadata);
  assert.throws(()=>assertRipgrepLockedPackages([{...row,version:'1.0.150'}],reviewed.metadata));
  assert.throws(()=>assertRipgrepLockedPackages([row,row],reviewed.metadata));
  assert.throws(()=>assertRipgrepLockedPackages([],reviewed.metadata));
}));
test('the committed review descriptor has the pinned canonical digest on LF and CRLF checkouts',async()=>{
  const pin=JSON.parse(await readFile(new URL('../bundled-ripgrep.json',import.meta.url),'utf8'));
  const bytes=await readFile(new URL('../patches/ripgrep-cargo-lock.json',import.meta.url),'utf8');
  const a=await readRipgrepDependencyLock(pin,bytes.replaceAll('\r\n','\n'));
  const b=await readRipgrepDependencyLock(pin,bytes.replaceAll('\r\n','\n').replaceAll('\n','\r\n'));
  assert.deepEqual(a.metadata,b.metadata);
});

test('a partial application write leaves the original lock intact and removes its temporary file',t=>fixture(async f=>{
  const originalWrite=filesystem.writeFile;
  t.mock.method(filesystem,'writeFile',async(file,bytes,options)=>{
    if(path.basename(file).startsWith('.devbox-cargo-lock-')) {
      await originalWrite(file,bytes.subarray(0,7),options);
      throw Object.assign(new Error('injected disk full'),{code:'ENOSPC'});
    }
    return originalWrite(file,bytes,options);
  });
  await assert.rejects(applyRipgrepDependencyLock(f.root,await f.reviewed()),/injected disk full/u);
  assert.equal(await readFile(path.join(f.root,'Cargo.lock'),'utf8'),f.before);
  assert.deepEqual(await readdir(f.root),['Cargo.lock']);
}));
test('an atomic restoration failure preserves the complete patched lock and can be retried',t=>fixture(async f=>{
  const applied=await applyRipgrepDependencyLock(f.root,await f.reviewed());
  const renamed=t.mock.method(filesystem,'rename',async()=>{throw new Error('injected replace failure');});
  await assert.rejects(applied.restore(),/injected replace failure/u);
  assert.equal(await readFile(path.join(f.root,'Cargo.lock'),'utf8'),f.after);
  assert.deepEqual(await readdir(f.root),['Cargo.lock']);
  renamed.mock.restore();
  await applied.restore();await applied.restore();
  assert.equal(await readFile(path.join(f.root,'Cargo.lock'),'utf8'),f.before);
}));
