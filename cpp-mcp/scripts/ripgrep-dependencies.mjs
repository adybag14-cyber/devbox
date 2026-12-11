// Build-time dependency remediation. Only the reviewed upstream Cargo.lock changes.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import filesystem,{lstat,readFile,realpath} from 'node:fs/promises';
import path from 'node:path';

export const dependencyHash=bytes=>createHash('sha256').update(bytes).digest('hex');
const lf=bytes=>Buffer.from(bytes).toString('utf8').replaceAll('\r\n','\n');
const descriptorPath='patches/ripgrep-cargo-lock.json';
const hex=/^[a-f0-9]{64}$/u;
export async function readRipgrepDependencyLock(pin,raw) {
  assert.equal(pin.dependencyLock?.descriptor,descriptorPath,'Reviewed lock descriptor is required');
  raw??=await readFile(new URL('../'+descriptorPath,import.meta.url));
  assert(Buffer.byteLength(raw)<=16*1024,'Bounded dependency descriptor');
  const descriptorSha256=dependencyHash(lf(raw));
  assert.equal(descriptorSha256,pin.dependencyLock.descriptorSha256,'Dependency descriptor pin differs');
  const spec=JSON.parse(lf(raw));
  assert.equal(spec.schema,1);assert.equal(spec.scope,'dependency-lock-only');
  assert.equal(spec.upstreamSource,pin.source);assert.equal(spec.upstreamTag,pin.signedTag);
  assert.equal(spec.path,'Cargo.lock','Only the upstream lock may change');
  assert.match(spec.beforeSha256,hex);assert.match(spec.afterSha256,hex);
  assert.equal(spec.afterSha256,pin.dependencyLock.sha256,'Derived dependency lock pin differs');
  assert.equal(spec.update.name,'serde_json');
  for(const version of [spec.update.fromVersion,spec.update.version])assert.match(version,/^\d+\.\d+\.\d+$/u);
  for(const checksum of [spec.update.fromChecksum,spec.update.checksum])assert.match(checksum,hex);
  assert(Array.isArray(spec.advisories)&&spec.advisories.length>0&&spec.advisories.every(id=>/^RUSTSEC-\d{4}-\d{4}$/u.test(id)));
  const metadata={schema:1,scope:spec.scope,upstreamSource:spec.upstreamSource,upstreamTag:spec.upstreamTag,
    path:spec.path,encoding:'utf8-lf',descriptorSha256,beforeSha256:spec.beforeSha256,sha256:spec.afterSha256,
    package:{name:spec.update.name,version:spec.update.version,checksum:spec.update.checksum},
    advisories:spec.advisories};
  return {spec,metadata};
}
export function ripgrepBuildIdentity(pin,dependencyLock,compiler,target) {
  assert(compiler.startsWith('rustc '+pin.rust+' '),'Pinned compiler identity required');
  assert.match(target,/^(?:x86_64|aarch64)-(?:pc-windows-msvc|unknown-linux-musl|apple-darwin)$/u);
  assert.deepEqual(pin.features,[]);assert.equal(pin.pcre2,false);
  return dependencyHash(JSON.stringify({schema:1,source:pin.source,version:pin.version,
    dependencyLock,compiler,target,profile:pin.profile,features:pin.features,pcre2:pin.pcre2,
    remapPathPrefix:'/ripgrep',crtStatic:!target.endsWith('apple-darwin')}));
}
export function assertRipgrepDependencyProvenance(tool,pin,reviewed) {
  assert.equal(tool.source,pin.source);assert.equal(tool.version,pin.version);
  assert.deepEqual(tool.dependencyLock,reviewed.metadata,'Bundled ripgrep dependency provenance differs');
  assert.equal(tool.buildIdentity,ripgrepBuildIdentity(pin,reviewed.metadata,tool.compiler,tool.target),
    'Bundled ripgrep build/cache identity differs');
}
export function assertRipgrepLockedPackages(packages,dependencyLock) {
  assert(Array.isArray(packages),'Resolved bundled dependency inventory required');
  const rows=packages.filter(item=>item.name===dependencyLock.package.name);
  assert.equal(rows.length,1,'Exactly one patched JSON dependency must be linked');
  assert.equal(rows[0].version,dependencyLock.package.version,'Inventory must come from the patched graph');
  assert.equal(rows[0].ecosystem,'crates.io');assert.equal(rows[0].bundledTool,'ripgrep');
}
export async function applyRipgrepDependencyLock(source,reviewed) {
  const {spec,metadata}=reviewed,root=await realpath(source),file=path.join(root,'Cargo.lock');
  const checkFile=async()=>{
    const info=await lstat(file);
    assert(info.isFile()&&!info.isSymbolicLink()&&info.nlink===1&&info.size<512*1024,'Bounded unaliased regular lock required');
    assert.equal(await realpath(file),file,'Lock aliases are refused');
    return info;
  };
  const info=await checkFile();
  const original=await readFile(file),text=lf(original);
  assert.equal(dependencyHash(text),spec.beforeSha256,'Upstream dependency lock changed');
  const block=(version,checksum)=>'[[package]]\nname = "serde_json"\nversion = "'+version+
    '"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "'+checksum+'"';
  const before=block(spec.update.fromVersion,spec.update.fromChecksum),after=block(spec.update.version,spec.update.checksum);
  assert.equal(text.split(before).length,2,'Reviewed JSON dependency must match once');
  const changed=Buffer.from(text.replace(before,()=>after));
  assert.equal(dependencyHash(changed),spec.afterSha256,'Derived dependency lock differs');
  const replace=async(expected,bytes)=>{
    const temporary=path.join(root,'.devbox-cargo-lock-'+randomUUID()+'.tmp');
    try {
      // An interrupted/partial write affects only the private sibling file.
      await filesystem.writeFile(temporary,bytes,{flag:'wx',mode:info.mode&0o777});
      assert.deepEqual(await readFile(temporary),bytes,'Complete replacement lock required');
      await checkFile();
      assert.deepEqual(await readFile(file),expected,'Dependency lock changed during qualification');
      await filesystem.rename(temporary,file);
    } finally {await filesystem.rm(temporary,{force:true});}
  };
  await replace(original,changed);
  let restored=false;
  const restore=async()=>{
    if(restored)return;
    await replace(changed,original);restored=true;
  };
  return {metadata,restore};
}
