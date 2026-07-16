export type Verdict = 'approve' | 'comment' | 'block';
export type Severity = 'BLOCKING' | 'WARN' | 'NIT';

export interface InlineFinding {
  path: string;
  line: number;
  severity: Severity;
  title: string;
  body: string;
}

export function parseVerdict(message: string): Verdict | null {
  const match = message.match(/VERDICT:\s*(approve|comment|block)/i);
  return match ? (match[1].toLowerCase() as Verdict) : null;
}

export function verdictFromFindings(findings: InlineFinding[]): Verdict {
  if (findings.some(f => f.severity === 'BLOCKING')) return 'block';
  return findings.length ? 'comment' : 'approve';
}

// Pulls the JSON findings block out of the review and returns the remaining Markdown
// as the review summary. Returns null when no block parses cleanly, or when any array
// entry fails validation — in that case the caller posts the raw message as a single
// comment so no finding is ever silently dropped.
export function extractInlineFindings(
  message: string,
): { findings: InlineFinding[]; summary: string } | null {
  const re = /```json\s*\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null = null;
  for (let m = re.exec(message); m !== null; m = re.exec(message)) match = m;
  if (!match) return null;

  let raw: unknown;
  try { raw = JSON.parse(match[1]); } catch { return null; }
  if (!Array.isArray(raw)) return null;

  const findings: InlineFinding[] = [];
  for (const f of raw) {
    if (!f || typeof f !== 'object') return null;
    const path = typeof f.path === 'string' ? f.path.replace(/^\.?\//, '') : '';
    const line = typeof f.line === 'number' && Number.isInteger(f.line) ? f.line : 0;
    const severity = typeof f.severity === 'string' ? f.severity.toUpperCase() : '';
    const title = typeof f.title === 'string' ? f.title.trim() : '';
    const body = typeof f.body === 'string' ? f.body.trim() : '';
    if (!path || line < 1) return null;
    if (severity !== 'BLOCKING' && severity !== 'WARN' && severity !== 'NIT') return null;
    if (!title && !body) return null;
    findings.push({ path, line, severity, title: title || body, body });
  }

  const summary = (message.slice(0, match.index) + message.slice(match.index + match[0].length))
    .replace(/^##\s*Findings\s*$/m, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { findings, summary };
}

// Set of new-file line numbers (added + context lines) per path — the lines GitHub
// accepts for side: RIGHT review comments.
export function commentableRightLines(diff: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  let inHunk = false;
  let newLine = 0;

  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) { current = null; inHunk = false; continue; }
    if (line.startsWith('+++ ')) {
      let p = line.slice(4).trim();
      if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
      if (p === '/dev/null') { current = null; continue; }
      p = p.replace(/^b\//, '');
      current = map.get(p) ?? new Set();
      map.set(p, current);
      inHunk = false;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = parseInt(hunk[1], 10); inHunk = true; continue; }
    if (!current || !inHunk) continue;
    if (line.startsWith('+') || line.startsWith(' ')) {
      current.add(newLine);
      newLine++;
    } else if (line === '' || line.startsWith('\\')) {
      // trailing split artifact / "\ No newline at end of file" — not a content line
    } else if (!line.startsWith('-')) {
      inHunk = false;
    }
  }
  return map;
}

export function renderFindingsMarkdown(findings: InlineFinding[]): string {
  if (!findings.length) return '';
  let out = '\n\n## Findings';
  for (const sev of ['BLOCKING', 'WARN', 'NIT'] as const) {
    const group = findings.filter(f => f.severity === sev);
    if (!group.length) continue;
    out += `\n### [${sev}]\n${group
      .map(f => `- \`${f.path}\`, line ${f.line}: ${f.title}${f.body && f.body !== f.title ? ` ${f.body}` : ''}`)
      .join('\n')}`;
  }
  return out;
}
