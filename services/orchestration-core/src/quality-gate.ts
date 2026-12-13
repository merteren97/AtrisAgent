import { redactSensitiveValue } from '@atris-agent-code/event-bus';
import type { TaskSelect } from '@atris-agent-code/database';
import {
  parseQualityResultEnvelope,
  type QualityResultEnvelope,
  type QualityResultVerdict,
} from '@atris-agent-code/domain';

export { parseQualityResultEnvelope, type QualityResultEnvelope, type QualityResultVerdict };

export const MAX_QUALITY_SUMMARY_CHARS = 4_000;

/**
 * Linear-time check for placeholder no-op verification commands (`true`, `echo ok`, `exit 0`)
 * that always succeed without exercising any real build, typecheck, or test suite.
 */
function isTrivialDoneCheckPart(rawPart: string): boolean {
  let normalized = rawPart.trim().toLowerCase();
  while (normalized.endsWith(';')) normalized = normalized.slice(0, -1).trimEnd();
  if (!normalized) return true;
  const tokens = normalized.split(/\s+/);
  const head = tokens[0];
  if (head === 'true' || head === ':' || head === '/bin/true' || head === '/usr/bin/true') {
    return tokens.length === 1;
  }
  if (head === 'echo' || head === 'printf') return true;
  if (head === 'exit') return tokens.length === 1 || (tokens.length === 2 && tokens[1] === '0');
  if (head === 'test' && tokens.length === 4 && tokens[1] === '1' && tokens[2] === '-eq' && tokens[3] === '1') return true;
  if (head === '[' && tokens.length === 3 && tokens[1] === '1' && tokens[2] === ']') return true;
  if (head === 'cmd' && tokens.length === 4 && tokens[1] === '/c' && tokens[2] === 'exit' && tokens[3] === '0') return true;
  if ((head === 'powershell' || head === 'powershell.exe') && tokens.length >= 2 && tokens[tokens.length - 2] === 'exit' && tokens[tokens.length - 1] === '0') {
    return true;
  }
  return false;
}

export function isTrivialDoneCheck(command: string): boolean {
  const trimmed = String(command || '').trim();
  if (!trimmed) return true;
  const parts = trimmed.split(/&&|;|\r?\n/).map((part) => part.trim()).filter(Boolean);
  return parts.length === 0 || parts.every(isTrivialDoneCheckPart);
}

export function validateDoneCheckCommand(command: string): { valid: boolean; reason?: string } {
  const trimmed = String(command || '').trim();
  if (!trimmed) return { valid: false, reason: 'Verification command is empty.' };
  if (isTrivialDoneCheck(trimmed)) {
    return {
      valid: false,
      reason: 'Placeholder no-op verification commands (e.g. true, echo, exit 0) are not accepted as deterministic done checks.',
    };
  }
  return { valid: true };
}

export interface QualityVerdict {
  passed: boolean;
  verdictKind: QualityResultVerdict;
  envBlocked: boolean;
  reason: 'approved' | 'failed' | 'ambiguous' | 'blocked_by_env';
  summary: string;
  findingCount: number;
  findings: string[];
  evidence: string[];
  reviewPackHash?: string;
}

const ENV_BLOCK_PATTERNS: RegExp[] = [
  /\bblocked\s+by\s+(?:policy|sandbox|permission|security)\b/i,
  /\brejected\s*:\s*blocked\s+by\s+policy\b/i,
  /\bMCP\s*(?:error\s*)?-32603\b/i,
  /onay\s+politikas[ıi]\s+nedeniyle/iu,
  /\b(?:sandbox\s+(?:blocked|denied|restriction|policy|prevented|forbids?|error)|blocked\s+(?:by|in)\s+(?:the\s+)?sandbox|read[\s-]?only\s+sandbox)\b/i,
  /\b(?:permission\s+denied|access\s+denied|EACCES|EPERM|operation\s+not\s+permitted)\b/i,
  /\b(?:cannot|can't|unable\s+to|could\s+not|failed\s+to)\s+(?:run|execute|access|inspect)\s+(?:git\s+diff|git\s+status|shell|command|terminal|worktree)\b/i,
  /\b(?:tool\s+execution\s+(?:blocked|denied|rejected)|shell\s+commands?\s+(?:are\s+)?(?:disabled|blocked|denied))\b/i,
  /\b(?:git\s+diff|shell\s+tool|terminal\s+tool)\s+(?:was\s+)?(?:blocked|denied|rejected)\b/i,
];

const CODE_DEFECT_PATTERNS: RegExp[] = [
  /\b(?:test|tests|unit\s+tests?|integration\s+tests?|e2e\s+tests?|spec|specs|build|compile|tsc|typecheck|lint|eslint)\s+(?:failed|failing|error|errors)\b/i,
  /\bfailing\s+(?:unit\s+|integration\s+|e2e\s+)?(?:tests?|checks?|builds?|lint)\b/i,
  /\b(?:syntax|type|runtime|compilation|reference|null\s+pointer|logic|security|regression)\s+(?:error|errors|bug|bugs|defect|defects|issue|issues|vulnerability)\b/i,
  /\b(?:missing\s+(?:validation|error\s+handling|check|test|guard)|changes?\s+requested|revision\s+requested|blocking\s+(?:code|logic|security|test)\s+(?:issue|defect|finding))\b/i,
  /\b(?:failed\s+with\s+\d+\s+errors?|exit\s+code\s+[1-9]\d*|assertion\s+failed|AssertionError|TypeError|SyntaxError|ReferenceError)\b/i,
];

export function hasEnvironmentBlockSignal(text: string): boolean {
  const evaluable = clearNegatedQualitySignals(text);
  return ENV_BLOCK_PATTERNS.some((pattern) => pattern.test(evaluable));
}

export function hasCodeDefectSignal(text: string): boolean {
  const evaluable = clearNegatedQualitySignals(text);
  return CODE_DEFECT_PATTERNS.some((pattern) => pattern.test(evaluable));
}

export function clearNegatedQualitySignals(text: string): string {
  return text
    // Remove ordinary negated failure lists before scanning individual words;
    // e.g. "no test failures or errors" or "no pending issues" is a passing report, not a failure.
    .replace(/\b(?:0|no|without|zero|none)\s+(?:(?:any|all|the|pending|open|remaining|unresolved|test|tests|check|checks|build|builds|lint|validation|validations|blocking|major|critical)\s+)*(?:failures?|errors?|issues?|defects?|problems?|concerns?|blockers?|work|items?|tasks?)(?:\s+(?:and|or)\s+(?:failures?|errors?|issues?|defects?|problems?|concerns?|blockers?))*/gi, ' ')
    .replace(/\b(?:no|without|zero)\s+(?:any\s+)?(?:blocking|major|critical)(?:(?:[,/]\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)(?:blocking|major|critical))*\s+(?:findings?|issues?|defects?|problems?|concerns?|blockers?)\b/gi, ' ')
    .replace(/\b(?:0|no|without|zero)\s+(?:failed|failing)\s+(?:checks?|tests?|builds?|lint(?:ing)?|validations?)\b/gi, ' ')
    .replace(/\b(?:0|no|without|zero)\s+(?:checks?|tests?|builds?|lint(?:ing)?|validations?)\s+(?:failed|failing)\b/gi, ' ')
    .replace(/\b(?:no|without|zero)\s+(?:revision|revisions|change|changes)\s+(?:is\s+|are\s+|was\s+|were\s+)?(?:requested|required|needed)\b/gi, ' ')
    .replace(/\b(?:no|without|zero)\s+(?:(?:test|tests|check|checks|build|builds|command|commands|lint|validation|validations)\s+)?(?:failures?|errors?)(?:\s+(?:or|and|[/,])\s+(?:failures?|errors?))?\b/gi, ' ')
    .replace(/\b(?:no|without|zero)\s+(?:blocking|blocked|blockers?|major|critical|failure|failures|error|errors|pending)\b/gi, ' ')
    .replace(/\b(?:0|none)\s+(?:blocking|major|critical)(?:(?:[,/]\s*(?:(?:and|or)\s+)?|\s+(?:and|or)\s+)(?:blocking|major|critical))*\s+(?:findings?|issues?|defects?|problems?|concerns?|blockers?)\b/gi, ' ')
    .replace(/\b(?:blocking|major|critical)\s+(?:findings?|issues?|defects?|problems?|concerns?|blockers?)\s*(?:[:=(]\s*)?(?:0|none)\b/gi, ' ')
    .replace(/\b(?:0|none)\s+(?:failed|failing|failure|failures|error|errors|issues?|pending)\b/gi, ' ')
    .replace(/\b(?:blocking|major|critical)\s*[:=-]\s*(?:none|no)\b/gi, ' ');
}

export function hasQualityFailureSignal(text: string, allowResolvedFindings = true): boolean {
  const evaluableText = clearNegatedQualitySignals(text)
    // Preserve the rest of each sentence so a later failed check still rejects the pass,
    // while allowing completed-repair statements ("fixed the error") without unresolved modals.
    .replace(/[^.!?\n]+/g, (sentence) => {
      if (
        !allowResolvedFindings
        || !/(?:^\s*|[:\-–—]\s*|,\s*|\band\s+)(?:fixed|resolved|corrected|eliminated|sanitized)\b/i.test(sentence)
        || /\b(?:not|never|unable|cannot|can't|pending|unresolved|still|should|must|needs?|required)\b/i.test(sentence)
      ) {
        return sentence;
      }
      return sentence
        .replace(/\b(?:fixed|resolved|corrected|eliminated)\s+(?:(?:the|a|an|reported|previous|existing|seed|script|syntax|type|runtime|foreign|key|test|build|lint)\s+)*(?:errors?|failures?|defects?|issues?|bugs?)\b/gi, 'resolved finding')
        .replace(/\bto prevent\s+(?:(?:the|a|an|foreign|key|runtime|syntax|type|validation|InvalidDate|NaN|and)\s+)*(?:errors?|failures?)\b/gi, 'preventive fix');
    });

  return [
    /\b(?:revision|revisions|change|changes)\s+(?:is\s+|are\s+)?(?:requested|required|needed)\b/i,
    /\brequest(?:ed)?\s+(?:a\s+)?(?:revision|revisions|change|changes)\b/i,
    /\b(?:cannot|can't|can not|unable to|not enough evidence to|not able to)\s+(?:recommend\s+)?(?:approve|approval|pass|passing)\b/i,
    /\b(?:not|never)\s+(?:approve|approved|approval|pass|passed|passing)\b/i,
    /\b(?:approval|verdict|recommendation)\s*[:=-]?\s*(?:pending|unclear|unknown|none|not available)\b/i,
    /\b(?:no|without|zero)\s+pass(?:ed|es|ing)?\s+(?:was\s+)?(?:reported|provided|given|verdict|result|recommendation)\b/i,
    /\b(?:pass|approval|verdict)\s*[:=-]\s*(?:no|false|fail(?:ed)?|rejected|blocked|pending)\b/i,
    /\b(?:reject(?:ed|s|ion)?|denied|declined|unapproved)\b/i,
    /\b(?:fail(?:ed|s|ure|ures|ing)?)\b/i,
    /\berrors?\b/i,
    /\b(?:did not|didn't|does not|doesn't|not)\s+pass(?:ed|es|ing)?\b/i,
    /\b(?:no|none of the|zero)\s+(?:(?:checks?|tests?|builds?|lint(?:ing)?|validations?)\s+)?pass(?:ed|es|ing)?\b/i,
    /\b(?:blocked|blocking|blockers?)\b/i,
    /\b(?:major|critical)\s+(?:finding|findings|issue|issues|defect|defects|problem|problems|concern|concerns|severity)\b/i,
    /\b(?:finding|findings|issue|issues|defect|defects|problem|problems|concern|concerns)\s+(?:with\s+)?(?:major|critical)\b/i,
    /\bseverity\s*[:=-]?\s*(?:major|critical)\b/i,
    /\b(?:unclear|ambiguous|unknown|indeterminate|inconclusive|pending)\b/i,
    /\b(?:insufficient|not enough)\s+(?:evidence|information)\b/i,
    /\b(?:pass|passed|approve|approved)\s*[?/]\b/i,
    /\bpass\s*(?:\/|or)\s*fail\b/i,
  ].some((pattern) => pattern.test(evaluableText));
}

function collectEnvelopeFindings(envelope: QualityResultEnvelope): string[] {
  const items: string[] = [];
  if (Array.isArray(envelope.findings)) {
    for (const item of envelope.findings) {
      const trimmed = String(item || '').trim();
      if (trimmed) items.push(trimmed);
    }
  }
  if (Array.isArray(envelope.structuredFindings)) {
    for (const finding of envelope.structuredFindings) {
      if (!finding || typeof finding.problem !== 'string' || !finding.problem.trim()) continue;
      const location = finding.file ? `${finding.file}${finding.line ? `:${finding.line}` : ''}` : '';
      const formatted = `[${finding.severity}${finding.category ? `/${finding.category}` : ''}]${location ? ` ${location}:` : ''} ${finding.problem.trim()}`;
      if (!items.includes(formatted)) items.push(formatted);
    }
  }
  return items;
}

export function inferQualityVerdict(
  role: TaskSelect['assignedRole'],
  rawResult: unknown,
): QualityVerdict | null {
  if (role !== 'reviewer' && role !== 'qa') return null;

  const envelope = parseQualityResultEnvelope(rawResult);
  if (envelope === 'invalid' || (envelope && envelope.role !== role)) {
    return {
      passed: false,
      verdictKind: 'inconclusive',
      envBlocked: false,
      summary: 'Invalid or mismatched structured quality result.',
      findingCount: 1,
      findings: ['Invalid or mismatched structured quality result.'],
      evidence: [],
      reason: 'ambiguous',
    };
  }
  if (envelope) {
    const findings = collectEnvelopeFindings(envelope);
    const evidence = (envelope.evidence || []).map((item) => String(redactSensitiveValue(item))).filter(Boolean);
    const detail = [envelope.summary, ...findings, ...(envelope.evidence || [])].join('\n');
    // Evidence is supporting material and commonly contains path names such
    // as `error-boundary.tsx` or raw command output. Only the summary/findings
    // express the quality judgment; scanning evidence creates false failures
    // for an otherwise explicit structured pass.
    const judgment = [envelope.summary, ...findings].join('\n');

    if (envelope.verdict === 'blocked_by_env') {
      return {
        passed: false,
        verdictKind: 'blocked_by_env',
        envBlocked: true,
        reason: 'blocked_by_env',
        summary: String(redactSensitiveValue(detail)).slice(0, MAX_QUALITY_SUMMARY_CHARS),
        findingCount: 0,
        findings: findings.map((item) => String(redactSensitiveValue(item))),
        evidence,
        ...(envelope.reviewPackHash ? { reviewPackHash: envelope.reviewPackHash } : {}),
      };
    }

    if (envelope.verdict === 'inconclusive') {
      const envBlocked = hasEnvironmentBlockSignal(judgment) && !hasCodeDefectSignal(judgment);
      return {
        passed: false,
        verdictKind: envBlocked ? 'blocked_by_env' : 'inconclusive',
        envBlocked,
        reason: envBlocked ? 'blocked_by_env' : 'ambiguous',
        summary: String(redactSensitiveValue(detail)).slice(0, MAX_QUALITY_SUMMARY_CHARS),
        findingCount: envBlocked ? 0 : findings.length,
        findings: findings.map((item) => String(redactSensitiveValue(item))),
        evidence,
        ...(envelope.reviewPackHash ? { reviewPackHash: envelope.reviewPackHash } : {}),
      };
    }

    if (envelope.verdict === 'fail') {
      const structuredBlocking = (envelope.structuredFindings || []).filter((item) => item.blocking);
      const allStructuredEnv = structuredBlocking.length > 0
        && structuredBlocking.every((item) => item.category === 'environment');
      const envBlocked = allStructuredEnv || (hasEnvironmentBlockSignal(judgment) && !hasCodeDefectSignal(judgment));
      if (envBlocked) {
        return {
          passed: false,
          verdictKind: 'blocked_by_env',
          envBlocked: true,
          reason: 'blocked_by_env',
          summary: String(redactSensitiveValue(detail)).slice(0, MAX_QUALITY_SUMMARY_CHARS),
          findingCount: 0,
          findings: findings.map((item) => String(redactSensitiveValue(item))),
          evidence,
          ...(envelope.reviewPackHash ? { reviewPackHash: envelope.reviewPackHash } : {}),
        };
      }
      return {
        passed: false,
        verdictKind: 'fail',
        envBlocked: false,
        reason: 'failed',
        summary: String(redactSensitiveValue(detail)).slice(0, MAX_QUALITY_SUMMARY_CHARS),
        findingCount: Math.max(1, findings.length),
        findings: findings.map((item) => String(redactSensitiveValue(item))),
        evidence,
        ...(envelope.reviewPackHash ? { reviewPackHash: envelope.reviewPackHash } : {}),
      };
    }

    // envelope.verdict === 'pass'
    const contradictory = hasQualityFailureSignal(judgment, true);
    const passed = !contradictory;
    const failureDetails = [envelope.summary, ...findings].filter((text) => hasQualityFailureSignal(text, true));
    const resultSummary = contradictory
      ? `Quality approval was not accepted: the agent reported pass but also reported a failed check or unresolved issue. ${failureDetails.join('\n')}\nResolve the reported issue and rerun the quality gate before applying changes.\n\n${detail}`
      : detail;
    return {
      passed,
      verdictKind: passed ? 'pass' : 'inconclusive',
      envBlocked: false,
      summary: String(redactSensitiveValue(resultSummary)).slice(0, MAX_QUALITY_SUMMARY_CHARS),
      findingCount: passed ? 0 : Math.max(1, findings.length),
      findings: passed ? [] : findings.map((item) => String(redactSensitiveValue(item))),
      evidence,
      reason: passed ? 'approved' : 'ambiguous',
      ...(envelope.reviewPackHash ? { reviewPackHash: envelope.reviewPackHash } : {}),
    };
  }

  const rawText = typeof rawResult === 'string' ? rawResult.trim() : '';
  const safeResult = rawText ? String(redactSensitiveValue(rawText)).slice(0, MAX_QUALITY_SUMMARY_CHARS) : '';

  if (rawText && hasEnvironmentBlockSignal(rawText) && !hasCodeDefectSignal(rawText)) {
    return {
      passed: false,
      verdictKind: 'blocked_by_env',
      envBlocked: true,
      reason: 'blocked_by_env',
      summary: safeResult,
      findingCount: 0,
      findings: [safeResult],
      evidence: [],
    };
  }

  const hasFailure = hasQualityFailureSignal(rawText, true);
  const hasNegatedExplicitPass = /\b(?:no|without|zero)\s+explicit\s+(?:approve|approval|pass|verdict)\b/i.test(rawText);
  const hasExplicitPass = !hasNegatedExplicitPass && (
    /\b(?:approve|approved|approves|pass|passed|passes|passing)\b/i.test(rawText)
    || /\bapproval\s*(?:status\s*)?[:=-]\s*(?:yes|true|granted|approved)\b/i.test(rawText)
  );
  const passed = !hasFailure && hasExplicitPass;
  const reason: QualityVerdict['reason'] = passed ? 'approved' : hasFailure ? 'failed' : 'ambiguous';
  const verdictKind: QualityResultVerdict = passed ? 'pass' : hasFailure ? 'fail' : 'inconclusive';
  const summary = `[legacy_compatibility_fallback] ${safeResult || (role === 'reviewer'
    ? 'No explicit review approval or revision verdict was reported.'
    : 'No explicit QA pass or failure verdict was reported.')}`.slice(0, MAX_QUALITY_SUMMARY_CHARS);

  return {
    passed,
    verdictKind,
    envBlocked: false,
    summary,
    findingCount: passed || !rawText ? 0 : 1,
    findings: passed || !safeResult ? [] : [safeResult],
    evidence: [],
    reason,
  };
}
