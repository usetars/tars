'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- loaded by electron-builder as a hook: CommonJS. */
// electron-builder's afterPack, before the fuses and the signature: the folder a module was compiled in is taken
// out of its binary, and what was packed is read: a private name or
// a path of this machine in it stops the build (scripts/package-text.mjs); then the manifest of what was packed outside
// the archive, and on macOS its hash in Info.plist (scripts/unpacked-manifest.cjs).
const path = require('node:path');
const manifest = require('./unpacked-manifest.cjs');

module.exports = async function afterPack(context) {
  const { checkPackage, stripBuildPaths } = await import('./package-text.mjs');
  const resources = manifest.resourcesDir(context);
  const mac = context.electronPlatformName === 'darwin';
  if (mac) stripBuildPaths(resources);
  await checkPackage(resources, {
    sandbox: context.packager.config.extraMetadata?.tarsSandbox === true,
    also: mac ? [path.join(resources, '..', 'Info.plist')] : [],
  });
  await manifest.afterPack(context);
};
