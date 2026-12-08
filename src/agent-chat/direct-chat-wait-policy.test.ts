import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_REPLY_CEILING_MS, DEFAULT_REPLY_IDLE_TIMEOUT_MS, DIRECT_CHAT_SUBMISSION_LEASE_MS, ReplyWaitWatch,
  resolveReplyWaitPolicy, SESSION_READY_TIMEOUT_MS, transcriptFingerprint,
} from './direct-chat-wait-policy';

const minute = 60_000;

describe('reply wait policy', () => {
  test('defaults to 5 minute idle and 60 minute ceiling, overridable by option or env', () => {
    expect(resolveReplyWaitPolicy(undefined, {})).toEqual({ idleTimeoutMs: DEFAULT_REPLY_IDLE_TIMEOUT_MS, maxTurnMs: DEFAULT_REPLY_CEILING_MS });
    expect(resolveReplyWaitPolicy(undefined, { DIRECT_CHAT_IDLE_TIMEOUT_MS: '1000', DIRECT_CHAT_MAX_TURN_MS: '5000' }))
      .toEqual({ idleTimeoutMs: 1000, maxTurnMs: 5000 });
    expect(resolveReplyWaitPolicy({ timeoutMs: 50, maxTurnMs: 80 }, {})).toEqual({ idleTimeoutMs: 50, maxTurnMs: 80 });
    expect(resolveReplyWaitPolicy({ idleTimeoutMs: 90 }, { DIRECT_CHAT_MAX_TURN_MS: '10' }).maxTurnMs).toBe(90);
  });

  test('the submission lease covers readiness plus the full ceiling', () => {
    expect(DIRECT_CHAT_SUBMISSION_LEASE_MS).toBeGreaterThanOrEqual(SESSION_READY_TIMEOUT_MS + DEFAULT_REPLY_CEILING_MS);
  });

  test('a turn emitting past 5 minutes stays alive on a simulated clock; silence expires at the idle window', () => {
    let now = 0;
    const watch = new ReplyWaitWatch({ idleTimeoutMs: 5 * minute, maxTurnMs: 60 * minute }, () => now);
    for (let i = 1; i <= 20; i += 1) {
      now += 2 * minute;
      watch.observe(`activity-${i}`);
      expect(watch.expired()).toBeNull();
    }
    now += 4 * minute;
    expect(watch.expired()).toBeNull();
    now += minute;
    expect(watch.expired()).toBe('idle');
  });

  test('an unchanged transcript is not activity', () => {
    let now = 0;
    const watch = new ReplyWaitWatch({ idleTimeoutMs: 5 * minute, maxTurnMs: 60 * minute }, () => now);
    watch.observe('same');
    now += 3 * minute; watch.observe('same');
    now += 2 * minute; watch.observe('same');
    expect(watch.expired()).toBe('idle');
  });

  test('the ceiling ends a turn that never goes quiet', () => {
    let now = 0;
    const watch = new ReplyWaitWatch({ idleTimeoutMs: 5 * minute, maxTurnMs: 60 * minute }, () => now);
    for (let i = 0; i < 59; i += 1) { now += minute; watch.observe(`a${i}`); expect(watch.expired()).toBeNull(); }
    now += minute; watch.observe('last');
    expect(watch.expired()).toBe('ceiling');
  });

  test('fingerprint changes for new cards, growing commentary and tool output', () => {
    const base = [{ role: 'assistant', content: 'a', createdAt: 't1' }];
    const fingerprints = new Set([
      transcriptFingerprint(base), transcriptFingerprint([{ ...base[0]!, content: 'ab' }]),
      transcriptFingerprint([...base, { role: 'tool', content: 'x', createdAt: 't2' }]),
    ]);
    expect(fingerprints.size).toBe(3);
    expect(transcriptFingerprint(base)).toBe(transcriptFingerprint([...base]));
  });
});
