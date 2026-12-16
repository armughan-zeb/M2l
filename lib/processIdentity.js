'use strict';

const fs = require('fs');

// PID numbers can survive in a checkpoint long after Linux reuses them.
// Boot ID plus /proc stat field 22 identifies the actual process lifetime.
function identity(pid, read = file => fs.readFileSync(file, 'utf8')) {
  try {
    const boot = read('/proc/sys/kernel/random/boot_id').trim();
    const stat = read(`/proc/${pid}/stat`);
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (fields[0] === 'Z' || fields[0] === 'X') return 'dead';
    return boot && /^\d+$/.test(fields[19]) ? `${boot}:${fields[19]}` : '';
  } catch { return ''; }
}

function alive(pid, marker, probe = identity) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  const actual = probe(pid);
  if (actual === 'dead') return false;
  if (marker?.executorIdentity && actual) return marker.executorIdentity === actual;
  // Legacy markers have only a wall time. A process that appeared after
  // that marker cannot be its owner. Fail conservatively without procfs.
  if (!marker?.executorIdentity && actual && marker?.startedAt) {
    try {
      const birth = fs.statSync(`/proc/${pid}`).ctimeMs;
      if (birth > Date.parse(marker.startedAt) + 5000 &&
          !/\bnode(js)?\b/.test(fs.readFileSync(`/proc/${pid}/comm`, 'utf8'))) return false;
    } catch { /* keep the live owner */ }
  }
  return true;
}

module.exports = { identity, alive };
