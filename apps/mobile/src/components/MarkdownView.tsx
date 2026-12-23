import { Fragment, type ReactNode, useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Code2,
  Copy,
  FileText,
  GitBranch,
  Info,
  Lightbulb,
  ShieldAlert,
} from 'lucide-react';
import { stripAnsi } from '@atris-agent-code/remote';
import { useI18n } from '../i18n';

export interface MarkdownHeading {
  level: 1 | 2 | 3 | 4;
  text: string;
  id: string;
}

export interface MarkdownViewProps {
  content: string;
  sanitizeAnsi?: boolean;
  className?: string;
  onLocalFileLink?: (path: string) => void;
}

type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

type Block =
  | { type: 'heading'; level: 1 | 2 | 3 | 4; text: string; id: string }
  | { type: 'paragraph'; text: string }
  | { type: 'hr' }
  | { type: 'code'; lang: string; code: string }
  | { type: 'blockquote'; alert?: AlertKind; lines: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | {
      type: 'list';
      ordered: boolean;
      items: Array<{ text: string; checked?: boolean }>;
    };

function nextHeadingId(text: string, seen: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .replace(/[`*_~[\]()]/g, '')
      .replace(/[^a-z0-9\u00c0-\u024f\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-') || 'section';
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count + 1}`;
}

export function extractHeadings(markdown: string, sanitizeAnsi = true): MarkdownHeading[] {
  const normalized = (sanitizeAnsi ? stripAnsi(markdown) : markdown).replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const headings: MarkdownHeading[] = [];
  const seen = new Map<string, number>();
  let inFence = false;
  let fenceChar = '';

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const match = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (match) {
      const level = match[1].length as 1 | 2 | 3 | 4;
      const text = match[2].trim();
      headings.push({
        level,
        text,
        id: nextHeadingId(text, seen),
      });
    }
  }

  return headings;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') && !trimmed.includes('-')) return false;
  return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(trimmed);
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isBlockStarter(line: string, nextLine?: string): boolean {
  if (/^\s*(```+|~~~+)/.test(line)) return true;
  if (/^#{1,4}\s+/.test(line)) return true;
  if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  if (line.includes('|') && nextLine !== undefined && isTableSeparator(nextLine)) return true;
  return false;
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  const seenIds = new Map<string, number>();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^\s*(```+|~~~+)\s*([a-zA-Z0-9_-]*)/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = (fenceMatch[2] || '').toLowerCase();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length) {
        if (lines[i].trim().startsWith(fence[0].repeat(3))) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4;
      const text = headingMatch[2].trim();
      blocks.push({ type: 'heading', level, text, id: nextHeadingId(text, seenIds) });
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    // GFM pipe table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, rows });
      continue;
    }

    // Blockquote / GitHub Alert
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      let alert: AlertKind | undefined;
      if (quoteLines.length > 0) {
        const alertMatch = quoteLines[0].match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (alertMatch) {
          alert = alertMatch[1].toLowerCase() as AlertKind;
          if (alertMatch[2]) {
            quoteLines[0] = alertMatch[2];
          } else {
            quoteLines.shift();
          }
        }
      }
      blocks.push({ type: 'blockquote', alert, lines: quoteLines });
      continue;
    }

    // Unordered or task list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const raw = lines[i].replace(/^\s*[-*+]\s+/, '');
        const taskMatch = raw.match(/^\[( |x|X)\]\s+(.*)$/);
        if (taskMatch) {
          items.push({ text: taskMatch[2], checked: taskMatch[1].toLowerCase() === 'x' });
        } else {
          items.push({ text: raw });
        }
        i++;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ text: string; checked?: boolean }> = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push({ text: lines[i].replace(/^\s*\d+\.\s+/, '') });
        i++;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // Paragraph
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStarter(lines[i], lines[i + 1])) {
      paraLines.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
  }

  return blocks;
}

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function normalizeLocalFilePath(raw: string): string {
  let cleaned = raw.trim();
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\//i, '');
  }
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx !== -1) cleaned = cleaned.slice(0, hashIdx);
  const queryIdx = cleaned.indexOf('?');
  if (queryIdx !== -1) cleaned = cleaned.slice(0, queryIdx);
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep raw path when percent-encoding is malformed.
  }
  if (/^\/[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return cleaned;
}

export function isLocalMarkdownPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  if (/^(https?|mailto|javascript|data|tel|blob):/i.test(trimmed)) return false;
  const normalized = normalizeLocalFilePath(trimmed);
  return /\.(md|markdown|mdx)$/i.test(normalized);
}

function isLocalFileHref(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  if (/^(https?|mailto|javascript|data|tel|blob):/i.test(trimmed)) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  return isLocalMarkdownPath(trimmed);
}

const INLINE_TOKEN_RE =
  /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(~~[^~\n]+~~)|(\*[^*\n]+\*|_[^_\n]+_)/g;

function renderInline(
  text: string,
  keyPrefix: string,
  onLocalFileLink?: (path: string) => void,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const key = `${keyPrefix}-${tokenIndex++}`;

    if (match[1]) {
      nodes.push(
        <code key={key} className="md-inline-code">
          {match[1].slice(1, -1)}
        </code>,
      );
    } else if (match[2]) {
      const label = match[3];
      const href = match[4];
      if (isSafeHttpUrl(href)) {
        nodes.push(
          <a key={key} className="md-link" href={href} target="_blank" rel="noopener noreferrer">
            {label}
          </a>,
        );
      } else if (isLocalFileHref(href)) {
        const normalized = normalizeLocalFilePath(href);
        if (onLocalFileLink && isLocalMarkdownPath(href)) {
          nodes.push(
            <button
              key={key}
              type="button"
              className="md-file-pill"
              title={normalized}
              onClick={() => onLocalFileLink(normalized)}
            >
              <FileText size={12} aria-hidden="true" />
              <span>{label}</span>
            </button>,
          );
        } else {
          nodes.push(
            <span key={key} className="md-file-pill md-file-pill--static" title={normalized}>
              <FileText size={12} aria-hidden="true" />
              <span>{label}</span>
            </span>,
          );
        }
      } else {
        nodes.push(label);
      }
    } else if (match[5]) {
      nodes.push(<strong key={key}>{match[5].slice(2, -2)}</strong>);
    } else if (match[6]) {
      nodes.push(<del key={key}>{match[6].slice(2, -2)}</del>);
    } else if (match[7]) {
      nodes.push(<em key={key}>{match[7].slice(1, -1)}</em>);
    }

    lastIndex = INLINE_TOKEN_RE.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard may be unavailable in restricted contexts.
    }
  };

  return (
    <button
      type="button"
      className="md-copy-btn"
      onClick={() => void handleCopy()}
      aria-label={copied ? t('manual.copied') : t('manual.copy')}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      <span>{copied ? t('manual.copied') : t('manual.copy')}</span>
    </button>
  );
}

interface ParsedMermaidEdge {
  from: string;
  label?: string;
  to: string;
}

function detectMermaidType(code: string): string {
  const first = code
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('%%'));
  if (!first) return 'Diagram';
  if (/^(flowchart|graph)\b/i.test(first)) return 'Flowchart';
  if (/^sequenceDiagram\b/i.test(first)) return 'Sequence';
  if (/^stateDiagram/i.test(first)) return 'State';
  if (/^erDiagram\b/i.test(first)) return 'ER';
  if (/^classDiagram\b/i.test(first)) return 'Class';
  return 'Diagram';
}

function cleanMermaidNode(raw: string): string {
  return raw
    .trim()
    .replace(/^([A-Za-z0-9_-]+)\s*[\[\(\{"]+([^\]\)\}"]+)[\]\)\}"]+$/, '$2')
    .replace(/^"|"$/g, '')
    .trim();
}

function parseMermaidEdges(code: string): ParsedMermaidEdge[] {
  const edges: ParsedMermaidEdge[] = [];
  const lines = code.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('%%')) continue;
    const labeled = trimmed.match(/^(.+?)\s*(?:-->|->|->>|-.->|==>)\|([^|]+)\|\s*(.+)$/);
    if (labeled) {
      edges.push({
        from: cleanMermaidNode(labeled[1]),
        label: labeled[2].trim(),
        to: cleanMermaidNode(labeled[3]),
      });
    } else {
      const plain = trimmed.match(/^(.+?)\s*(?:-->|->|->>|-.->|==>)\s*(.+)$/);
      if (plain) {
        const colonIdx = plain[2].indexOf(':');
        if (colonIdx !== -1) {
          edges.push({
            from: cleanMermaidNode(plain[1]),
            to: cleanMermaidNode(plain[2].slice(0, colonIdx)),
            label: plain[2].slice(colonIdx + 1).trim(),
          });
        } else {
          edges.push({
            from: cleanMermaidNode(plain[1]),
            to: cleanMermaidNode(plain[2]),
          });
        }
      }
    }
    if (edges.length >= 24) break;
  }
  return edges;
}

function MermaidCard({ code }: { code: string }) {
  const { t } = useI18n();
  const [showSource, setShowSource] = useState(false);
  const diagramType = useMemo(() => detectMermaidType(code), [code]);
  const edges = useMemo(() => parseMermaidEdges(code), [code]);

  return (
    <div className="md-mermaid-card">
      <div className="md-mermaid-header">
        <span className="md-mermaid-badge">
          <GitBranch size={14} aria-hidden="true" />
          <span>Mermaid · {diagramType}</span>
        </span>
        <div className="md-mermaid-actions">
          <button
            type="button"
            className="md-mermaid-toggle"
            onClick={() => setShowSource((v) => !v)}
          >
            <Code2 size={14} aria-hidden="true" />
            <span>{showSource ? t('manual.diagram') : t('manual.source')}</span>
          </button>
          <CopyButton text={code} />
        </div>
      </div>
      {showSource || edges.length === 0 ? (
        <pre className="md-pre">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="md-mermaid-summary">
          <div className="md-mermaid-edges">
            {edges.map((edge, idx) => (
              <div key={idx} className="md-mermaid-edge">
                <span className="md-mermaid-node">{edge.from}</span>
                <span className="md-mermaid-arrow">
                  {edge.label ? `— ${edge.label} →` : '→'}
                </span>
                <span className="md-mermaid-node">{edge.to}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function AlertBlock({
  kind,
  lines,
  onLocalFileLink,
}: {
  kind: AlertKind;
  lines: string[];
  onLocalFileLink?: (path: string) => void;
}) {
  const icon =
    kind === 'tip' ? (
      <Lightbulb size={15} aria-hidden="true" />
    ) : kind === 'important' ? (
      <AlertCircle size={15} aria-hidden="true" />
    ) : kind === 'warning' ? (
      <AlertTriangle size={15} aria-hidden="true" />
    ) : kind === 'caution' ? (
      <ShieldAlert size={15} aria-hidden="true" />
    ) : (
      <Info size={15} aria-hidden="true" />
    );

  return (
    <aside className={`md-alert md-alert--${kind}`}>
      <div className="md-alert-title">
        {icon}
        <span>{kind.toUpperCase()}</span>
      </div>
      {lines.map((line, idx) => (
        <p key={idx} className="md-p">
          {renderInline(line, `alert-${idx}`, onLocalFileLink)}
        </p>
      ))}
    </aside>
  );
}

export function MarkdownView({
  content,
  sanitizeAnsi = true,
  className = '',
  onLocalFileLink,
}: MarkdownViewProps) {
  const blocks = useMemo(() => {
    const clean = sanitizeAnsi ? stripAnsi(content) : content;
    return parseBlocks(clean);
  }, [content, sanitizeAnsi]);

  return (
    <div className={`md-view ${className}`.trim()}>
      {blocks.map((block, idx) => {
        const key = `b-${idx}`;
        switch (block.type) {
          case 'heading': {
            const cls = `md-h${block.level}`;
            const inner = renderInline(block.text, key, onLocalFileLink);
            if (block.level === 1) return <h1 key={key} id={block.id} className={cls}>{inner}</h1>;
            if (block.level === 2) return <h2 key={key} id={block.id} className={cls}>{inner}</h2>;
            if (block.level === 3) return <h3 key={key} id={block.id} className={cls}>{inner}</h3>;
            return <h4 key={key} id={block.id} className={cls}>{inner}</h4>;
          }
          case 'paragraph':
            return (
              <p key={key} className="md-p">
                {renderInline(block.text, key, onLocalFileLink)}
              </p>
            );
          case 'hr':
            return <hr key={key} className="md-hr" />;
          case 'blockquote':
            if (block.alert) {
              return (
                <AlertBlock
                  key={key}
                  kind={block.alert}
                  lines={block.lines}
                  onLocalFileLink={onLocalFileLink}
                />
              );
            }
            return (
              <blockquote key={key} className="md-blockquote">
                {block.lines.map((line, lIdx) => (
                  <p key={`${key}-${lIdx}`} className="md-p">
                    {renderInline(line, `${key}-${lIdx}`, onLocalFileLink)}
                  </p>
                ))}
              </blockquote>
            );
          case 'list': {
            const hasTasks = block.items.some((item) => item.checked !== undefined);
            const Tag = block.ordered ? 'ol' : 'ul';
            return (
              <Tag
                key={key}
                className={`${block.ordered ? 'md-ol' : 'md-ul'} ${hasTasks ? 'md-task-list' : ''}`.trim()}
              >
                {block.items.map((item, itemIdx) => (
                  <li
                    key={`${key}-${itemIdx}`}
                    className={item.checked !== undefined ? 'md-task-item' : undefined}
                  >
                    {item.checked !== undefined && (
                      <span
                        className={`md-task-box ${item.checked ? 'is-checked' : ''}`.trim()}
                        aria-hidden="true"
                      >
                        {item.checked ? '✓' : ''}
                      </span>
                    )}
                    <span>{renderInline(item.text, `${key}-${itemIdx}`, onLocalFileLink)}</span>
                  </li>
                ))}
              </Tag>
            );
          }
          case 'table':
            return (
              <div key={key} className="md-table-wrap">
                <table className="md-table">
                  <thead>
                    <tr>
                      {block.headers.map((header, hIdx) => (
                        <th key={`${key}-h-${hIdx}`}>
                          {renderInline(header, `${key}-h-${hIdx}`, onLocalFileLink)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr key={`${key}-r-${rIdx}`}>
                        {block.headers.map((_, cIdx) => (
                          <td key={`${key}-r-${rIdx}-c-${cIdx}`}>
                            {renderInline(row[cIdx] ?? '', `${key}-r-${rIdx}-c-${cIdx}`, onLocalFileLink)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case 'code':
            if (block.lang === 'mermaid') {
              return <MermaidCard key={key} code={block.code} />;
            }
            return (
              <div key={key} className="md-code-block">
                <div className="md-code-header">
                  <span className="md-code-lang">{block.lang || 'code'}</span>
                  <CopyButton text={block.code} />
                </div>
                <pre className="md-pre">
                  <code>{block.code}</code>
                </pre>
              </div>
            );
          default:
            return <Fragment key={key} />;
        }
      })}
    </div>
  );
}
