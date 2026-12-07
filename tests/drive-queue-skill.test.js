'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');

test('drive-queue-production skill is bundled and indexed in SKILL.md and README.md', () => {
  const driveSkillPath = path.join(repoRoot, 'drive-queue-production', 'SKILL.md');
  assert.equal(fs.existsSync(driveSkillPath), true, 'Missing drive-queue-production/SKILL.md');

  const skillText = fs.readFileSync(driveSkillPath, 'utf8');
  assert.match(skillText, /Titles & Production Queue/);
  assert.match(skillText, /<TaskID>_video\.mp4/);
  assert.match(skillText, /Videos\//);
  assert.match(skillText, /Zero-Duplication/i);
  assert.match(skillText, /VIDZEO_SKIP_THUMBNAILS=1/);
  assert.match(skillText, /COMPLETED/);
  assert.match(skillText, /IN_PROGRESS/);
  assert.match(skillText, /UNCOMPLETED/);
  assert.match(skillText, /PICK_NEXT/);
  assert.match(skillText, /RETRY_UNCOMPLETED/);
  assert.match(skillText, /SKIP_PUBLISHED/);
  assert.match(skillText, /YouTube URL/);

  const rootSkill = fs.readFileSync(path.join(repoRoot, 'SKILL.md'), 'utf8');
  assert.match(rootSkill, /drive-queue-production\/SKILL\.md/);

  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');
  assert.match(readme, /drive-queue-production\/SKILL\.md/);
});
