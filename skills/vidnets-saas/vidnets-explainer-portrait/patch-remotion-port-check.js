/**
 * VM workaround for Remotion 4.0.246 port check.
 *
 * On this VM, connecting to 0.0.0.0 or :: as a client always succeeds,
 * so Remotion's getHostsToTry (which includes '::' and '0.0.0.0') marks
 * every port 3000-3100 as busy and render/still fails with
 * "No available ports found". Loopback connects behave correctly here
 * (free ports refuse), so this patch limits the check to loopbacks.
 *
 * Run after every `npm install` in vidnets-explainer, since npm install
 * replaces node_modules:
 *   node ../scripts/patch-remotion-port-check.js
 */
const fs = require('fs');
const path = require('path');

const targets = [
  path.join(__dirname, '..', 'vidnets-explainer', 'node_modules', '@remotion', 'renderer', 'dist', 'port-config.js'),
];

const oldBlock = `const getHostsToTry = (flattened) => {
    return [
        (0, exports.hasIPv6LoopbackAddress)(flattened) ? '::1' : null,
        (0, exports.hasIpv4LoopbackAddress)(flattened) ? '127.0.0.1' : null,
        (0, exports.isIpV6Supported)(flattened) ? '::' : null,
        '0.0.0.0',
    ].filter(truthy_1.truthy);
};`;

const newBlock = `const getHostsToTry = (flattened) => {
    // Patched for this VM: connecting to '::' or '0.0.0.0' always succeeds
    // here, so the stock list marks every port busy. Loopbacks only.
    return [
        (0, exports.hasIPv6LoopbackAddress)(flattened) ? '::1' : null,
        (0, exports.hasIpv4LoopbackAddress)(flattened) ? '127.0.0.1' : null,
    ].filter(truthy_1.truthy);
};`;

for (const file of targets) {
  const src = fs.readFileSync(file, 'utf8');
  if (src.includes(newBlock)) {
    console.log('already patched: ' + file);
    continue;
  }
  if (!src.includes(oldBlock)) {
    throw new Error('port-config.js pattern not found, refusing to patch: ' + file);
  }
  fs.writeFileSync(file, src.replace(oldBlock, newBlock));
  console.log('patched: ' + file);
}
