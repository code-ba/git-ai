import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import semver from 'semver';

export const repoPath = fileURLToPath(new URL('..', import.meta.url));
const defaultRegistry = 'https://registry.npmjs.org/';

export const readPackages = () =>
  readdirSync(new URL('../packages/', import.meta.url), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name: dir }) => {
      const file = new URL(`../packages/${dir}/package.json`, import.meta.url);
      return { dir, file, manifest: JSON.parse(readFileSync(file, 'utf8')) };
    })
    .filter(({ manifest }) => !manifest.private);

export const registryFor = ({ publishConfig }) =>
  (publishConfig?.registry ?? defaultRegistry).replace(/\/?$/, '/');

export const latestPublished = async (manifest) => {
  const response = await fetch(new URL(encodeURIComponent(manifest.name), registryFor(manifest)), {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`${manifest.name}: npm registry returned HTTP ${response.status}`);
  }
  const { versions } = await response.json();
  return semver.rsort(Object.keys(versions))[0] ?? null;
};

export const needsPublish = (version, published) =>
  published === null || semver.gt(version, published);
