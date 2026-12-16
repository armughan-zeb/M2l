'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Keep only the selected config/work paths and public worker ID. Neither
// the systemd unit nor this file needs a copy of the worker's credentials.
function restore(file, env = process.env, argv = process.argv.slice(2)) {
  if (!file || !fs.existsSync(file) || !['start', 'status'].includes(argv[0])) return;
  const pin = JSON.parse(fs.readFileSync(file, 'utf8'));
  const explicit = env.MUSE_CONFIG_FILE || env.MUSE_WORKER_DIR || argv.some(a => /^--worker-dir(?:=|$)/.test(a));
  if (!pin.agentId || !path.isAbsolute(pin.configFile) || !path.isAbsolute(pin.workDir)) {
    throw new Error('Invalid daemon identity record. Check the persistent worker configuration.');
  }
  if (!explicit) {
    env.MUSE_CONFIG_FILE = pin.configFile;
    env.MUSE_WORK_DIR ||= pin.workDir;
    if (pin.driveFile) env.MUSE_DRIVE_FILE ||= pin.driveFile;
    if (pin.bridgeRoot) env.MUSE_BRIDGE_ROOT ||= pin.bridgeRoot;
  }
  return pin.agentId;
}

function remember(file, config, saved, bridgeRoot, env = process.env) {
  if (!file || !saved.agentId) return;
  const record = { agentId: saved.agentId, configFile: config.CONFIG_FILE,
    workDir: config.WORK_ROOT, driveFile: env.MUSE_DRIVE_FILE ? path.resolve(env.MUSE_DRIVE_FILE) : '',
    bridgeRoot };
  config.writeJsonAtomic(file, record, { mode: 0o600 });
}

// Sheet leases use the CMS display name. Refresh only after a
// successful authenticated heartbeat for the same durable identity.
// An active lease continues using its original name until settlement.
function syncWorkerName(config, saved, response, busy) {
  if (busy || !saved.agentId || response?.agentId !== saved.agentId) return false;
  const agentName = typeof response.agentName === 'string' ? response.agentName.trim() : '';
  if (!agentName || agentName === saved.agentName || /[\r\n]/.test(agentName)) return false;
  if (config.loadConfig().agentId !== saved.agentId) return false;
  config.saveConfig({ agentName });
  saved.agentName = agentName;
  return true;
}

module.exports = { restore, remember, syncWorkerName };
