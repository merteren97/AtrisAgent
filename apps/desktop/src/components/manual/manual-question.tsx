import { useEffect, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, HelpCircle, Loader2, Lock, MessageSquareMore, Send, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/stores/language-store';
import type { ManualQuestion } from '@/stores/manual-store';

const QUESTION_DRAFTS_STORAGE_KEY = 'atris-manual-question-drafts-v2';
const MAX_STORED_QUESTION_DRAFTS = 60;
const memoryQuestionDrafts = new Map<string, string[][]>();

function hasSecretQuestion(request: ManualQuestion): boolean {
  return request.questions.some(q => q.secret === true);
}

function questionDraftKey(scope: string, request: ManualQuestion): string {
  return JSON.stringify([scope, request.id, request.questions.map(q => [q.question, Boolean(q.multiple), Boolean(q.custom), Boolean(q.secret), q.options.map(o => o.label)])]);
}

function readPersistedDraftMap(): Record<string, string[][]> {
  try {
    if (typeof globalThis.localStorage === 'undefined') return {};
    const raw = globalThis.localStorage.getItem(QUESTION_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, string[][]>
      : {};
  } catch {
    return {};
  }
}

function writePersistedDraftMap(entries: Record<string, string[][]>): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    const keys = Object.keys(entries);
    const trimmed = keys.length > MAX_STORED_QUESTION_DRAFTS
      ? Object.fromEntries(keys.slice(keys.length - MAX_STORED_QUESTION_DRAFTS).map(k => [k, entries[k]]))
      : entries;
    globalThis.localStorage.setItem(QUESTION_DRAFTS_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage quota or private-mode errors; in-memory map still preserves drafts across tab switches.
  }
}

function isValidDraftForRequest(candidate: unknown, questionCount: number): candidate is string[][] {
  return (
    Array.isArray(candidate)
    && candidate.length === questionCount
    && candidate.every(item => Array.isArray(item) && item.every(val => typeof val === 'string'))
  );
}

export function getSavedQuestionDraft(request: ManualQuestion, scope: string): string[][] {
  const count = request.questions.length;
  if (hasSecretQuestion(request)) {
    return request.questions.map(() => []);
  }
  const key = questionDraftKey(scope, request);
  const fromMemory = memoryQuestionDrafts.get(key);
  if (isValidDraftForRequest(fromMemory, count)) {
    return fromMemory.map(items => [...items]);
  }
  const persisted = readPersistedDraftMap();
  const fromStorage = persisted[key];
  if (isValidDraftForRequest(fromStorage, count)) {
    return fromStorage.map(items => [...items]);
  }
  return request.questions.map(() => []);
}

export function saveQuestionDraft(request: ManualQuestion, answers: string[][], scope: string): void {
  if (hasSecretQuestion(request)) return;
  const copy = answers.map(items => [...items]);
  const key = questionDraftKey(scope, request);
  memoryQuestionDrafts.delete(key);
  memoryQuestionDrafts.set(key, copy);
  if (memoryQuestionDrafts.size > MAX_STORED_QUESTION_DRAFTS) memoryQuestionDrafts.delete(memoryQuestionDrafts.keys().next().value!);
  const persisted = readPersistedDraftMap();
  delete persisted[key];
  persisted[key] = copy;
  writePersistedDraftMap(persisted);
}

export function clearSavedQuestionDraft(request: ManualQuestion, scope: string): void {
  const key = questionDraftKey(scope, request);
  memoryQuestionDrafts.delete(key);
  const persisted = readPersistedDraftMap();
  delete persisted[key];
  writePersistedDraftMap(persisted);
}

export function buildAntigravityQuestionKeystrokes(question: ManualQuestion, answers: string[][]): string[] {
  const steps: string[] = [];
  for (let qIdx = 0; qIdx < question.questions.length; qIdx += 1) {
    const entry = question.questions[qIdx];
    const selected = answers[qIdx] || [];
    if (!entry.multiple) {
      const chosen = selected[0] || '';
      const optionIndex = entry.options.findIndex(opt => opt.label === chosen);
      if (optionIndex >= 0) {
        steps.push('\u001b[B'.repeat(optionIndex) + '\r');
      } else {
        steps.push('\u001b[B'.repeat(entry.options.length) + '\r');
        steps.push(chosen.replace(/[\r\n]+/g, ' ') + '\r');
      }
      continue;
    }

    const optionIndices = entry.options
      .map((opt, idx) => (selected.includes(opt.label) ? idx : -1))
      .filter(idx => idx >= 0);
    const custom = selected.find(val => !entry.options.some(opt => opt.label === val));
    let pos = 0;
    for (const idx of optionIndices) {
      steps.push('\u001b[B'.repeat(idx - pos) + ' ');
      pos = idx;
    }
    if (custom) {
      steps.push('\u001b[B'.repeat(entry.options.length - pos) + '\r');
      steps.push(custom.replace(/[\r\n]+/g, ' ') + '\r');
      pos = entry.options.length;
    }
    steps.push('\r');
  }
  return steps;
}

export function ManualQuestionCard({
  draftScope,
  request,
  onReply,
  onDismiss,
  onOpenCode,
  compact = false,
  headerActions,
}: {
  draftScope: string;
  request: ManualQuestion;
  onReply?: (answers: string[][]) => Promise<void>;
  onDismiss?: () => Promise<void>;
  onOpenCode?: () => void;
  compact?: boolean;
  headerActions?: React.ReactNode;
}) {
  const { t } = useI18n();
  const draftKey = questionDraftKey(draftScope, request);
  const [answers, setAnswers] = useState<string[][]>(() => getSavedQuestionDraft(request, draftScope));
  const [busy, setBusy] = useState(false);
  const [dismissBusy, setDismissBusy] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    setAnswers(getSavedQuestionDraft(request, draftScope));
    setSubmitted(false);
    setError(undefined);
  }, [draftKey]);

  useEffect(() => {
    if (!submitted || request.deliveryError) return;
    const timer = setTimeout(() => {
      setSubmitted(false);
      setError(t('Answer was sent, but the prompt is still open. Retry or switch to Code.'));
    }, 8000);
    return () => clearTimeout(timer);
  }, [submitted, request.deliveryError, t]);

  const updateAnswers = (updater: (previous: string[][]) => string[][]) => {
    const next = updater(answers);
    setAnswers(next);
    saveQuestionDraft(request, next, draftScope);
  };

  const choose = (index: number, label: string, multiple?: boolean) =>
    updateAnswers(previous =>
      previous.map((selected, at) =>
        at !== index
          ? selected
          : multiple
            ? selected.includes(label)
              ? selected.filter(value => value !== label)
              : [...selected, label]
            : [label]
      )
    );

  const isNonBlocking = request.nonBlocking === true;
  const questionCount = request.questions.length;

  return (
    <section
      aria-label={isNonBlocking ? t('Live follow-up question') : t('Agent question')}
      data-manual-question-card
      data-non-blocking={isNonBlocking ? 'true' : 'false'}
      className={
        compact
          ? 'rounded-xl border border-primary/30 bg-card shadow-xs'
          : 'rounded-xl border border-primary/30 bg-primary/5 p-4'
      }
    >
      <div className={compact ? 'flex items-center justify-between gap-2 border-b border-border/60 bg-primary/[0.04] px-3.5 py-2' : 'mb-3 flex items-center justify-between gap-2'}>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {isNonBlocking ? (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
              <span aria-hidden="true" className="h-2 w-2 rounded-full bg-emerald-500 motion-safe:animate-pulse" />
              <MessageSquareMore className="h-3.5 w-3.5 shrink-0" />
              <span>{t('Live follow-up')}</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary">
              <HelpCircle className="h-4 w-4 shrink-0" />
              <span>{t('Agent needs your answer')}</span>
            </span>
          )}
          {questionCount > 1 && (
            <span className="rounded-md border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
              {t('{count} questions', { count: questionCount })}
            </span>
          )}
          {isNonBlocking && (
            <span className="truncate text-[11px] text-muted-foreground">
              {t('Agent keeps working while you answer')}
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {headerActions}
          {onDismiss && request.source === 'async_followup' && (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              disabled={busy || dismissBusy}
              aria-label={t('Dismiss follow-up question')}
              onClick={() => {
                setDismissBusy(true);
                setError(undefined);
                void onDismiss()
                  .then(() => clearSavedQuestionDraft(request, draftScope))
                  .catch(e => setError(e instanceof Error ? e.message : String(e)))
                  .finally(() => setDismissBusy(false));
              }}
              className="h-6 w-6 text-muted-foreground hover:text-foreground"
            >
              {dismissBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
            </Button>
          )}
        </div>
      </div>

      <div className={compact ? 'max-h-[42vh] overflow-y-auto px-3.5 py-3' : undefined}>
        {request.questions.map((entry, index) => {
          const selected = answers[index] || [];
          const stepHeader = entry.header || (request.questions.length > 1 ? t('Question {current}/{total}', { current: index + 1, total: request.questions.length }) : '');
          const customValue = selected.find(value => !entry.options.some(option => option.label === value)) || '';
          const allowCustom = entry.custom !== false || entry.options.length === 0;

          return (
            <fieldset key={index} disabled={!onReply || busy || dismissBusy || (submitted && !request.deliveryError)} className={compact ? 'mb-3.5 last:mb-1' : 'mb-4 last:mb-2'}>
              <legend className="mb-2 block w-full">
                {(stepHeader || entry.multiple || entry.secret) && (
                  <span className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {stepHeader && <span className="font-medium text-foreground/75">{stepHeader}</span>}
                    {entry.multiple && (
                      <span className="rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[11px] font-medium text-foreground/80">
                        {t('Multiple choice · Select all that apply')}
                      </span>
                    )}
                    {entry.secret && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                        <Lock className="h-2.5 w-2.5" />
                        {t('Secret')}
                      </span>
                    )}
                  </span>
                )}
                <span className={compact ? 'block text-[13px] font-medium leading-snug text-foreground' : 'block text-sm font-medium'}>{entry.question}</span>
              </legend>
              {entry.options.length > 0 && (
                <div className="grid gap-1.5">
                  {entry.options.map(option => {
                    const isSelected = selected.includes(option.label);
                    return (
                      <label
                        key={option.label}
                        className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-xs transition-colors sm:text-[13px] ${
                          isSelected
                            ? 'border-primary bg-primary/10 text-foreground'
                            : 'border-border bg-background/60 hover:border-primary/50'
                        }`}
                      >
                        <input
                          type={entry.multiple ? 'checkbox' : 'radio'}
                          name={`${request.id}-${index}`}
                          checked={isSelected}
                          onChange={() => choose(index, option.label, entry.multiple)}
                          className="mt-0.5 accent-primary"
                        />
                        <span className="min-w-0 break-words">
                          {option.label}
                          {option.description && <span className="block text-xs text-muted-foreground">{option.description}</span>}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
              {allowCustom && (
                <input
                  type={entry.secret ? 'password' : 'text'}
                  autoComplete="off"
                  aria-label={t('Custom answer for {question}', { question: entry.question })}
                  placeholder={entry.options.length > 0 ? t('Write-in… (or type your own answer)') : t('Type your answer…')}
                  maxLength={2000}
                  value={customValue}
                  onChange={event =>
                    updateAnswers(previous =>
                      previous.map((current, at) =>
                        at !== index
                          ? current
                          : entry.multiple
                            ? [
                                ...current.filter(value => entry.options.some(option => option.label === value)),
                                ...(event.target.value ? [event.target.value] : []),
                              ]
                            : event.target.value
                              ? [event.target.value]
                              : []
                      )
                    )
                  }
                  className={`${entry.options.length > 0 ? 'mt-2' : ''} w-full rounded-lg border border-input bg-background px-3 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-[13px]`}
                />
              )}
            </fieldset>
          );
        })}
        {(error || request.deliveryError) && (
          <p role="alert" className="mb-2 text-xs text-destructive">
            {error || request.deliveryError}
          </p>
        )}
      </div>

      <div className={compact ? 'flex flex-wrap items-center gap-2 border-t border-border/60 bg-muted/20 px-3.5 py-2' : 'flex items-center gap-2'}>
        {onReply && (
          <Button
            type="button"
            size="sm"
            className={compact ? 'h-7.5 gap-1.5 px-3 text-xs' : undefined}
            disabled={busy || dismissBusy || (submitted && !request.deliveryError) || answers.some(answer => !answer.some(value => value.trim()))}
            onClick={() => {
              const cleaned = answers.map(group => group.map(value => value.trim()).filter(Boolean));
              setBusy(true);
              setError(undefined);
              void onReply(cleaned)
                .then(() => {
                  clearSavedQuestionDraft(request, draftScope);
                  setSubmitted(true);
                })
                .catch(e => setError(e instanceof Error ? e.message : String(e)))
                .finally(() => setBusy(false));
            }}
          >
            {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : isNonBlocking ? <Send className="h-3.5 w-3.5" /> : null}
            {submitted && !request.deliveryError
              ? t('Delivering…')
              : (error || request.deliveryError)
                ? t('Retry answer')
                : isNonBlocking
                  ? t('Send answer')
                  : t('Submit answers')}
          </Button>
        )}
        {onOpenCode && (
          <Button type="button" size="sm" variant="ghost" className={compact ? 'ml-auto h-7.5 px-2 text-xs text-muted-foreground hover:text-foreground' : undefined} onClick={onOpenCode}>
            {t('Answer in Code')}
          </Button>
        )}
      </div>
    </section>
  );
}

export function ManualLiveQuestionsDock({
  draftScope,
  questions,
  onReply,
  onDismiss,
  onOpenCode,
}: {
  draftScope: string;
  questions: ManualQuestion[];
  onReply?: (question: ManualQuestion, answers: string[][]) => Promise<void>;
  onDismiss?: (question: ManualQuestion) => Promise<void>;
  onOpenCode?: () => void;
}) {
  const { t } = useI18n();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const activeIndex = selectedId ? Math.max(0, questions.findIndex(q => q.id === selectedId)) : 0;
  const active = questions[activeIndex] ?? questions[0];

  useEffect(() => {
    if (!active) return;
    if (selectedId && !questions.some(q => q.id === selectedId)) {
      setSelectedId(questions[0]?.id ?? null);
    }
  }, [active, questions, selectedId]);

  // Blocking questions always expand and take focus so the user never misses a paused agent.
  useEffect(() => {
    const firstBlocking = questions.find(q => !q.nonBlocking);
    if (firstBlocking) {
      setCollapsed(false);
      if (active?.nonBlocking) {
        setSelectedId(firstBlocking.id);
      }
    }
  }, [questions, active?.nonBlocking]);

  if (!active) return null;

  const totalQuestions = questions.reduce((sum, item) => sum + item.questions.length, 0);
  const allNonBlocking = questions.every(q => q.nonBlocking === true);

  if (collapsed && allNonBlocking) {
    return (
      <div className="mb-2" data-manual-questions-dock data-collapsed="true">
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          className="flex w-full items-center justify-between gap-2 rounded-xl border border-primary/30 bg-primary/[0.06] px-3.5 py-2 text-left text-xs transition-colors hover:bg-primary/[0.1] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 motion-safe:animate-pulse" />
            <MessageSquareMore className="h-3.5 w-3.5 shrink-0 text-primary" />
            <span className="font-semibold text-foreground">
              {totalQuestions === 1
                ? t('1 live follow-up question')
                : t('{count} live follow-up questions', { count: totalQuestions })}
            </span>
            <span className="hidden truncate text-muted-foreground sm:inline">
              · {t('Answer without stopping the agent')}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 font-medium text-primary">
            {t('Answer')}
            <ChevronUp className="h-3.5 w-3.5" />
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="mb-2.5" data-manual-questions-dock data-collapsed="false">
      <ManualQuestionCard
        key={active.id}
        draftScope={draftScope}
        request={active}
        compact
        onReply={onReply ? answers => onReply(active, answers) : undefined}
        onDismiss={onDismiss && active.source === 'async_followup' ? () => onDismiss(active) : undefined}
        onOpenCode={onOpenCode}
        headerActions={
          <>
            {questions.length > 1 && (
              <div className="inline-flex items-center gap-0.5 rounded-md border border-border/70 bg-background/80 px-1 py-0.5 text-[10px] font-medium tabular-nums text-muted-foreground">
                <button
                  type="button"
                  aria-label={t('Previous question')}
                  onClick={() => setSelectedId(questions[(activeIndex - 1 + questions.length) % questions.length].id)}
                  className="rounded p-0.5 hover:bg-muted hover:text-foreground"
                >
                  <ChevronLeft className="h-3 w-3" />
                </button>
                <span className="px-1">{activeIndex + 1}/{questions.length}</span>
                <button
                  type="button"
                  aria-label={t('Next question')}
                  onClick={() => setSelectedId(questions[(activeIndex + 1) % questions.length].id)}
                  className="rounded p-0.5 hover:bg-muted hover:text-foreground"
                >
                  <ChevronRight className="h-3 w-3" />
                </button>
              </div>
            )}
            {allNonBlocking && (
              <Button
                type="button"
                size="icon"
                variant="ghost"
                aria-label={t('Minimize follow-up questions')}
                onClick={() => setCollapsed(true)}
                className="h-6 w-6 text-muted-foreground hover:text-foreground"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
            )}
          </>
        }
      />
    </div>
  );
}
