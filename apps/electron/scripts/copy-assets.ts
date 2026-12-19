/**
 * Cross-platform asset copy script.
 *
 * Copies the resources/ directory to dist/resources/.
 * All bundled assets (docs, themes, permissions, tool-icons) now live in resources/
 * which electron-builder handles natively via directories.buildResources.
 *
 * At Electron startup, setBundledAssetsRoot(__dirname) is called, and then
 * getBundledAssetsDir('docs') resolves to <__dirname>/resources/docs/, etc.
 *
 * Run: bun scripts/copy-assets.ts
 */

import { cpSync, copyFileSync, existsSync, rmSync } from 'fs';
import { join } from 'path';

// Copy all resources (icons, themes, docs, permissions, tool-icons, etc.)
cpSync('resources', 'dist/resources', { recursive: true });

// Git installer and platform uv/mineru binaries are shipped once via
// extraResources. Leaving the dist/resources copies in place doubled ~80 MB
// of poorly compressible payload in the Windows installer.
for (const duplicate of [
  join('dist', 'resources', 'installers'),
  join('dist', 'resources', 'bin', 'win32-x64'),
  join('dist', 'resources', 'bin', 'darwin-arm64'),
  join('dist', 'resources', 'bin', 'darwin-x64'),
  join('dist', 'resources', 'bin', 'linux-x64'),
]) {
  if (existsSync(duplicate)) {
    rmSync(duplicate, { recursive: true, force: true });
  }
}

console.log('✓ Copied resources/ → dist/resources/');

// Ship Agent Pi's built-in business workflow skills. User global, workspace,
// and project skills still override these bundled defaults at runtime.
const bundledSkillsSrc = join('..', '..', '.agents', 'skills');
const bundledSkillsDest = join('dist', 'resources', 'skills');
rmSync(bundledSkillsDest, { recursive: true, force: true });
cpSync(bundledSkillsSrc, bundledSkillsDest, { recursive: true });
console.log('✓ Copied .agents/skills/ → dist/resources/skills/');

// Copy PowerShell parser script (for Windows command validation in Explore mode)
// Source: packages/shared/src/agent/powershell-parser.ps1
// Destination: dist/resources/powershell-parser.ps1
const psParserSrc = join('..', '..', 'packages', 'shared', 'src', 'agent', 'powershell-parser.ps1');
const psParserDest = join('dist', 'resources', 'powershell-parser.ps1');
try {
  copyFileSync(psParserSrc, psParserDest);
  console.log('✓ Copied powershell-parser.ps1 → dist/resources/');
} catch (err) {
  // Only warn - PowerShell validation is optional on non-Windows platforms
  console.log('⚠ powershell-parser.ps1 copy skipped (not critical on non-Windows)');
}
