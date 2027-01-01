import fs from 'node:fs/promises';

export const AXLE_REQUIRE_PRE_MIGRATION_CAPTURE_ENV = 'AXLE_REQUIRE_PRE_MIGRATION_CAPTURE';

const TRUTHY_VALUES = new Set(['1', 'true', 'yes']);

export async function pinIncludeAliasIdentity({
  sourcePath,
  canonicalPath,
  linkStat,
  stat,
  captureError,
}) {
  if (!stat.isFile()) {
    throw captureError(sourcePath, 'include alias cannot be represented in this archive');
  }
  let targetStat;
  try {
    targetStat = await fs.lstat(canonicalPath, { bigint: true });
    const currentRealPath = await fs.realpath(sourcePath);
    if (
      !targetStat.isFile() ||
      targetStat.dev !== stat.dev ||
      targetStat.ino !== stat.ino ||
      currentRealPath !== canonicalPath
    ) {
      throw captureError(sourcePath, 'include alias changed during capture');
    }
  } catch (error) {
    if (error?.name === 'BackupConfigCaptureError') throw error;
    throw captureError(sourcePath, 'include alias changed during capture', error);
  }
  const pinnedDev = stat.dev;
  const pinnedIno = stat.ino;
  const pinnedLinkDev = linkStat.dev;
  const pinnedLinkIno = linkStat.ino;
  const pinnedLinkCtimeMs = linkStat.ctimeMs;

  return async function assertIncludeAlias() {
    try {
      const currentLink = await fs.lstat(sourcePath, { bigint: true });
      if (
        currentLink.dev !== pinnedLinkDev ||
        currentLink.ino !== pinnedLinkIno ||
        currentLink.ctimeMs !== pinnedLinkCtimeMs
      ) {
        throw captureError(sourcePath, 'include alias changed during capture');
      }
      if ((await fs.realpath(sourcePath)) !== canonicalPath) {
        throw captureError(sourcePath, 'include alias changed during capture');
      }
      const currentTarget = await fs.lstat(canonicalPath, { bigint: true });
      if (
        !currentTarget.isFile() ||
        currentTarget.dev !== pinnedDev ||
        currentTarget.ino !== pinnedIno
      ) {
        throw captureError(sourcePath, 'include alias changed during capture');
      }
    } catch (error) {
      if (error?.name === 'BackupConfigCaptureError') throw error;
      throw captureError(sourcePath, 'include alias changed during capture', error);
    }
  };
}

export async function assertObservedSymlinkContentPath(pathname, entry) {
  if (entry?.kind !== 'symlink' || !entry.contentPath) return;
  let currentRealPath;
  try {
    currentRealPath = await fs.realpath(pathname);
  } catch {
    throw new Error(`Original update resource link target changed during capture: ${pathname}`);
  }
  if (currentRealPath !== entry.contentPath) {
    throw new Error(`Original update resource link target changed during capture: ${pathname}`);
  }
}

export function shouldRequirePreMigrationCapture(env) {
  const raw = env?.[AXLE_REQUIRE_PRE_MIGRATION_CAPTURE_ENV];
  if (typeof raw !== 'string') return false;
  return TRUTHY_VALUES.has(raw.trim().toLowerCase());
}

export function formatRequiredCaptureRefusalMessage(formattedError) {
  return `Pre-migration original state capture failed: ${formattedError}. State repair has not started. Verify a state-volume snapshot exists (sidecar backups do not include agent SQLite databases), resolve the capture failure (for example a concurrent projected ConfigMap mount rotation or unreadable include path), and retry; do not relax file identity checks.`;
}
