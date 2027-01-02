import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import type { ManualAgent, ManualMessage, ManualQuestion } from './manual-conversations';
import type { ManualSwarmSummary } from './manual-antigravity-bridge';
import { sanitizePublicText } from './manual-tool-normalizer';
import { redactSecrets } from './usage-limits-service';

const execFileAsync = promisify(execFile);
const MAX_ARCHIVED_HANDOFFS_PER_AGENT = 10;

export type HandoffDensity = 'compact' | 'balanced' | 'detailed';

export interface HandoffChangedFile {
  path: string;
  status: string;
}

export interface ManualHandoffPackInput {
  agent: ManualAgent;
  dataDir: string;
  messages: ManualMessage[];
  questions?: ManualQuestion[];
  changedFiles?: HandoffChangedFile[];
  swarm?: ManualSwarmSummary;
  density?: HandoffDensity;
  targetRuntimeType?: string;
  targetModelName?: string;
  extraInstructions?: string;
  includeChangedFiles?: boolean;
  includeSwarm?: boolean;
  includeGit?: boolean;
  persistArchive?: boolean;
  locale?: 'tr' | 'en';
}

export interface ManualHandoffPack {
  handoffId: string;
  sourceAgentId: string;
  sourceAgentName: string;
  sourceRuntimeType: string;
  sourceModel: string;
  generatedAt: string;
  density: HandoffDensity;
  brief: string;
  archivePath?: string;
  stats: {
    messageCount: number;
    userTurns: number;
    assistantTurns: number;
    changedFileCount: number;
    swarmWorkerCount: number;
    briefChars: number;
    estimatedTokens: number;
    gitBranch?: string;
    recentCommits: string[];
    linkedPlanPath?: string;
  };
  highlights: {
    primaryGoal: string;
    latestUserPrompt: string;
    latestAssistantSummary: string;
    changedFiles: HandoffChangedFile[];
    pendingQuestions: string[];
    swarmHighlights: string[];
  };
}

interface DensityBudget {
  recentUsers: number;
  recentAssistants: number;
  userChars: number;
  assistantChars: number;
  goalChars: number;
  maxChangedFiles: number;
  maxSwarmEntries: number;
  maxBriefChars: number;
}

const DENSITY_BUDGETS: Record<HandoffDensity, DensityBudget> = {
  compact: {
    recentUsers: 2,
    recentAssistants: 1,
    userChars: 420,
    assistantChars: 900,
    goalChars: 450,
    maxChangedFiles: 12,
    maxSwarmEntries: 5,
    maxBriefChars: 4200,
  },
  balanced: {
    recentUsers: 4,
    recentAssistants: 3,
    userChars: 650,
    assistantChars: 1400,
    goalChars: 700,
    maxChangedFiles: 25,
    maxSwarmEntries: 10,
    maxBriefChars: 8500,
  },
  detailed: {
    recentUsers: 6,
    recentAssistants: 5,
    userChars: 1000,
    assistantChars: 2200,
    goalChars: 1000,
    maxChangedFiles: 40,
    maxSwarmEntries: 16,
    maxBriefChars: 15000,
  },
};

export function normalizeHandoffDensity(value: unknown): HandoffDensity {
  if (value === 'compact' || value === 'balanced' || value === 'detailed') return value;
  return 'balanced';
}

function cleanText(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const sanitized = sanitizePublicText(redactSecrets(raw), maxChars + 64) ?? '';
  const normalized = sanitized
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function oneLine(raw: unknown, maxChars: number): string {
  return cleanText(raw, maxChars + 40).replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function runtimeLabel(kind: string): string {
  if (kind === 'codex') return 'Codex';
  if (kind === 'antigravity') return 'Antigravity';
  if (kind === 'claude_code') return 'Claude Code';
  if (kind === 'opencode') return 'OpenCode';
  return kind;
}

function detectLinkedPlanPath(messages: readonly ManualMessage[]): string | undefined {
  const pattern = /(?:^|[\s(`"'[])([^\s`"')\]<>]*\.atris-plans[\\/][^\s`"')\]<>]*plan\.md)/i;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const match = pattern.exec(messages[i].text || '');
    if (match?.[1]) return oneLine(match[1], 240);
  }
  return undefined;
}

async function inspectGitState(cwd: string): Promise<{ branch?: string; recentCommits: string[] }> {
  if (!cwd || !fs.existsSync(cwd)) return { recentCommits: [] };
  const opts = { cwd, timeout: 2000, encoding: 'utf8' as const, windowsHide: true, maxBuffer: 256 * 1024 };
  let branch: string | undefined;
  let recentCommits: string[] = [];
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], opts);
    const rawBranch = stdout.trim();
    if (rawBranch && rawBranch !== 'HEAD') branch = oneLine(rawBranch, 120);
  } catch {
    return { recentCommits: [] };
  }
  try {
    const { stdout } = await execFileAsync('git', ['log', '-3', '--oneline', '--no-decorate'], opts);
    const rawLog = stdout.trim();
    if (rawLog) {
      recentCommits = rawLog
        .split(/\r?\n/)
        .map(line => oneLine(line, 140))
        .filter(Boolean)
        .slice(0, 3);
    }
  } catch {
    recentCommits = [];
  }
  return { branch, recentCommits };
}

function writeHandoffArchive(dataDir: string, agentId: string, handoffId: string, markdown: string): string | undefined {
  try {
    if (!dataDir) return undefined;
    const safeAgentId = agentId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeAgentId) return undefined;
    const dir = path.join(dataDir, 'manual-sessions', safeAgentId, 'handoffs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `${handoffId}.md`);
    fs.writeFileSync(filePath, markdown, { encoding: 'utf8', mode: 0o600 });
    // Prune oldest archives to keep per-agent disk footprint bounded.
    try {
      const files = fs.readdirSync(dir)
        .filter(name => name.startsWith('handoff-') && name.endsWith('.md'))
        .map(name => ({ name, mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const stale of files.slice(MAX_ARCHIVED_HANDOFFS_PER_AGENT)) {
        fs.rmSync(path.join(dir, stale.name), { force: true });
      }
    } catch { /* ignore pruning errors */ }
    return filePath;
  } catch {
    return undefined;
  }
}

export async function buildManualHandoffPack(input: ManualHandoffPackInput): Promise<ManualHandoffPack> {
  const density = normalizeHandoffDensity(input.density);
  const budget = DENSITY_BUDGETS[density];
  const tr = input.locale === 'tr';
  const handoffId = `handoff-${randomUUID().slice(0, 12)}`;
  const generatedAt = new Date().toISOString();

  const userMessages = input.messages.filter(m => m.role === 'user' && m.text.trim().length > 0);
  const assistantMessages = input.messages.filter(m => m.role === 'assistant' && !m.failed && m.text.trim().length > 0);

  const primaryGoal = userMessages.length ? cleanText(userMessages[0].text, budget.goalChars) : '';
  const latestUserPrompt = userMessages.length ? cleanText(userMessages[userMessages.length - 1].text, budget.userChars) : '';
  const latestAssistantSummary = assistantMessages.length ? cleanText(assistantMessages[assistantMessages.length - 1].text, budget.assistantChars) : '';

  const recentUsers = userMessages.slice(-budget.recentUsers).map(m => cleanText(m.text, budget.userChars));
  const recentAssistants = assistantMessages.slice(-budget.recentAssistants).map(m => cleanText(m.text, budget.assistantChars));

  // Detect any failed or still-running tools in the final assistant turn so the new agent verifies instead of replaying blindly.
  const verifyTools: string[] = [];
  const lastAssistantWithTools = [...input.messages].reverse().find(m => m.role === 'assistant' && Array.isArray(m.tools) && m.tools.length > 0);
  if (lastAssistantWithTools?.tools) {
    for (const tool of lastAssistantWithTools.tools) {
      if (tool.status === 'failed' || tool.status === 'running') {
        const label = oneLine(`${tool.name}${tool.summary ? `: ${tool.summary}` : ''} (${tool.status})`, 140);
        if (label && !verifyTools.includes(label)) verifyTools.push(label);
      }
      if (verifyTools.length >= 6) break;
    }
  }

  const pendingQuestions: string[] = [];
  for (const group of input.questions ?? []) {
    for (const q of group.questions ?? []) {
      const prompt = oneLine(q.question, 220);
      if (prompt) pendingQuestions.push(prompt);
    }
  }

  const allChangedFiles = input.includeChangedFiles === false
    ? []
    : (input.changedFiles ?? [])
        .filter(f => typeof f.path === 'string' && f.path.trim().length > 0)
        .map(f => ({ path: oneLine(f.path, 260), status: oneLine(f.status || 'modified', 24) || 'modified' }));
  const shownChangedFiles = allChangedFiles.slice(0, budget.maxChangedFiles);

  const swarmHighlights: string[] = [];
  let swarmWorkerCount = 0;
  if (input.includeSwarm !== false && input.swarm) {
    for (const member of input.swarm.members ?? []) {
      if (member.role === 'coordinator') continue;
      swarmWorkerCount += 1;
      if (swarmHighlights.length < budget.maxSwarmEntries) {
        const summary = oneLine(member.task || member.statusMessage || member.threadTitle || member.state, 140);
        swarmHighlights.push(`${oneLine(member.name, 60)} [${oneLine(member.outcome || member.state, 24)}]${summary ? ` — ${summary}` : ''}`);
      }
    }
    for (const sub of input.swarm.subagents ?? []) {
      swarmWorkerCount += 1;
      if (swarmHighlights.length < budget.maxSwarmEntries) {
        const summary = oneLine(sub.task || sub.state, 140);
        swarmHighlights.push(`${oneLine(sub.role, 60)} [${oneLine(sub.outcome || sub.state, 24)}]${summary ? ` — ${summary}` : ''}`);
      }
    }
  }

  const git = input.includeGit === false ? { recentCommits: [] } : await inspectGitState(input.agent.cwd);
  const linkedPlanPath = detectLinkedPlanPath(input.messages);
  const extraNote = cleanText(input.extraInstructions, 2000);

  const sourceLabel = `${oneLine(input.agent.name, 80)} (${runtimeLabel(input.agent.runtimeType)} · ${oneLine(input.agent.model, 80)})`;
  const targetLabel = input.targetRuntimeType
    ? `${runtimeLabel(input.targetRuntimeType)}${input.targetModelName ? ` · ${oneLine(input.targetModelName, 80)}` : ''}`
    : '';

  const lines: string[] = [];
  lines.push(tr
    ? `# Oturum Devri — ${sourceLabel}`
    : `# Session Handoff — ${sourceLabel}`);
  lines.push(tr
    ? `Önceki oturumdan (${sourceLabel}) devralıyorsun${targetLabel ? ` → Hedef: ${targetLabel}` : ''}. Önce çalışma alanının güncel durumunu doğrula; tamamlanmış değişiklikleri veya komutları körü körüne tekrarlama, kaldığımız yerden devam et.`
    : `You are taking over from ${sourceLabel}${targetLabel ? ` → Target: ${targetLabel}` : ''}. Verify current workspace state first; do not blindly replay completed writes or commands—continue cleanly from where the previous agent stopped.`);

  if (extraNote) {
    lines.push('');
    lines.push(tr ? '## Kullanıcının Devir Notu' : '## User Handoff Focus');
    lines.push(extraNote);
  }

  if (primaryGoal) {
    lines.push('');
    lines.push(tr ? '## Ana Hedef' : '## Primary Goal');
    lines.push(primaryGoal);
  }

  if (recentUsers.length > 1 || (recentUsers.length === 1 && recentUsers[0] !== primaryGoal)) {
    lines.push('');
    lines.push(tr ? '## Son Kullanıcı Talimatları' : '## Recent User Requests');
    recentUsers.forEach((reqText, idx) => {
      lines.push(`${idx + 1}. ${reqText}`);
    });
  }

  if (recentAssistants.length) {
    lines.push('');
    lines.push(tr ? '## Önceki Ajanın Son İlerleme & Yanıtları' : '## Previous Agent Progress & Decisions');
    recentAssistants.forEach((replyText, idx) => {
      lines.push(`### ${tr ? `Adım ${idx + 1}` : `Update ${idx + 1}`}`);
      lines.push(replyText);
    });
  }

  if (pendingQuestions.length) {
    lines.push('');
    lines.push(tr ? '## Bekleyen Açık Sorular / Onaylar' : '## Pending Open Questions / Decisions');
    for (const q of pendingQuestions) lines.push(`- ${q}`);
  }

  if (verifyTools.length) {
    lines.push('');
    lines.push(tr ? '## Önce Doğrulanacak Yarım/Başarısız İşlemler' : '## Unverified / Failed Operations to Check First');
    for (const item of verifyTools) lines.push(`- ${item}`);
  }

  const workspaceMeta: string[] = [];
  workspaceMeta.push(`- ${tr ? 'Çalışma dizini' : 'Working directory'}: \`${oneLine(input.agent.cwd, 260)}\``);
  if (git.branch) workspaceMeta.push(`- Git branch: \`${git.branch}\``);
  if (git.recentCommits.length) {
    workspaceMeta.push(`- ${tr ? 'Son commitler' : 'Recent commits'}: ${git.recentCommits.map(c => `\`${c}\``).join(' · ')}`);
  }
  if (linkedPlanPath) {
    workspaceMeta.push(`- ${tr ? 'Bağlı plan' : 'Linked plan'}: \`${linkedPlanPath}\``);
  }
  lines.push('');
  lines.push(tr ? '## Çalışma Alanı & Git Durumu' : '## Workspace & Git State');
  lines.push(...workspaceMeta);

  if (shownChangedFiles.length) {
    lines.push('');
    lines.push(tr
      ? `## Değişen Dosyalar (${allChangedFiles.length})`
      : `## Changed Files (${allChangedFiles.length})`);
    for (const file of shownChangedFiles) {
      lines.push(`- [${file.status}] \`${file.path}\``);
    }
    if (allChangedFiles.length > shownChangedFiles.length) {
      lines.push(tr
        ? `- … ve ${allChangedFiles.length - shownChangedFiles.length} dosya daha`
        : `- … and ${allChangedFiles.length - shownChangedFiles.length} more files`);
    }
  }

  if (swarmHighlights.length) {
    lines.push('');
    lines.push(tr
      ? `## Alt Ajan / Swarm Özeti (${swarmWorkerCount})`
      : `## Subagent / Swarm Summary (${swarmWorkerCount})`);
    for (const entry of swarmHighlights) lines.push(`- ${entry}`);
  }

  let brief = lines.join('\n').trim();
  const archivePath = input.persistArchive === true
    ? writeHandoffArchive(input.dataDir, input.agent.id, handoffId, brief + '\n')
    : undefined;
  if (brief.length > budget.maxBriefChars) {
    const suffix = archivePath
      ? (tr
          ? `\n\n… (Özet kısaltıldı. Tam devir kaydı: \`${archivePath}\`)`
          : `\n\n… (Truncated to fit budget. Full handoff record: \`${archivePath}\`)`)
      : '\n\n…';
    brief = brief.slice(0, Math.max(200, budget.maxBriefChars - suffix.length)).trimEnd() + suffix;
  }

  const estimatedTokens = Math.max(1, Math.round(brief.length / 3.8));

  return {
    handoffId,
    sourceAgentId: input.agent.id,
    sourceAgentName: input.agent.name,
    sourceRuntimeType: input.agent.runtimeType,
    sourceModel: input.agent.model,
    generatedAt,
    density,
    brief,
    ...(archivePath ? { archivePath } : {}),
    stats: {
      messageCount: input.messages.length,
      userTurns: userMessages.length,
      assistantTurns: assistantMessages.length,
      changedFileCount: allChangedFiles.length,
      swarmWorkerCount,
      briefChars: brief.length,
      estimatedTokens,
      ...(git.branch ? { gitBranch: git.branch } : {}),
      recentCommits: git.recentCommits,
      ...(linkedPlanPath ? { linkedPlanPath } : {}),
    },
    highlights: {
      primaryGoal,
      latestUserPrompt,
      latestAssistantSummary,
      changedFiles: shownChangedFiles,
      pendingQuestions,
      swarmHighlights,
    },
  };
}
