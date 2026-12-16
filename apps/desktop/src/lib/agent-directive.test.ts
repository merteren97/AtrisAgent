import assert from 'node:assert/strict';
import type { DiscoveredModel } from '@/stores/account-store';
import { buildComposerRouteOptions, parseAgentDirective } from './agent-directive';

const model = {
  catalogId: 'codex:gpt-5.2',
  runtimeModelId: 'gpt-5.2',
  name: 'GPT-5.2',
  available: true,
} as DiscoveredModel;

for (const input of [
  "Subagent'lar yine aynı model olarak olsun",
  'tüm alt ajanlar aynı modeli kullansın',
  'All subagents should use the same model',
  'Use the same model for every child agent',
  'All the sub-agents must stay on the same model',
  'Every mission agent should be on the same model',
]) {
  const directive = parseAgentDirective(input, [model]);
  assert.equal(directive.teamWideModel, true, input);
  assert.equal(directive.command, undefined, input);
  assert.equal(directive.targetRole, undefined, input);
  assert.equal(directive.dynamicAgent, false, input);
}

for (const input of [
  'Subagents should use different models',
  'Not all subagents should use the same model',
  'Compare agents using the same model family',
  'Use the same formatting model for this document',
]) {
  assert.equal(parseAgentDirective(input, [model]).teamWideModel, false, input);
}

const explicitAgent = parseAgentDirective('/agent investigate the parser', [model]);
assert.equal(explicitAgent.command, 'agent');
assert.equal(explicitAgent.targetRole, 'Builder');
assert.equal(explicitAgent.dynamicAgent, true);

const directModel = parseAgentDirective('/agent @Reviewer model=gpt-5.2', [model]);
assert.equal(directModel.command, 'agent');
assert.equal(directModel.targetRole, 'Reviewer');
assert.equal(directModel.modelCatalogId, model.catalogId);

assert.equal(parseAgentDirective('/review this change', [model]).targetRole, 'Reviewer');
assert.equal(parseAgentDirective('/summarize this mission', [model]).targetRole, 'Orchestrator');

const missionDirective = parseAgentDirective('All subagents should use the same model', [model]);
assert.deepEqual(buildComposerRouteOptions(missionDirective, {
  selectedModel: model.catalogId,
  selectedReasoning: 'high',
}), {
  options: {
    model: model.catalogId,
    orchestratorModel: model.catalogId,
    orchestratorReasoningLevel: 'high',
    reasoningLevel: 'high',
    targetRole: undefined,
    routeRole: undefined,
    routeScope: 'subagents',
    command: undefined,
  },
});

assert.deepEqual(buildComposerRouteOptions(parseAgentDirective('Build this', [model]), {
  selectedModel: model.catalogId,
  selectedReasoning: 'medium',
}).options, {
  model: model.catalogId,
  reasoningLevel: 'medium',
  targetRole: undefined,
  routeRole: 'Orchestrator',
  routeScope: 'role',
  command: undefined,
});

assert.match(
  buildComposerRouteOptions(missionDirective, {}).error || '',
  /Select an available model/,
);

console.log('agent directive tests passed');

const gemini = {...model, name:'Gemini 3.8 Flash', runtimeModelId:'gemini-3.8-flash',catalogId:'antigravity:account:gemini-3.8-flash'};
for (const input of ['Use Gemini 3.8 Flash for all subagents', "Bütün sub-agent'lar için Gemini 3.8 Flash modelini kullan", 'Tüm alt ajanlar Gemini 3.8 Flash kullansın']) {
  const directive = parseAgentDirective(input,[model,gemini]);
  assert.equal(directive.teamWideModel,true,input);
  assert.equal(directive.dynamicAgent,false,input);
  const route=buildComposerRouteOptions(directive,{selectedModel:model.catalogId});
  assert.equal(route.options.routeScope,'subagents');
  assert.equal(route.options.model,gemini.catalogId);
}
for(const input of ['Do not use Gemini 3.8 Flash for all subagents','Discuss the example "Use Gemini 3.8 Flash for all subagents"','```Use Gemini 3.8 Flash for all subagents```']) assert.equal(parseAgentDirective(input,[gemini]).teamWideModel,false,input);
assert.ok(buildComposerRouteOptions(parseAgentDirective('Use Gemini 3.8 Flash for all subagents',[{...gemini,available:false}]),{selectedModel:model.catalogId}).error);
assert.ok(buildComposerRouteOptions(parseAgentDirective('Use Missing model for all subagents',[gemini]),{selectedModel:model.catalogId}).error);
assert.ok(parseAgentDirective('Use Gemini 3.8 Flash for all subagents',[gemini,{...gemini,catalogId:'another-account:model'}]).modelError);
assert.equal(parseAgentDirective('Use a subagent with Gemini 3.8 Flash',[gemini]).teamWideModel,false);
assert.equal(parseAgentDirective('/agent model="Gemini 3.8 Flash"',[gemini]).modelCatalogId,gemini.catalogId);

// Regression tests: casual prose and duplicate model names across CLIs must never trigger routing overrides or errors
const geminiHydrogenAgy = {
  ...model,
  catalogId: 'antigravity:acc-agy:gemini-4-hydrogen-medium',
  runtimeModelId: 'gemini-4-hydrogen-medium',
  name: 'Gemini 4 Hydrogen Medium',
  runtimeType: 'antigravity',
  accountName: 'AGY Main',
} as DiscoveredModel;
const geminiHydrogenOpenCode = {
  ...model,
  catalogId: 'opencode:acc-oc:gemini-4-hydrogen-medium',
  runtimeModelId: 'gemini-4-hydrogen-medium',
  name: 'Gemini 4 Hydrogen Medium',
  runtimeType: 'opencode',
  accountName: 'OC Main',
} as DiscoveredModel;
const claudeModel = {
  ...model,
  catalogId: 'claude_code:acc-claude:claude-sonnet-4-6',
  runtimeModelId: 'claude-sonnet-4-6',
  name: 'Claude',
  runtimeType: 'claude_code',
  accountName: 'Claude Main',
} as DiscoveredModel;
const geminiShort = {
  ...model,
  catalogId: 'antigravity:acc-agy:gemini',
  runtimeModelId: 'gemini',
  name: 'Gemini',
  runtimeType: 'antigravity',
  accountName: 'AGY Main',
} as DiscoveredModel;
const multiCliCatalog = [geminiHydrogenAgy, geminiHydrogenOpenCode, claudeModel, geminiShort];

// Screenshot 5 Turkish prompt with duplicate connected routes -> normal message, zero error, dynamicAgent false
const screenshot5Prompt = 'AtrisAgent projesi için inceleme yap, worker olarak subagent olarak Gemini 4 Hydrogen Medium kullanarak analiz et';
const screenshot5Directive = parseAgentDirective(screenshot5Prompt, multiCliCatalog);
assert.equal(screenshot5Directive.dynamicAgent, false);
assert.equal(screenshot5Directive.teamWideModel, false);
assert.equal(screenshot5Directive.targetRole, undefined);
assert.equal(screenshot5Directive.command, undefined);
assert.equal(screenshot5Directive.modelCatalogId, undefined);
assert.equal(screenshot5Directive.modelError, undefined);

// Casual English prose mentioning subagents / model names -> normal message
for (const casual of [
  'Review how subagents work',
  'Compare Claude and Gemini',
  '```\n/delegate @Reviewer\n```',
  '`/delegate @Builder`',
  '> /delegate @Builder model=gemini-4-hydrogen-medium',
  '"/delegate @Reviewer"',
]) {
  const parsed = parseAgentDirective(casual, multiCliCatalog);
  assert.equal(parsed.dynamicAgent, false, casual);
  assert.equal(parsed.teamWideModel, false, casual);
  assert.equal(parsed.command, undefined, casual);
  assert.equal(parsed.targetRole, undefined, casual);
  assert.equal(parsed.modelError, undefined, casual);
}

// Explicit leading /delegate and @Reviewer still work
const delegateDirective = parseAgentDirective('/delegate @Builder inspect the router', multiCliCatalog);
assert.equal(delegateDirective.command, 'agent');
assert.equal(delegateDirective.dynamicAgent, true);
assert.equal(delegateDirective.targetRole, 'Builder');

const leadingReviewer = parseAgentDirective('@Reviewer check this diff', multiCliCatalog);
assert.equal(leadingReviewer.targetRole, 'Reviewer');
assert.equal(leadingReviewer.modelError, undefined);

// Explicit delegation with duplicate model narrows by CLI hint
const cliNarrowed = parseAgentDirective('/delegate @Builder model="Gemini 4 Hydrogen Medium" on OpenCode', multiCliCatalog);
assert.equal(cliNarrowed.modelCatalogId, geminiHydrogenOpenCode.catalogId);
assert.equal(cliNarrowed.modelError, undefined);

const agyNarrowed = parseAgentDirective('/agent @Researcher agy Gemini 4 Hydrogen Medium', multiCliCatalog);
assert.equal(agyNarrowed.modelCatalogId, geminiHydrogenAgy.catalogId);
assert.equal(agyNarrowed.modelError, undefined);

// Explicit delegation with duplicate model prefers coordinator CLI when appropriate
const coordNarrowed = parseAgentDirective(
  '/delegate @Builder model="Gemini 4 Hydrogen Medium"',
  multiCliCatalog,
  'Orchestrator',
  { preferredRuntimeType: 'antigravity' },
);
assert.equal(coordNarrowed.modelCatalogId, geminiHydrogenAgy.catalogId);
assert.equal(coordNarrowed.modelError, undefined);

// Genuinely ambiguous explicit delegation lists CLI options, NEVER asks for catalog ID
const ambiguousDirective = parseAgentDirective('/delegate @Builder model="Gemini 4 Hydrogen Medium"', multiCliCatalog);
assert.ok(ambiguousDirective.modelError);
assert.match(ambiguousDirective.modelError, /Antigravity · Gemini 4 Hydrogen Medium/);
assert.match(ambiguousDirective.modelError, /OpenCode · Gemini 4 Hydrogen Medium/);
assert.doesNotMatch(ambiguousDirective.modelError, /catalog\s*id/i);

// Explicit CLI constraint never silently falls back to another CLI even when only one route matches the model name
const antigravityOnlyCatalog = [geminiShort];
const mismatchedCliSingle = parseAgentDirective('/delegate @Builder model=Gemini cli=opencode', antigravityOnlyCatalog);
assert.equal(mismatchedCliSingle.modelCatalogId, undefined);
assert.equal(mismatchedCliSingle.cliHint, 'opencode');
assert.ok(mismatchedCliSingle.modelError);
assert.match(mismatchedCliSingle.modelError, /OpenCode/i);
assert.match(mismatchedCliSingle.modelError, /No available OpenCode route/i);

const mismatchedCliNatural = parseAgentDirective('/delegate @Builder model=Gemini via claude', antigravityOnlyCatalog);
assert.equal(mismatchedCliNatural.modelCatalogId, undefined);
assert.equal(mismatchedCliNatural.cliHint, 'claude_code');
assert.ok(mismatchedCliNatural.modelError);
assert.match(mismatchedCliNatural.modelError, /Claude Code/i);

const mismatchedCliDuplicate = parseAgentDirective('/delegate @Builder model="Gemini 4 Hydrogen Medium" on codex', multiCliCatalog);
assert.equal(mismatchedCliDuplicate.modelCatalogId, undefined);
assert.equal(mismatchedCliDuplicate.cliHint, 'codex');
assert.ok(mismatchedCliDuplicate.modelError);
assert.match(mismatchedCliDuplicate.modelError, /Codex/i);

// Unrecognized explicit CLI typo must fail closed instead of silently falling back
const typoCliSingle = parseAgentDirective('/delegate @Builder model=Gemini cli=opencod', antigravityOnlyCatalog);
assert.equal(typoCliSingle.modelCatalogId, undefined);
assert.equal(typoCliSingle.cliHint, undefined);
assert.ok(typoCliSingle.modelError);
assert.match(typoCliSingle.modelError, /Unrecognized CLI "opencod"/);
assert.match(typoCliSingle.modelError, /Antigravity, Codex, Claude Code, OpenCode/);

const typoRuntimeFlag = parseAgentDirective('/delegate @Builder model=Gemini --cli codx', antigravityOnlyCatalog);
assert.equal(typoRuntimeFlag.modelCatalogId, undefined);
assert.ok(typoRuntimeFlag.modelError);
assert.match(typoRuntimeFlag.modelError, /Unrecognized CLI "codx"/);

const typoCliNoModel = parseAgentDirective('/delegate @Builder cli=opencod', antigravityOnlyCatalog);
assert.equal(typoCliNoModel.modelCatalogId, undefined);
assert.ok(typoCliNoModel.modelError);
assert.match(typoCliNoModel.modelError, /Unrecognized CLI "opencod"/);

console.log('Named subagent routing, unavailable routes and quoted instruction tests passed.');
