'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { tokenprofDir } = require('./workspace');
const { setPricingOverrides } = require('./pricing');

function configPath(workspaceRoot) {
  return path.join(tokenprofDir(workspaceRoot), 'config.json');
}

function readConfig(workspaceRoot) {
  const file = configPath(workspaceRoot);
  if (!workspaceRoot || !fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function applyWorkspaceConfig(workspaceRoot, args = {}) {
  const config = readConfig(workspaceRoot);
  if (config.redact === true && args.redact !== true) {
    args.redact = true;
  }
  if (config.pricing && typeof config.pricing === 'object') {
    setPricingOverrides(config.pricing);
  }
  return config;
}

module.exports = {
  configPath,
  readConfig,
  applyWorkspaceConfig,
};
