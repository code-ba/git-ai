import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'fs';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import axios from 'axios';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const repoPath = path.resolve(__dirname, '..');
const packagesDir = path.join(repoPath, 'packages');
const lockPath = path.join(repoPath, 'package-lock.json');

const registries = ['https://registry.npmjs.org', 'https://registry.npmmirror.com'];

const bumpPatchVersion = (version) => {
  const parts = version.split('.').map((num) => parseInt(num, 10));
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`无法解析版本号: ${version}`);
  }
  parts[2] += 1;
  return parts.join('.');
};

// 解析 major：兼容 "^2.0.0" 范围串与 "2.0.0" 纯版本号
const majorOf = (version) =>
  parseInt(
    String(version)
      .replace(/^[^\d]*/, '')
      .split('.')[0],
    10
  ) || 0;

// 不参与 major 联动的包（零依赖、独立演进）
const SYNC_EXCLUDED = new Set(['@git-ai/husky-commit']);

const fetchPublishedVersions = async (registry, name) => {
  try {
    const { data } = await axios.get(`${registry}/${encodeURIComponent(name)}`);
    return data && data.versions ? Object.keys(data.versions) : [];
  } catch (error) {
    if (error.response && error.response.status === 404) return [];
    throw error;
  }
};

const isVersionPublished = async (name, version) => {
  let lastError;
  for (const registry of registries) {
    try {
      const versions = await fetchPublishedVersions(registry, name);
      return versions.includes(version);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

// 取包在线上的全部已发布版本（任一 registry 成功即返回）
const fetchVersions = async (name) => {
  let lastError;
  for (const registry of registries) {
    try {
      return await fetchPublishedVersions(registry, name);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};

const updatePackageJson = (pkgPath, pkg, nextVersion) => {
  pkg.version = nextVersion;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
};

// 读包并缓存（联动阶段多轮读写同一批文件，避免读改写不一致）
const readPackage = (dir) => {
  const pkgPath = path.join(packagesDir, dir, 'package.json');
  return { pkgPath, pkg: JSON.parse(readFileSync(pkgPath, 'utf8')) };
};

// 把依赖方对 targetName 的依赖范围同步到 ^newMajor.0.0，并把依赖方自身版本推进到 newMajor.0.0；
// 幂等：范围已是目标 major 且版本已对齐时返回 false（无改动）
const syncDependentToMajor = async (dir, targetName, newMajor) => {
  const { pkgPath, pkg } = readPackage(dir);
  if (SYNC_EXCLUDED.has(pkg.name)) return false;
  const range = pkg.dependencies && pkg.dependencies[targetName];
  if (!range || !String(range).startsWith('^')) return false;
  if (majorOf(range) === newMajor && majorOf(pkg.version) === newMajor) return false;
  const newRange = `^${newMajor}.0.0`;
  pkg.dependencies[targetName] = newRange;
  let nextVersion = `${newMajor}.0.0`;
  if (await isVersionPublished(pkg.name, nextVersion)) {
    nextVersion = bumpPatchVersion(nextVersion);
  }
  updatePackageJson(pkgPath, pkg, nextVersion);
  updateLockFile(dir, nextVersion);
  console.log(`${pkg.name} 依赖 ${targetName} 升级至 ${newRange}，版本同步至 ${nextVersion}`);
  return true;
};

// 阶段一：检测本次提交中 major 跳变的包，向依赖方传播版本同步
const syncMajorBumps = async (packageDirs, stagedFiles) => {
  for (const dir of packageDirs) {
    const { pkg } = readPackage(dir);
    if (pkg.private) continue;
    if (SYNC_EXCLUDED.has(pkg.name)) continue;
    const changed = stagedFiles.some((file) => file.startsWith(`packages/${dir}/`));
    if (!changed) continue;
    const versions = await fetchVersions(pkg.name);
    const maxPublishedMajor = Math.max(0, ...versions.map(majorOf));
    const currentMajor = majorOf(pkg.version);
    if (currentMajor <= maxPublishedMajor) continue;
    console.log(
      `检测到 ${pkg.name} 升级大版本 ${pkg.version}（线上最高 ${maxPublishedMajor}.x），开始联动同步依赖方`
    );
    // 向所有依赖此包的包传播
    for (const depDir of packageDirs) {
      await syncDependentToMajor(depDir, pkg.name, currentMajor);
    }
  }
};

const updateLockFile = (dir, nextVersion) => {
  if (!existsSync(lockPath)) return;
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const entry = lock.packages && lock.packages[`packages/${dir}`];
  if (entry) {
    entry.version = nextVersion;
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  }
};

const listPackageDirs = () =>
  existsSync(packagesDir)
    ? readdirSync(packagesDir).filter((dir) => statSync(path.join(packagesDir, dir)).isDirectory())
    : [];

// 采集本次 commit 暂存区文件快照（posix 路径），在改写任何 package.json 之前调用，避免自污染
const listStagedFiles = () =>
  execSync('git diff --cached --name-only', { encoding: 'utf8' }).split('\n').filter(Boolean);

// 包代码变更判定：包目录下有暂存文件，且不能只有 package.json
// （仅改 package.json 元信息不算代码变动，不触发版本递增；version 字段的手动改动走线上占用判定，语义不受影响）
const hasCodeChange = (dir, stagedFiles) => {
  const prefix = `packages/${dir}/`;
  const files = stagedFiles.filter((file) => file.startsWith(prefix));
  return files.length > 0 && !(files.length === 1 && files[0] === `${prefix}package.json`);
};

// 根 package.json 版本对齐：与 clean/core/gpg/shared 四包的最高版本一致
// （cli 走独立 2.x 轨道、husky-commit 零依赖独立演进，均不参与根版本对齐）
const ALIGN_PACKAGES = ['clean', 'core', 'gpg', 'shared'];

const compareVersions = (a, b) => {
  const pa = String(a)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = String(b)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

const syncRootVersion = (packageDirs) => {
  const versions = ALIGN_PACKAGES.filter((dir) => packageDirs.includes(dir)).map((dir) => {
    const pkg = JSON.parse(readFileSync(path.join(packagesDir, dir, 'package.json'), 'utf8'));
    return pkg.version;
  });
  if (versions.length === 0) return;
  const highest = versions.reduce((max, v) => (compareVersions(v, max) > 0 ? v : max));
  const rootPath = path.join(repoPath, 'package.json');
  const rootPkg = JSON.parse(readFileSync(rootPath, 'utf8'));
  if (compareVersions(rootPkg.version, highest) === 0) {
    console.log(`git-ai 根版本 ${rootPkg.version} 已与四包最高版本一致，无需更新`);
    return;
  }
  rootPkg.version = highest;
  writeFileSync(rootPath, `${JSON.stringify(rootPkg, null, 2)}\n`);
  console.log(`git-ai 根版本号已对齐至 ${highest}（clean/core/gpg/shared 最高版本）`);
};

const main = async () => {
  const stagedFiles = listStagedFiles();
  const packageDirs = listPackageDirs();
  // 阶段一：major 升级联动（检测到某包跳 major 时同步所有依赖方的范围与版本）
  await syncMajorBumps(packageDirs, stagedFiles);
  // 阶段二：常规 patch 递增（重新采集暂存快照不受影响，package.json 改写不改变暂存区）
  for (const dir of packageDirs) {
    const pkgPath = path.join(packagesDir, dir, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (pkg.private) continue;
    // 只处理本次提交有代码变动的包；共享文件（根 tsconfig/scripts 等）不算；
    // 仅 package.json 元信息变动（description/依赖范围等）也不算，避免发布零代码变化的版本
    const changed = hasCodeChange(dir, stagedFiles);
    if (!changed) {
      console.log(`${pkg.name} 代码无变动，跳过`);
      continue;
    }
    const published = await isVersionPublished(pkg.name, pkg.version);
    if (!published) {
      console.log(`${pkg.name} 线上不存在版本 ${pkg.version}，无需递增`);
      continue;
    }
    const nextVersion = bumpPatchVersion(pkg.version);
    updatePackageJson(pkgPath, pkg, nextVersion);
    updateLockFile(dir, nextVersion);
    console.log(`${pkg.name} 版本号已自动递增至 ${nextVersion}`);
  }
  // 阶段三：根 package.json 版本对齐——取 clean/core/gpg/shared 四包当前版本的最高值
  // （private 根包不发布，版本号仅作 monorepo 整体进度标识）
  syncRootVersion(packageDirs);
};

main().catch((error) => {
  console.error(error.message || error);
  process.exit(1);
});
