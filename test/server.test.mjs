import test from 'node:test';
import assert from 'node:assert/strict';
import { getContextLimit, cleanUserPrompt, lookupPricing } from '../sidecars/context-panel/server.mjs';

test('getContextLimit', () => {
  assert.equal(getContextLimit(''), 1_000_000);
  assert.equal(getContextLimit('gemini-3-pro'), 1_000_000);
  assert.equal(getContextLimit('claude-sonnet-5'), 1_000_000);
  assert.equal(getContextLimit('claude-3-haiku'), 200_000);
});

test('cleanUserPrompt', () => {
  assert.equal(cleanUserPrompt('<USER_REQUEST>\n hello   world \n</USER_REQUEST>'), 'hello world');
  assert.equal(cleanUserPrompt(null), '');
  assert.ok(cleanUserPrompt('x'.repeat(100)).endsWith('…'));
});

test('lookupPricing', () => {
  assert.equal(lookupPricing('unknown'), null);
  assert.equal(lookupPricing(''), null);
});
