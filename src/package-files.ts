// What a release package takes from the source tree. Kept apart, with no imports, so that
// scripts/package.mjs can read it without loading the rest of the program.

/**
 * The single files that go into a release package, next to dist/, the libraries and PACKAGE_FOLDERS.
 * The docs are there because System/config.md and the README point to them.
 */
export const PACKAGE_FILES = ["package.json", "package-lock.json", "LICENSE", "README.md", "uninstall.ps1", "docs/PLUGINS.md", "docs/INSTALL-WINDOWS.md"];

/** Folders that go into a release package whole. */
export const PACKAGE_FOLDERS = ["examples"];
