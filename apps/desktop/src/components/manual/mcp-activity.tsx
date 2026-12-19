import { useState } from 'react';
import {
  Ban,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  Loader2,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/stores/language-store';

export interface McpJob {
  id: string;
  name: string;
  state: string;
  args?: string;
  path?: string;
  result?: string;
  readEligible?: boolean;
  currentContext?: boolean;
  afterSeq?: number | null;
}

export interface ParsedJobDetails {
  target?: string;
  exitCode?: number;
  output?: string;
  error?: string;
  entryCount?: number;
  fileCount?: number;
  truncated?: boolean;
}

const labels: Record<string, string> = {
  workspace_list_files: 'Directory listing',
  workspace_tree: 'Directory tree',
  workspace_read_file: 'File read',
  workspace_read_files: 'Multi-file read',
  workspace_search: 'Search',
  workspace_run_command: 'Run command',
  workspace_git: 'Git command',
  workspace_write_file: 'Write file',
  workspace_apply_patch: 'Apply patch',
  workspace_git_diff: 'View changes',
  plan_list: 'Plan list',
  plan_read: 'Read plan',
  plan_patch: 'Edit plan',
  board_read: 'Read board',
  board_edit: 'Edit board',
  plan_history_list: 'Plan history',
  mission_status: 'Mission status',
  agent_spawn: 'Start CLI worker',
  agent_send_message: 'Message worker',
  agent_questions: 'Worker questions',
  agent_answer: 'Answer worker',
  agent_stop: 'Stop worker',
  agent_list_models: 'List CLI models',
  agent_await: 'Wait for worker',
  agent_status: 'Worker status',
  agent_result: 'Worker result',
  agent_list: 'List workers',
  agent_read_messages: 'Read worker messages',
  mission_start: 'Start mission',
  planning_handoff: 'Planning handoff',
};

const label = (job: McpJob) => labels[job.name] ?? job.name.replace(/_/g, ' ');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeJsonParse(raw?: string): unknown {
  if (!raw || !raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function extractTargetFromPartialArgs(raw?: string): string | undefined {
  if (!raw) return undefined;
  const subMatch = raw.match(/"subcommand"\s*:\s*"([^"]+)"/);
  if (subMatch) return `git ${subMatch[1]}`;
  for (const key of ['command', 'path', 'query', 'pattern', 'planId']) {
    const match = raw.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`));
    if (match) return match[1];
  }
  return undefined;
}

function formatGitCommand(args: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  if (typeof args.subcommand === 'string' && args.subcommand.trim()) {
    parts.push('git', args.subcommand.trim());
  } else if (typeof args.command === 'string' && args.command.trim()) {
    const cmd = args.command.trim();
    parts.push(cmd.startsWith('git ') || cmd === 'git' ? cmd : `git ${cmd}`);
  } else {
    return undefined;
  }
  if (Array.isArray(args.args)) {
    for (const item of args.args) {
      if (typeof item === 'string' && item.trim()) parts.push(item.trim());
    }
  } else if (typeof args.args === 'string' && args.args.trim()) {
    parts.push(args.args.trim());
  }
  return parts.join(' ');
}

function extractTargetFromArgs(job: McpJob): string | undefined {
  const parsed = safeJsonParse(job.args);
  if (isRecord(parsed)) {
    if (job.name === 'workspace_git') {
      const gitCmd = formatGitCommand(parsed);
      if (gitCmd) return gitCmd;
    }
    if (job.name === 'workspace_run_command') {
      if (typeof parsed.command === 'string' && parsed.command.trim()) {
        if (Array.isArray(parsed.args) && parsed.args.length > 0) {
          return `${parsed.command.trim()} ${parsed.args.map(String).join(' ')}`;
        }
        return parsed.command.trim();
      }
      if (typeof parsed.script === 'string' && parsed.script.trim()) {
        return parsed.script.trim();
      }
    }
    if (typeof parsed.command === 'string' && parsed.command.trim()) {
      return parsed.command.trim();
    }
    if (typeof parsed.path === 'string' && parsed.path.trim()) {
      return parsed.path.trim();
    }
    if (Array.isArray(parsed.paths) && parsed.paths.length > 0) {
      const items = parsed.paths.map(String).filter(Boolean);
      if (items.length <= 3) return items.join(', ');
      return `${items.slice(0, 3).join(', ')} (+${items.length - 3})`;
    }
    if (typeof parsed.query === 'string' && parsed.query.trim()) {
      return parsed.query.trim();
    }
    if (typeof parsed.pattern === 'string' && parsed.pattern.trim()) {
      return parsed.pattern.trim();
    }
    if (typeof parsed.file === 'string' && parsed.file.trim()) {
      return parsed.file.trim();
    }
    if (typeof parsed.planId === 'string' && parsed.planId.trim()) {
      return parsed.planId.trim();
    }
  }
  return job.path?.trim() || extractTargetFromPartialArgs(job.args);
}

function firstMeaningfulLine(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map(part => part.trim())
    .find(Boolean);
  return line || text.trim();
}

export function parseJobDetails(job: McpJob): ParsedJobDetails {
  const details: ParsedJobDetails = {
    target: extractTargetFromArgs(job),
  };

  const rawResult = job.result?.trim();
  if (!rawResult) return details;

  const parsed = safeJsonParse(rawResult);
  if (isRecord(parsed)) {
    if (typeof parsed.truncated === 'boolean') {
      details.truncated = parsed.truncated;
    }
    if (typeof parsed.exitCode === 'number') {
      details.exitCode = parsed.exitCode;
    }

    if (typeof parsed.error === 'string' && parsed.error.trim()) {
      details.error = parsed.error.trim();
      if (typeof parsed.output === 'string' && parsed.output.trim()) {
        details.output = parsed.output.trim();
      }
      return details;
    }

    if (typeof parsed.output === 'string' || typeof parsed.exitCode === 'number') {
      const outputText = typeof parsed.output === 'string' ? parsed.output.trim() : '';
      details.output = outputText;
      if (job.state === 'failed') {
        details.error = outputText ? firstMeaningfulLine(outputText) : undefined;
      }
      return details;
    }

    if (Array.isArray(parsed.entries)) {
      details.entryCount = parsed.entries.length;
      details.output = parsed.entries
        .map(entry => {
          if (typeof entry === 'string') return entry;
          if (isRecord(entry)) {
            const name = String(entry.path ?? entry.name ?? '');
            const isDir = entry.type === 'directory' || entry.kind === 'dir' || entry.isDirectory === true;
            const size = typeof entry.size === 'number' ? ` (${formatByteSize(entry.size)})` : '';
            if (name) return `${name}${isDir ? '/' : ''}${size}`;
          }
          return JSON.stringify(entry);
        })
        .join('\n');
      return details;
    }

    if (Array.isArray(parsed.files)) {
      details.fileCount = parsed.files.length;
      details.output = parsed.files
        .map(file => {
          if (typeof file === 'string') return file;
          if (isRecord(file)) {
            const filePath = String(file.path ?? file.name ?? '');
            const byteSize = typeof file.size === 'number'
              ? file.size
              : typeof file.bytes === 'number'
                ? file.bytes
                : typeof file.content === 'string'
                  ? file.content.length
                  : undefined;
            const sizeText = byteSize !== undefined ? ` (${formatByteSize(byteSize)})` : '';
            const errText = typeof file.error === 'string' && file.error.trim() ? ` — ${file.error.trim()}` : '';
            if (filePath) return `${filePath}${sizeText}${errText}`;
          }
          return JSON.stringify(file);
        })
        .join('\n');
      return details;
    }

    details.output = JSON.stringify(parsed, null, 2);
    return details;
  }

  if (Array.isArray(parsed)) {
    details.output = JSON.stringify(parsed, null, 2);
    return details;
  }

  if (/^Error:\s*/i.test(rawResult)) {
    const cleaned = rawResult.replace(/^Error:\s*/i, '').trim();
    details.error = firstMeaningfulLine(cleaned);
    details.output = cleaned;
    return details;
  }

  if (job.state === 'failed') {
    details.error = firstMeaningfulLine(rawResult);
    details.output = rawResult;
    return details;
  }

  details.output = rawResult;
  return details;
}

export function groupActivity(jobs: McpJob[], firstSeq?: number) {
  const groups = new Map<number | null, McpJob[]>();
  for (const job of jobs) {
    if (job.state === 'pending') continue;
    // Older snapshots lack message anchors. Keep those before the first message.
    const key = firstSeq != null && job.afterSeq != null && job.afterSeq >= firstSeq ? job.afterSeq : null;
    const group = groups.get(key) ?? [];
    group.push(job);
    groups.set(key, group);
  }
  return groups;
}

function isCancellableJob(job: McpJob): boolean {
  return job.name === 'workspace_run_command' || job.name === 'workspace_git';
}

function StatusIcon({ state }: { state: string }) {
  if (state === 'completed') {
    return <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />;
  }
  if (state === 'failed') {
    return <CircleAlert className="size-3.5 shrink-0 text-destructive" />;
  }
  if (state === 'cancelled' || state === 'denied') {
    return <Ban className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />;
  }
  if (state === 'running') {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400 motion-reduce:animate-none" />;
  }
  return <Terminal className="size-3.5 shrink-0 text-muted-foreground" />;
}

function CopyTextButton({ text, label }: { text: string; label: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be restricted in some environments.
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={copied ? t('Copied') : label}
      title={copied ? t('Copied') : label}
      className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background/80 px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
      <span>{copied ? t('Copied') : t('Copy')}</span>
    </button>
  );
}

function FailedJobCardRow({ job }: { job: McpJob }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const details = parseJobDetails(job);
  const summaryError = details.error
    || (details.exitCode !== undefined ? t('Exit code {code}', { code: details.exitCode }) : t('Action failed'));
  const fullText = details.output || details.error || job.result || '';
  const hasMoreOutput = Boolean(fullText && fullText.trim() !== summaryError.trim());

  return (
    <div className="rounded-lg border border-destructive/25 bg-background/80 p-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <CircleAlert className="size-3.5 shrink-0 text-destructive" />
        <span className="font-medium text-foreground">{t(label(job))}</span>
        {details.target && (
          <code className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground" title={details.target}>
            {details.target}
          </code>
        )}
        {details.exitCode !== undefined && (
          <span className="rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-destructive">
            {t('Exit {code}', { code: details.exitCode })}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {hasMoreOutput && (
            <button
              type="button"
              onClick={() => setExpanded(prev => !prev)}
              className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
              <span>{expanded ? t('Hide output') : t('Show output')}</span>
            </button>
          )}
          {fullText && <CopyTextButton text={fullText} label={t('Copy error output')} />}
        </div>
      </div>
      <p className="mt-1.5 break-words text-destructive [overflow-wrap:anywhere]">{summaryError}</p>
      {expanded && fullText && (
        <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-md border border-border/70 bg-muted/70 p-2.5 font-mono text-[11px] leading-relaxed text-foreground [overflow-wrap:anywhere]">
          {fullText}
        </pre>
      )}
    </div>
  );
}

type ActivityFilter = 'all' | 'failed' | 'completed';

export function McpActivity({ jobs, cancel, busy }: { jobs?: McpJob[]; cancel: (id: string) => void; busy: boolean }) {
  const { t } = useI18n();
  const [filter, setFilter] = useState<ActivityFilter>('all');

  if (!jobs?.length) return null;

  const counts = new Map<string, number>();
  const issues = jobs.filter(job => job.state !== 'completed' && job.state !== 'running');
  const failedJobs = jobs.filter(job => job.state === 'failed');
  const completedJobs = jobs.filter(job => job.state === 'completed');
  const running = jobs.filter(job => job.state === 'running');
  const failures = failedJobs.length;

  for (const job of jobs) {
    const name = t(label(job));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const description = Array.from(counts, ([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(' · ');

  const effectiveFilter: ActivityFilter = issues.length > 0 ? filter : 'all';
  const filteredJobs = effectiveFilter === 'failed'
    ? (failures > 0 ? failedJobs : issues)
    : effectiveFilter === 'completed'
      ? completedJobs
      : jobs;

  return (
    <div className="min-w-0 space-y-2 text-xs text-muted-foreground">
      {running.map(job => {
        const details = parseJobDetails(job);
        return (
          <div key={job.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-blue-500/30 bg-blue-500/5 px-2.5 py-1.5 text-foreground">
            <Loader2 className="size-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400 motion-reduce:animate-none" />
            <span role="status" className="min-w-0 flex-1 truncate font-medium">
              {t(label(job))} · {t('Running')}
            </span>
            {details.target && (
              <code className="max-w-[55%] truncate rounded bg-background/80 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground" title={details.target}>
                {details.target}
              </code>
            )}
            {isCancellableJob(job) && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => cancel(job.id)}>
                {t('Cancel command')}
              </Button>
            )}
          </div>
        );
      })}

      {failures > 0 && (
        <div role="alert" className="space-y-2 rounded-xl border border-destructive/35 bg-destructive/5 p-3">
          <div className="flex items-center gap-2 font-medium text-destructive">
            <CircleAlert className="size-4 shrink-0" />
            <span>
              {failures === 1
                ? t('{count} failed action', { count: failures })
                : t('{count} failed actions', { count: failures })}
            </span>
          </div>
          <div className="space-y-2">
            {failedJobs.map(job => (
              <FailedJobCardRow key={job.id} job={job} />
            ))}
          </div>
        </div>
      )}

      <details data-mcp-activity className="group rounded-lg border border-border/70 bg-card/50">
        <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-lg px-2.5 py-1.5 tabular-nums hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
          <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
          {issues.length ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : !running.length ? (
            <Check className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-blue-600 dark:text-blue-400 motion-reduce:animate-none" />
          )}
          {jobs.length === 1 && issues.length ? (
            <span className="truncate font-medium text-foreground">
              {t(label(jobs[0]))} · {t(jobs[0].state)}
            </span>
          ) : (
            <>
              <span className="shrink-0 font-medium text-foreground">
                {jobs.length === 1 ? t('{count} action', { count: jobs.length }) : t('{count} actions', { count: jobs.length })}
              </span>
              <span className="truncate" title={description}>{description}</span>
              {!!issues.length && (
                <span className="ml-auto shrink-0 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive">
                  {failures ? t('{count} failed', { count: failures }) : t('{count} incomplete', { count: issues.length })}
                </span>
              )}
            </>
          )}
        </summary>

        <div className="border-t border-border/70 px-2.5 pb-2.5 pt-2">
          {issues.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('Filter actions')}>
              {([
                { key: 'all' as const, text: t('All'), count: jobs.length },
                { key: 'failed' as const, text: failures > 0 ? t('Failed') : t('Incomplete'), count: failures > 0 ? failures : issues.length },
                { key: 'completed' as const, text: t('Completed'), count: completedJobs.length },
              ]).map(pill => {
                const active = effectiveFilter === pill.key;
                return (
                  <button
                    key={pill.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setFilter(pill.key)}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${
                      active
                        ? pill.key === 'failed'
                          ? 'bg-destructive text-destructive-foreground'
                          : 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground hover:bg-muted/80 hover:text-foreground'
                    }`}
                  >
                    <span>{pill.text}</span>
                    <span className="opacity-80">{pill.count}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="max-h-96 space-y-1.5 overflow-y-auto pr-1">
            {filteredJobs.map(job => {
              const details = parseJobDetails(job);
              const copyPayload = details.output || details.error || job.result || '';
              return (
                <details
                  key={job.id}
                  className={`rounded-lg border px-2.5 py-1.5 ${
                    job.state === 'failed'
                      ? 'border-destructive/30 bg-destructive/5'
                      : 'border-border/60 bg-background/70'
                  }`}
                >
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-1.5 py-0.5 text-foreground [overflow-wrap:anywhere]">
                    <StatusIcon state={job.state} />
                    <span className="font-medium">{t(label(job))}</span>
                    {details.target && (
                      <code
                        className="max-w-[60%] truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                        title={details.target}
                      >
                        {details.target}
                      </code>
                    )}
                    {details.entryCount !== undefined && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                        {details.entryCount === 1
                          ? t('{count} entry', { count: details.entryCount })
                          : t('{count} entries', { count: details.entryCount })}
                      </span>
                    )}
                    {details.fileCount !== undefined && (
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] tabular-nums text-muted-foreground">
                        {details.fileCount === 1
                          ? t('{count} file', { count: details.fileCount })
                          : t('{count} files', { count: details.fileCount })}
                      </span>
                    )}
                    {details.exitCode !== undefined && (
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                          details.exitCode === 0
                            ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                            : 'bg-destructive/15 text-destructive'
                        }`}
                      >
                        {t('Exit {code}', { code: details.exitCode })}
                      </span>
                    )}
                    {details.truncated && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400">
                        {t('Truncated')}
                      </span>
                    )}
                    <span className="ml-auto shrink-0 text-[11px] capitalize text-muted-foreground">
                      {t(job.state)}
                    </span>
                  </summary>

                  <div className="mt-2 space-y-2 border-t border-border/60 pt-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        {details.error ? t('Error details') : t('Output')}
                      </span>
                      {copyPayload && <CopyTextButton text={copyPayload} label={t('Copy output')} />}
                    </div>
                    {details.error && (
                      <p className="rounded-md border border-destructive/25 bg-destructive/10 px-2.5 py-1.5 text-destructive [overflow-wrap:anywhere]">
                        {details.error}
                      </p>
                    )}
                    {details.output ? (
                      <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-md bg-muted/80 px-2.5 py-2 font-mono text-[11px] leading-relaxed text-foreground [overflow-wrap:anywhere]">
                        {details.output}
                      </pre>
                    ) : !details.error ? (
                      <p className="text-[11px] italic text-muted-foreground">{t('No output recorded.')}</p>
                    ) : null}
                  </div>
                </details>
              );
            })}
          </div>
        </div>
      </details>
    </div>
  );
}

function target(job: McpJob): string {
  const parsed = safeJsonParse(job.args);
  if (!isRecord(parsed)) {
    return job.args?.trim() || job.path?.trim() || '';
  }
  if (job.name === 'workspace_git') {
    const gitCmd = formatGitCommand(parsed);
    if (gitCmd) return gitCmd;
  }
  if (job.name === 'workspace_run_command') {
    if (typeof parsed.command === 'string') {
      if (Array.isArray(parsed.args) && parsed.args.length > 0) {
        return `${parsed.command} ${parsed.args.map(String).join(' ')}`;
      }
      return parsed.command;
    }
  }
  if (!job.readEligible) return JSON.stringify(parsed, null, 2);
  return Object.entries(parsed)
    .map(([key, value]) => {
      const text = Array.isArray(value) ? value.join('\n') : String(value);
      return key === 'path' || key === 'paths' ? text : `${key} = ${text}`;
    })
    .join('\n');
}

export function AllowAllControl({
  busy,
  onConfirm,
  variant = 'outline',
}: {
  busy: boolean;
  onConfirm: (editsOnly?: boolean) => void;
  variant?: 'outline' | 'default';
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);

  if (!confirming) {
    return (
      <Button size="sm" variant={variant} disabled={busy} onClick={() => setConfirming(true)}>
        {t('Allow all for session')}
      </Button>
    );
  }

  return (
    <div role="alert" className="w-full space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
      <p className="leading-5 text-foreground">
        {t('This allows all permitted tools for this chat without asking again, including workspace tools, commands, Git, and delegation/missions within scope. Applies to this current chat only until stopped or re-paired.')}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirming(false)}>
          {t('Cancel')}
        </Button>
        <Button
          size="sm"
          variant="destructive"
          disabled={busy}
          onClick={() => {
            setConfirming(false);
            onConfirm();
          }}
        >
          {t('Confirm allow all')}
        </Button>
        <Button size="sm" variant="outline" disabled={busy}
          title={t('Keep commands, Git and missions under individual review.')}
          onClick={() => { setConfirming(false); onConfirm(true); }}>
          {t('Reads and edits only')}
        </Button>
      </div>
    </div>
  );
}

export function McpReview({ pending, busy, decide, allowReads, allowAll, sessionNotice }: {
  pending: McpJob[];
  busy: boolean;
  decide: (id: string, allow: boolean) => void;
  allowReads?: (ids: string[], session: boolean) => void;
  allowAll?: (ids: string[], editsOnly?: boolean) => void;
  sessionNotice?: string;
}) {
  const { t } = useI18n();
  const current = pending[pending.length - 1];
  const reads = current.readEligible ? pending.filter(job => job.readEligible).reverse() : [];
  const ids = reads.map(job => job.id);
  const displayed = reads.length ? reads : [current];
  const allowAllIds = displayed.filter(job => job.currentContext).map(job => job.id);
  const warning = ['agent_spawn', 'agent_send_message'].includes(current.name)
    ? t('Check the instructions and access level. A CLI worker can act in your workspace.')
    : ['mission_start', 'planning_handoff'].includes(current.name)
    ? t('The default team will run this mission under your workspace policy. Stopping this connection will not stop the mission.')
    : current.name === 'workspace_git'
      ? t('Git commands run in your workspace as your local user. The output is shared with the client.')
      : current.name === 'workspace_run_command'
        ? t('Commands run as your local user. The output is shared with the client.')
        : t('Results are shared with the connected client.');
  return (
    <div className="space-y-2.5 rounded-2xl border border-primary/25 bg-card p-3 text-xs shadow-sm">
      <h2 className="flex items-center gap-2 font-semibold">
        <ShieldCheck className="size-4 text-primary" />
        {t('Review request · {count} pending', { count: pending.length })}
      </h2>
      <ol className="max-h-32 divide-y divide-border overflow-auto rounded-lg border bg-muted/40 px-3">
        {displayed.map(job => (
          <li key={job.id} className="flex flex-wrap items-baseline gap-x-3 py-1.5">
            <strong className="font-medium">{t(label(job))}</strong>
            <pre className="min-w-0 flex-1 basis-48 whitespace-pre-wrap font-mono text-[11px] [overflow-wrap:anywhere]">
              {target(job)}
            </pre>
          </li>
        ))}
      </ol>
      <p className={['workspace_git','workspace_run_command','agent_spawn','mission_start','planning_handoff'].includes(current.name)
        ? 'rounded-lg border-l-2 border-amber-500 bg-amber-500/10 px-2.5 py-2 leading-5'
        : 'leading-5 text-muted-foreground'}>{(reads.length && allowReads && sessionNotice) || warning}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => decide(current.id, false)}>
          {reads.length > 1 ? t('Deny first') : t('Deny')}
        </Button>
        <Button size="sm" variant={reads.length > 1 ? 'outline' : 'default'} disabled={busy} onClick={() => decide(current.id, true)}>
          {reads.length > 1 ? t('Allow first') : t('Allow once')}
        </Button>
        {allowReads && reads.length > 1 && (
          <Button size="sm" disabled={busy} onClick={() => allowReads(ids, false)}>
            {t('Allow {count} reads', { count: ids.length })}
          </Button>
        )}
        {allowReads && !!reads.length && sessionNotice && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => allowReads(ids, true)}>
            {t('Allow reads for session')}
          </Button>
        )}
        {allowAll && allowAllIds.length > 0 && <AllowAllControl key={JSON.stringify(allowAllIds)} busy={busy} onConfirm={editsOnly => allowAll(allowAllIds, editsOnly)} />}
      </div>
    </div>
  );
}
