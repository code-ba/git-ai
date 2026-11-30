import { execFileSync } from 'node:child_process';
import {
  latestPublished,
  needsPublish,
  readPackages,
  registryFor,
  repoPath,
} from './release-packages.mjs';

const npm = (...args) =>
  execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd: repoPath,
    stdio: 'inherit',
  });

const main = async () => {
  const packages = readPackages();
  const published = await Promise.all(packages.map(({ manifest }) => latestPublished(manifest)));
  const pending = new Map();

  for (const [index, { manifest }] of packages.entries()) {
    const online = published[index];
    const publish = needsPublish(manifest.version, online);
    console.log(
      `${manifest.name}: local ${manifest.version}, npm ${online ?? 'unpublished'}, ${
        publish ? 'publish' : 'skip'
      }`
    );
    if (publish) pending.set(manifest.name, manifest);
  }
  if (pending.size === 0) return;

  npm('run', 'build');
  while (pending.size > 0) {
    const ready = [...pending.values()].filter(({ dependencies }) =>
      Object.keys(dependencies ?? {}).every((name) => !pending.has(name))
    );
    if (ready.length === 0)
      throw new Error('Circular dependencies among packages pending publication');

    for (const manifest of ready) {
      npm('publish', '--workspace', manifest.name, '--registry', registryFor(manifest));
      pending.delete(manifest.name);
    }
  }
};

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
