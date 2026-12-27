import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suggestedDefault } from './model-preferences.mjs';

test('keeps an available saved model and suggests one when the saved choice is absent', () => {
  const choices = [{ id: 'gemini/gemini-flash' }, { id: 'anthropic/claude-opus' },
    { id: 'chatgpt/gpt-test', recommended: true }];
  assert.equal(suggestedDefault(choices, choices[0].id), choices[0].id);
  assert.equal(suggestedDefault(choices, 'openai/old'), choices[2].id);
  assert.equal(suggestedDefault(choices.slice(0, 2)), choices[1].id);
  assert.equal(suggestedDefault(choices.slice(0, 1)), choices[0].id);
  assert.equal(suggestedDefault([]), undefined);
});
