import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectContinuity } from '../runtime/continuity.ts';
import type { CompactionLifecycleState } from '../runtime/continuity.ts';

test('continuity projects the current compaction lifecycle', () => {
  const view = projectContinuity({ compactionId: 'compact:mid', status: 'complete', startSeq: 4, startedAt: 4000, endSeq: 5, endedAt: 5000 });
  assert.equal(view.lifecycle.latest?.status, 'complete');
  const failed: CompactionLifecycleState = { compactionId: 'compact:failed', status: 'failed', startSeq: 1, startedAt: 1000, endSeq: 2, endedAt: 2000 };
  assert.equal(projectContinuity(failed).lifecycle.latest?.status, 'failed');
  assert.equal(projectContinuity().lifecycle.latest, undefined);
});
