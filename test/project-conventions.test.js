'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempWorkspace, rmTemp, writeSessions, sampleSessionEvents, sampleSessionB } = require('./helpers');
const { discoverProjectConventions } = require('../src/lib/project-conventions');

function writeProject(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
}

function remapSessions(events, mapCommand, mapPath) {
  return events.map((event) => ({
    ...event,
    command: event.command && mapCommand ? mapCommand(event.command) : event.command,
    path: event.path && mapPath ? mapPath(event.path) : event.path,
  }));
}

describe('project conventions used by audit', () => {
  let nodeDir;
  let pyDir;

  beforeEach(() => {
    nodeDir = makeTempWorkspace('tokenprof-node-conventions-');
    pyDir = makeTempWorkspace('tokenprof-py-conventions-');

    writeProject(nodeDir, {
      'package.json': JSON.stringify(
        {
          name: 'demo-app',
          packageManager: 'pnpm@9.0.0',
          scripts: {
            test: 'jest',
            'lint:eslint': 'eslint .',
            'lint:prettier': 'prettier --check .',
          },
        },
        null,
        2
      ),
      'pnpm-lock.yaml': 'lockfileVersion: 9\n',
      '.cursor/rules/existing.mdc': '---\nalwaysApply: true\n---\nKeep PRs small.\n',
    });
    writeSessions(
      nodeDir,
      remapSessions(
        [...sampleSessionEvents(), ...sampleSessionB()],
        (cmd) => (cmd === 'npm test -- packages/acme-core' ? 'pnpm test' : cmd)
      )
    );

    writeProject(pyDir, {
      'pyproject.toml': '[project]\nname = "demo-api"\n[tool.pytest.ini_options]\naddopts = "-q"\n',
      'requirements.txt': 'pytest\nruff\n',
    });
    writeSessions(
      pyDir,
      remapSessions(
        [...sampleSessionEvents(), ...sampleSessionB()],
        (cmd) => (cmd === 'npm test -- packages/acme-core' ? 'pytest -vv' : cmd),
        (p) => p.replace('packages/acme-core', 'src/api')
      )
    );
  });

  afterEach(() => {
    rmTemp(nodeDir);
    rmTemp(pyDir);
  });

  it('discovers different conventions for different stacks', () => {
    const node = discoverProjectConventions(nodeDir);
    const py = discoverProjectConventions(pyDir);

    assert.equal(node.package_manager, 'pnpm');
    assert.ok(node.commands.some((c) => c.invoke === 'pnpm test' && c.runs === 'jest'));
    assert.ok(node.commands.some((c) => c.invoke === 'pnpm run lint:eslint'));
    assert.ok(node.commands.some((c) => c.invoke === 'pnpm run lint:prettier'));
    assert.ok(
      node.existing_agent_files.some((file) => file.path === '.cursor/rules/existing.mdc')
    );
    assert.ok(node.quiet_hints.some((h) => /Jest/.test(h)));

    assert.equal(py.package_manager, null);
    assert.ok(py.commands.some((c) => c.invoke === 'pytest'));
    assert.ok(py.commands.some((c) => c.invoke === 'ruff check'));
    assert.ok(py.quiet_hints.some((h) => /pytest/.test(h)));
    assert.ok(!py.commands.some((c) => /jest|pnpm/.test(`${c.invoke} ${c.runs}`)));
  });
});
