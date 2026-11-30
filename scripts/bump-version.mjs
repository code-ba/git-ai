import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import semver from 'semver';
import { latestPublished, needsPublish, readPackages, repoPath } from './release-packages.mjs';

const independent = new Set(['cli', 'husky-commit']);
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const main = async () => {
  const staged = execFileSync('git', ['diff', '--cached', '--name-only', '-z', '--no-renames'], {
    cwd: repoPath,
    encoding: 'utf8',
  }).split('\0');
  const packages = readPackages().map((pkg) => {
    const prefix = `packages/${pkg.dir}/`;
    const files = staged.filter((file) => file.startsWith(prefix));
    return {
      ...pkg,
      changed: files.length > 0,
      codeChanged: files.some((file) => file !== `${prefix}package.json`),
      original: JSON.stringify(pkg.manifest),
    };
  });
  const group = packages.filter(({ dir }) => !independent.has(dir));
  const published = new Map();
  const query = ({ manifest }) => {
    if (!published.has(manifest.name)) {
      published.set(manifest.name, latestPublished(manifest));
    }
    return published.get(manifest.name);
  };

  const changedGroup = group.filter(({ changed }) => changed);
  const majorBumps = await Promise.all(
    changedGroup.map(async (pkg) => {
      const online = await query(pkg);
      return online !== null && semver.major(pkg.manifest.version) > semver.major(online);
    })
  );

  if (majorBumps.some(Boolean)) {
    const onlineVersions = await Promise.all(group.map(query));
    const targetMajor = Math.max(
      ...group.map(({ manifest }) => semver.major(manifest.version)),
      ...onlineVersions.filter(Boolean).map((version) => semver.major(version))
    );
    const targets = new Set(group.map(({ manifest }) => manifest.name));

    for (const pkg of packages) {
      if (pkg.dir === 'husky-commit') continue;
      const { manifest } = pkg;
      if (pkg.dir !== 'cli' && semver.major(manifest.version) < targetMajor) {
        manifest.version = `${targetMajor}.0.0`;
        pkg.codeChanged = true;
      }
      for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
        if (
          targets.has(name) &&
          range.startsWith('^') &&
          semver.major(range.slice(1)) < targetMajor
        ) {
          manifest.dependencies[name] = `^${targetMajor}.0.0`;
          pkg.codeChanged = true;
        }
      }
    }
  }

  for (const pkg of packages.filter(({ codeChanged }) => codeChanged)) {
    const online = await query(pkg);
    if (!needsPublish(pkg.manifest.version, online)) {
      pkg.manifest.version = semver.inc(online, 'patch');
    }
  }

  const rootFile = new URL('../package.json', import.meta.url);
  const lockFile = new URL('../package-lock.json', import.meta.url);
  const root = JSON.parse(readFileSync(rootFile, 'utf8'));
  const lock = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, 'utf8')) : null;
  let lockChanged = false;

  for (const { dir, file, manifest, original } of packages) {
    if (JSON.stringify(manifest) === original) continue;
    writeJson(file, manifest);
    const entry = lock?.packages?.[`packages/${dir}`];
    if (entry) {
      entry.version = manifest.version;
      if (manifest.dependencies) entry.dependencies = manifest.dependencies;
      lockChanged = true;
    }
    console.log(`${manifest.name}: ${JSON.parse(original).version} -> ${manifest.version}`);
  }

  const highest = semver.rsort(group.map(({ manifest }) => manifest.version))[0];
  if (highest && root.version !== highest) {
    root.version = highest;
    writeJson(rootFile, root);
    if (lock) {
      lock.version = highest;
      if (lock.packages?.['']) lock.packages[''].version = highest;
      lockChanged = true;
    }
  }
  if (lockChanged) writeJson(lockFile, lock);
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
