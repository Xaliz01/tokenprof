'use strict';

const path = require('node:path');
const { resolveWorkspaceRoot } = require('../lib/workspace');
const { importUsageCsv } = require('../lib/usage');

async function usageCommand(args) {
  const action = args._[0];
  const file = args._[1];
  if (action !== 'import' || !file) {
    throw new Error('Usage: tokenprof usage import <file.csv> [--exclude-model <pattern>]');
  }
  const workspaceRoot = resolveWorkspaceRoot({ cwd: args.cwd, root: args.root });
  const csvPath = path.resolve(args.cwd || process.cwd(), file);
  const result = importUsageCsv(workspaceRoot, csvPath, { excludeModels: args.excludeModels || [] });
  process.stdout.write(
    `Imported ${result.imported} usage row${result.imported === 1 ? '' : 's'} into .tokenprof/usage.jsonl` +
      (result.skipped ? ` (${result.skipped} already stored)` : '') +
      '.\n'
  );
}

module.exports = { usageCommand };
