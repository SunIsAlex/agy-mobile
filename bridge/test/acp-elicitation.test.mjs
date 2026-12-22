import test from 'node:test';
import assert from 'node:assert/strict';
import { buildElicitationResult, elicitationParamsToQuestions } from '../acp-elicitation.mjs';

const REAL_ELICITATION_PARAMS = {
  sessionId: '658965cf-4bc0-410a-9ef8-a1bc86920f6d',
  toolCallId: 'call_15001934584443561090',
  mode: 'form',
  message: 'The agent has 2 questions.',
  requestedSchema: {
    type: 'object',
    properties: {
      q1: {
        type: 'string',
        title: 'Favorite color',
        oneOf: [
          { const: '1', title: 'Red' },
          { const: '2', title: 'Blue' },
        ],
      },
      q1_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: Favorite color',
      },
      q2: {
        type: 'array',
        title: 'Toppings',
        items: {
          anyOf: [
            { const: '1', title: 'Cheese, extra' },
            { const: '2', title: 'Pepperoni' },
          ],
        },
      },
      q2_other: {
        type: 'string',
        title: 'Other',
        description: 'Optional free-form answer to: Toppings',
      },
    },
  },
};

test('elicitationParamsToQuestions parses single-select and multi-select ACP form schemas', () => {
  const parsed = elicitationParamsToQuestions(REAL_ELICITATION_PARAMS);
  assert.equal(parsed.questions.length, 2);
  assert.equal(parsed.questions[0].question, 'Favorite color');
  assert.equal(parsed.questions[0].multiSelect, false);
  assert.deepEqual(parsed.questions[0].options.map((o) => o.label), ['Red', 'Blue']);

  assert.equal(parsed.questions[1].question, 'Toppings');
  assert.equal(parsed.questions[1].multiSelect, true);
  assert.deepEqual(parsed.questions[1].options.map((o) => o.label), ['Cheese, extra', 'Pepperoni']);
});

test('buildElicitationResult maps single-select, comma-containing multi-select, write-in, and skip accurately', () => {
  const parsed = elicitationParamsToQuestions(REAL_ELICITATION_PARAMS);

  // Selected options + custom write-in on multi-select (with comma inside option label!)
  assert.deepEqual(
    buildElicitationResult(parsed, 'allow', {
      'Favorite color': 'Blue',
      Toppings: 'Cheese, extra, Pepperoni, Mushrooms',
    }),
    {
      action: 'accept',
      content: {
        q1: '2',
        q2: ['1', '2'],
        q2_other: 'Mushrooms',
      },
    },
  );

  // Free-form write-in on single-select
  assert.deepEqual(
    buildElicitationResult(parsed, 'allow', {
      'Favorite color': 'Purple',
      Toppings: 'Pepperoni',
    }),
    {
      action: 'accept',
      content: {
        q1_other: 'Purple',
        q2: ['2'],
      },
    },
  );

  // Skip (QuestionCard sends decision='allow' with answers=null/undefined)
  assert.deepEqual(buildElicitationResult(parsed, 'allow', null), { action: 'decline' });
  assert.deepEqual(buildElicitationResult(parsed, 'deny', { 'Favorite color': 'Red' }), { action: 'decline' });
});
