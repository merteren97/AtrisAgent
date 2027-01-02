import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ManualLiveQuestionsDock,
  ManualQuestionCard,
  getSavedQuestionDraft,
  saveQuestionDraft,
} from './manual-question';
import type { ManualQuestion } from '@/stores/manual-store';

// Empty dock renders nothing.
assert.equal(renderToStaticMarkup(<ManualLiveQuestionsDock draftScope="test:empty" questions={[]} />), '');

const nonBlockingRpc: ManualQuestion = {
  id: 'codex-input:42',
  nonBlocking: true,
  source: 'rpc',
  questions: [
    {
      header: 'Release',
      question: 'Publish GitHub release now?',
      options: [
        { label: 'Yes, publish now', description: 'Create tag and upload binaries' },
        { label: 'Keep local only', description: 'Skip remote release' },
      ],
      custom: true,
    },
    {
      header: 'Signing',
      question: 'Enter signing passphrase',
      options: [],
      custom: true,
      secret: true,
    },
  ],
};

const asyncFollowUp: ManualQuestion = {
  id: 'codex-async:msg-1',
  nonBlocking: true,
  source: 'async_followup',
  questions: [
    {
      header: '',
      question: 'Push main branch after build?',
      options: [{ label: 'Yes' }, { label: 'No' }],
      custom: true,
    },
  ],
};

// Secret questions must NEVER save drafts to memory/storage.
saveQuestionDraft(nonBlockingRpc, [['Yes, publish now'], ['super-secret']], 'test:secret');
assert.deepEqual(getSavedQuestionDraft(nonBlockingRpc, 'test:secret'), [[], []]);

// Normal questions retain drafts across renders.
saveQuestionDraft(asyncFollowUp, [['Yes']], 'test:normal');
assert.deepEqual(getSavedQuestionDraft(asyncFollowUp, 'test:normal'), [['Yes']]);

const dockHtml = renderToStaticMarkup(
  <ManualLiveQuestionsDock
    draftScope="test:dock"
    questions={[nonBlockingRpc, asyncFollowUp]}
    onReply={async () => {}}
    onDismiss={async () => {}}
    onOpenCode={() => {}}
  />,
);
assert.match(dockHtml, /data-manual-questions-dock/);
assert.match(dockHtml, /data-non-blocking="true"/);
assert.match(dockHtml, /Live follow-up/);
assert.match(dockHtml, /Agent keeps working while you answer/);
assert.match(dockHtml, /2 questions/);
assert.match(dockHtml, /1\/2/);
assert.match(dockHtml, /type="password"/);
assert.match(dockHtml, /Send answer/);
assert.match(dockHtml, /Minimize follow-up questions/);
assert.doesNotMatch(dockHtml, /Dismiss follow-up question/, 'RPC questions cannot be dismissed without answering');

const asyncHtml = renderToStaticMarkup(
  <ManualQuestionCard
    draftScope="test:async"
    request={asyncFollowUp}
    compact
    onReply={async () => {}}
    onDismiss={async () => {}}
    onOpenCode={() => {}}
  />,
);
assert.match(asyncHtml, /Dismiss follow-up question/);
assert.match(asyncHtml, /Push main branch after build\?/);

const blockingQuestion: ManualQuestion = {
  id: 'codex-input:99',
  nonBlocking: false,
  source: 'rpc',
  questions: [
    {
      header: 'Approval',
      question: 'Run database migration?',
      options: [{ label: 'Run now' }, { label: 'Cancel' }],
      custom: false,
    },
  ],
};
const blockingHtml = renderToStaticMarkup(
  <ManualLiveQuestionsDock
    draftScope="test:blocking"
    questions={[blockingQuestion]}
    onReply={async () => {}}
  />,
);
assert.match(blockingHtml, /data-non-blocking="false"/);
assert.match(blockingHtml, /Agent needs your answer/);
assert.match(blockingHtml, /Submit answers/);
assert.doesNotMatch(blockingHtml, /Minimize follow-up questions/, 'Blocking questions stay expanded');

console.log('ManualQuestion & ManualLiveQuestionsDock render tests passed.');
