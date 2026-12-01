#!/usr/bin/env node
// The merged tree (desktop + i18n typings + server + mobile) exceeds a single tsc program's
// default heap, and even 12GB, on GitHub-hosted runners. Typecheck each area as its own program
// so each stays within a modest heap. The union of these includes is the root tsconfig.
import { spawnSync } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const tsc = join(root, 'node_modules/typescript/bin/tsc');
const groups = [
  { name: 'protocol', include: ['packages/protocol/**/*.ts'] },
  { name: 'i18n', include: ['packages/i18n/**/*.ts'] },
  { name: 'server', include: ['apps/server/**/*.ts'] },
  // Mobile imports the desktop client, so they share one program.
  {
    name: 'apps',
    include: [
      'apps/desktop/**/*.ts',
      'apps/desktop/**/*.tsx',
      'apps/mobile/**/*.ts',
      'apps/mobile/**/*.tsx',
      'playwright.config.ts',
    ],
  },
];

const written = [];
const cleanup = () => {
  for (const file of written) {
    try {
      unlinkSync(file);
    } catch {
      // The process is exiting; leftover files can be deleted by hand.
    }
  }
};
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

for (const group of groups) {
  const cfg = join(root, `tsconfig.typecheck-${group.name}.json`);
  writeFileSync(
    cfg,
    `${JSON.stringify({ extends: './tsconfig.json', include: group.include }, null, 2)}\n`,
  );
  written.push(cfg);
  console.log(`typecheck ${group.name}`);
  const result = spawnSync(
    process.execPath,
    ['--max-old-space-size=8192', tsc, '--noEmit', '-p', cfg],
    { cwd: root, stdio: 'inherit' },
  );
  if (result.status !== 0) process.exit(result.status ?? 1);
}
