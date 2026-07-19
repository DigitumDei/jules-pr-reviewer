import * as core from '@actions/core';
import * as github from '@actions/github';
import { jules } from '@google/jules-sdk';
import { buildReviewPrompt } from './prompt.js';
import {
  type InlineFinding, type Verdict,
  parseVerdict, verdictFromFindings, extractInlineFindings,
  commentableRightLines, renderFindingsMarkdown,
} from './findings.js';

type FailOn = 'never' | 'blocking' | 'any';

const COMMENT_MARKER = '<!-- jules-pr-reviewer -->';
const VALID_FAIL_ON: FailOn[] = ['never', 'blocking', 'any'];

async function run(): Promise<void> {
  const failOnRaw = core.getInput('fail_on');
  if (!VALID_FAIL_ON.includes(failOnRaw as FailOn)) {
    core.setFailed(`Invalid fail_on: "${failOnRaw}". Must be one of: ${VALID_FAIL_ON.join(', ')}.`);
    return;
  }
  const failOn = failOnRaw as FailOn;
  const skipDrafts = core.getBooleanInput('skip_drafts');
  const skipForks = core.getBooleanInput('skip_forks');
  const skipDependabot = core.getBooleanInput('skip_dependabot');
  const inlineComments = core.getBooleanInput('inline_comments');
  const bypassLabel = core.getInput('bypass_label');
  const statusContext = core.getInput('status_context');
  const extraInstructions = core.getInput('extra_instructions');
  const excludeGlobs = (core.getInput('exclude_paths') || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const rulesFilePath = core.getInput('rules_file');
  const timeoutMinutesRaw = core.getInput('timeout_minutes') || '30';
  const timeoutMinutes = Math.max(1, parseInt(timeoutMinutesRaw, 10) || 30);

  const ctx = github.context;
  if (ctx.eventName === 'pull_request_target') {
    core.setFailed(
      'pull_request_target is not supported — it runs with base-repo write tokens and exposes the action to prompt-injection via attacker-controlled diffs. Use on: pull_request instead.',
    );
    return;
  }
  if (ctx.eventName !== 'pull_request') {
    core.setFailed(`Unsupported event: ${ctx.eventName}. Use on: pull_request.`);
    return;
  }

  const pr = ctx.payload.pull_request;
  if (!pr) {
    core.setFailed('No pull_request payload found.');
    return;
  }

  const owner = ctx.repo.owner;
  const repo = ctx.repo.repo;
  const prNumber = pr.number;
  const headSha: string = pr.head.sha;
  const baseSha: string = pr.base.sha;
  const isDraft: boolean = !!pr.draft;
  const isFork: boolean = pr.head.repo?.full_name !== `${owner}/${repo}`;
  const labels: string[] = (pr.labels || []).map((l: any) => l.name);

  if (isDraft && skipDrafts) { core.info('Skipping draft PR.'); return; }
  if (isFork && skipForks) { core.info('Skipping fork PR (skip_forks=true).'); return; }
  // Dependabot-triggered runs get the Dependabot secrets store, not repository
  // secrets, so jules_api_key would read as empty and fail the required-input
  // check below. Skip before touching secrets.
  if (skipDependabot && pr.user?.login === 'dependabot[bot]') {
    core.info('Skipping Dependabot PR (skip_dependabot=true).');
    return;
  }
  if (labels.includes(bypassLabel)) {
    core.info(`Bypass label "${bypassLabel}" present — skipping review.`);
    return;
  }

  // Read the secrets only after the skip checks: fork PRs don't receive repo secrets,
  // so requiring jules_api_key earlier would fail the job instead of skipping it.
  const apiKey = core.getInput('jules_api_key', { required: true });
  core.setSecret(apiKey);
  const token = core.getInput('github_token', { required: true });

  const octokit = github.getOctokit(token);

  let commentId: number | undefined;

  try {
    try {
      await octokit.rest.repos.createCommitStatus({
        owner, repo, sha: headSha, state: 'pending', context: statusContext,
        description: 'Jules is reviewing this PR…',
      });
    } catch (err) {
      throw wrapPermissionError(err, 'statuses:write', 'createCommitStatus');
    }

    const inProgressBody =
      `${COMMENT_MARKER}\n🤖 **Jules is reviewing this PR.** Results will appear here shortly (typically 2–5 minutes).`;

    let createdId: number;
    try {
      const created = await octokit.rest.issues.createComment({
        owner, repo, issue_number: prNumber, body: inProgressBody,
      });
      createdId = created.data.id;
    } catch (err) {
      throw wrapPermissionError(err, 'pull-requests:write', 'createComment');
    }
    commentId = createdId;

    const diff = await fetchDiff(octokit, owner, repo, pr);

    let rulesFromFile: string | undefined;
    if (rulesFilePath) {
      rulesFromFile = await loadRulesFromBase(octokit, owner, repo, rulesFilePath, baseSha);
    }

    // Drop generated-file diffs BEFORE truncating: a large compiled bundle
    // (e.g. dist/) sorts early in the diff and can consume the entire 80k
    // budget, leaving the reviewer blind to the actual source changes.
    const { text: prunedDiff, note: excludedNote } = excludeFromDiff(diff, excludeGlobs);
    const { text: diffText, truncatedNote } = truncateDiff(prunedDiff, 80_000);
    const diffNote = [excludedNote, truncatedNote].filter(Boolean).join(' ') || undefined;

    const prompt = buildReviewPrompt({
      repoFullName: `${owner}/${repo}`,
      prNumber,
      prTitle: pr.title || '',
      prBody: pr.body || '',
      baseBranch: pr.base.ref,
      headBranch: pr.head.ref,
      diff: diffText,
      diffTruncatedNote: diffNote,
      baseSha,
      headSha,
      checkedOutHead: !isFork,
      extraInstructions: extraInstructions || undefined,
      rulesFromFile,
      inlineFindings: inlineComments,
    });

    const customJules = jules.with({ apiKey });

    core.info('Creating Jules review session…');
    const session = await customJules.session({
      prompt,
      // Check out the PR head so the VM actually contains the code under
      // review ("read the surrounding code" is otherwise pre-change source).
      // Fork branches don't exist in the base repo — fall back to base there.
      source: { github: `${owner}/${repo}`, baseBranch: isFork ? pr.base.ref : pr.head.ref },
      requireApproval: false,
      autoPr: false,
    });
    core.info(`Jules session: ${session.id}`);

    await waitUntilSessionReady(session);

    const reviewMessage = await pollForReview(session as any, timeoutMinutes * 60 * 1000);
    core.info(`Collected review (${reviewMessage.length} chars)`);

    if (!reviewMessage) {
      await markCommentFailed(
        octokit, owner, repo, commentId,
        `Jules did not return a review within ${timeoutMinutes} minutes. Session: \`${session.id}\`. ` +
        `The session may still be running on Jules' side — check https://jules.google.com/session/${session.id}. ` +
        `Consider raising the action's \`timeout_minutes\` input or re-running the workflow.`,
      );
      await setStatus(octokit, owner, repo, headSha, statusContext, 'error', 'Jules did not return a review in time');
      core.setFailed(`Jules returned no review message within ${timeoutMinutes} minutes.`);
      return;
    }

    const parsed = inlineComments ? extractInlineFindings(reviewMessage) : null;
    if (inlineComments && !parsed) {
      core.warning('inline_comments is enabled but the review contained no parseable JSON findings block — posting as a single PR comment instead.');
    }

    const verdict =
      parseVerdict(reviewMessage) ??
      (parsed ? verdictFromFindings(parsed.findings)
              : (/\[BLOCKING\]/.test(reviewMessage) ? 'block' : 'comment'));

    let postedInline = false;
    if (parsed) {
      // Inline comments must anchor to (path, line) pairs present in the diff or GitHub
      // rejects the entire review with a 422 — validate every finding up front.
      const anchors = commentableRightLines(diff);
      const anchored: InlineFinding[] = [];
      const unanchored: InlineFinding[] = [];
      for (const f of parsed.findings) {
        (anchors.get(f.path)?.has(f.line) ? anchored : unanchored).push(f);
      }

      let reviewBody = `${COMMENT_MARKER}\n## 🤖 Jules Review\n\n${parsed.summary}`;
      if (unanchored.length) {
        reviewBody += `\n\n### Findings on lines outside the diff\n${unanchored
          .map(f => `- **[${f.severity}]** \`${f.path}\`, line ${f.line}: ${f.title}\n  ${f.body}`)
          .join('\n')}`;
      }
      reviewBody += `\n\n---\n_Session: \`${session.id}\`_`;

      try {
        await octokit.rest.pulls.createReview({
          owner, repo, pull_number: prNumber,
          commit_id: headSha,
          event: 'COMMENT',
          body: reviewBody,
          comments: anchored.map(f => ({
            path: f.path,
            line: f.line,
            side: 'RIGHT' as const,
            body: `**[${f.severity}]** ${f.title}\n\n${f.body}`,
          })),
        });
        postedInline = true;
        core.info(`Posted review with ${anchored.length} inline comment(s)` +
          (unanchored.length ? ` and ${unanchored.length} finding(s) listed in the body (lines not in diff).` : '.'));

        const placeholderId = commentId;
        commentId = undefined;
        await octokit.rest.issues.deleteComment({ owner, repo, comment_id: placeholderId })
          .catch(() => { commentId = placeholderId; });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        core.warning(`createReview failed — falling back to a single PR comment. (${msg})`);
      }
    }

    if (!postedInline && commentId !== undefined) {
      const content = parsed
        ? `${parsed.summary}${renderFindingsMarkdown(parsed.findings)}`
        : reviewMessage;
      const finalBody =
        `${COMMENT_MARKER}\n## 🤖 Jules Review\n\n${content}\n\n---\n_Session: \`${session.id}\`_`;
      await octokit.rest.issues.updateComment({ owner, repo, comment_id: commentId, body: finalBody });
    }

    const { state, description } = statusFromVerdict(verdict, failOn);
    await setStatus(octokit, owner, repo, headSha, statusContext, state, description);

    core.info(`Verdict: ${verdict}. Status check: ${state}.`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    core.error(`Review failed: ${msg}`);

    if (commentId !== undefined) {
      await markCommentFailed(octokit, owner, repo, commentId, msg).catch(() => {});
    }
    await setStatus(octokit, owner, repo, headSha, statusContext, 'error', truncate(msg, 140))
      .catch(() => {});
    core.setFailed(`Jules PR review failed: ${msg}`);
  }
}

async function fetchDiff(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string, repo: string, pr: any,
): Promise<string> {
  try {
    const res = await octokit.rest.pulls.get({
      owner, repo, pull_number: pr.number, mediaType: { format: 'diff' },
    });
    const data = res.data as unknown;
    if (typeof data === 'string') return data;
  } catch (err) {
    core.warning(`pulls.get diff failed, falling back to compare: ${String(err)}`);
  }
  const compare = await octokit.rest.repos.compareCommitsWithBasehead({
    owner, repo,
    basehead: `${pr.base.sha}...${pr.head.sha}`,
    mediaType: { format: 'diff' },
  });
  const data = compare.data as unknown;
  if (typeof data !== 'string') {
    throw new Error(
      'GitHub returned no diff text (PR may be too large or comparison refused). ' +
      'Action cannot review this PR.',
    );
  }
  return data;
}

async function loadRulesFromBase(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string, repo: string, path: string, baseSha: string,
): Promise<string | undefined> {
  try {
    const file = await octokit.rest.repos.getContent({ owner, repo, path, ref: baseSha });
    if ('content' in file.data && typeof file.data.content === 'string') {
      const content = Buffer.from(file.data.content, 'base64').toString('utf8');
      core.info(`Loaded ${content.length} chars from ${path} at base SHA`);
      return content;
    }
    core.warning(`${path} is not a regular file.`);
    return undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('404') || msg.includes('Not Found')) return undefined;
    core.warning(`Could not load ${path} at base SHA: ${msg}`);
    return undefined;
  }
}

async function setStatus(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string, repo: string, sha: string, context: string,
  state: 'pending' | 'success' | 'failure' | 'error',
  description: string,
): Promise<void> {
  await octokit.rest.repos.createCommitStatus({
    owner, repo, sha, state, context, description,
  });
}

async function markCommentFailed(
  octokit: ReturnType<typeof github.getOctokit>,
  owner: string, repo: string, commentId: number, reason: string,
): Promise<void> {
  const body = `${COMMENT_MARKER}\n⚠️ **Jules PR review failed to complete.**\n\n\`\`\`\n${truncate(reason, 500)}\n\`\`\`\n\nSee the [workflow logs](${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}) for details.`;
  await octokit.rest.issues.updateComment({ owner, repo, comment_id: commentId, body });
}

// Match proper HTTP status codes only. `msg.includes('401')` would false-positive on
// any error message that happens to contain the digits 401/403 as a substring — e.g.
// a Jules session ID like `2076358440166838858` contains `401` at positions 10–12.
function isAuthError(msg: string): boolean {
  return /\b(?:401|403)\b/.test(msg);
}

function wrapPermissionError(err: unknown, needed: string, op: string): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (isAuthError(msg) || msg.includes('Resource not accessible')) {
    return new Error(
      `${op} failed with 403. The github_token likely lacks ${needed}. Add to your workflow:\n` +
      `    permissions:\n      pull-requests: write\n      contents: read\n      statuses: write\n` +
      `(original: ${msg})`,
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

// Sent when the session goes into awaitingUserFeedback: the reviewer asked a
// clarifying question that no human will ever see, so answer it generically.
const UNSTICK_MESSAGE =
  'This is an automated CI pipeline — no human will ever answer you. Do not ask questions or wait for input. ' +
  'Make the most reasonable assumption, note it briefly in the review, and post the complete review in the required output format now.';

async function pollForReview(
  session: {
    id: string;
    hydrate: () => Promise<number>;
    history: () => AsyncIterable<any>;
    info: () => Promise<unknown>;
    send: (prompt: string) => Promise<void>;
  },
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const maxNudges = 2;
  let nudges = 0;
  // Number of agentMessaged activities that existed when we last nudged. The
  // latest of those is the agent's *question*, not a review — after a nudge the
  // state returns to inProgress, so without this floor the next poll would
  // return the stale question as the completed review.
  let staleMessages = 0;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;

    // Check the session state before reading history: a session stuck in
    // awaitingUserFeedback will never produce a review on its own, and the
    // last agentMessaged activity is its question — not a review we should post.
    let state: string | undefined;
    try {
      state = (await session.info() as { state?: string })?.state;
    } catch { /* best-effort — fall through to history polling */ }

    if (state === 'awaitingUserFeedback') {
      if (nudges >= maxNudges) {
        throw new Error(
          `Jules asked for user input and did not resume after ${maxNudges} automated replies. ` +
          `See https://jules.google.com/session/${session.id} for what it asked.`,
        );
      }
      try {
        await session.hydrate();
        let count = 0;
        for await (const a of session.history()) {
          if (a.type === 'agentMessaged') count++;
        }
        staleMessages = Math.max(staleMessages, count);
      } catch { /* keep the previous floor if history is unavailable */ }
      core.warning(`Session is awaiting user feedback — sending automated reply (${nudges + 1}/${maxNudges}).`);
      try {
        await session.send(UNSTICK_MESSAGE);
        // Only a delivered nudge consumes budget — a transient send() failure
        // must not burn an attempt, or two API flakes fail the job unnudged.
        nudges++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (isAuthError(msg)) {
          throw new Error(`Jules API rejected request (${msg}). Check JULES_API_KEY is valid.`);
        }
        core.info(`send() failed (will retry next poll): ${msg}`);
      }
      await new Promise(r => setTimeout(r, 20_000));
      continue;
    }

    try {
      await session.hydrate();
      let count = 0;
      let last = '';
      for await (const a of session.history()) {
        if (a.type === 'agentMessaged') { count++; last = a.message; }
      }
      // Accept a message as the review only when it can't be a pending
      // question: it must be new (past the nudge floor), the session must not
      // be awaiting feedback, and it must either end with the mandated
      // VERDICT line or the session must be completed. This also covers
      // info() failing transiently (state undefined) right after a question
      // was asked — a question has no VERDICT line, so it is never returned.
      if (last && count > staleMessages && state !== 'awaitingUserFeedback') {
        if (/VERDICT:/.test(last) || state === 'completed') {
          core.info(`Got agentMessaged on attempt ${attempt}.`);
          return last;
        }
        core.info(`agentMessaged present but not final yet (attempt ${attempt}, state=${state ?? 'unknown'})…`);
      } else {
        core.info(`No new agentMessaged yet (attempt ${attempt}, ${count} stale)…`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isAuthError(msg)) {
        throw new Error(`Jules API rejected request (${msg}). Check JULES_API_KEY is valid.`);
      }
      core.info(`hydrate/history error (attempt ${attempt}): ${msg}`);
    }
    await new Promise(r => setTimeout(r, 20_000));
  }
  return '';
}

async function waitUntilSessionReady(session: { id: string; info: () => Promise<unknown> }): Promise<void> {
  const maxAttempts = 20;
  let delay = 2000;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      await session.info();
      core.info(`Session ${session.id} is ready after ${i + 1} attempt(s).`);
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isAuthError(msg)) {
        throw new Error(`Jules API rejected request (${msg}). Check JULES_API_KEY is valid.`);
      }
      if (!msg.includes('404')) {
        throw new Error(`Jules session.info() failed: ${msg}`);
      }
      core.info(`Session not yet ready (attempt ${i + 1}/${maxAttempts})…`);
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(delay * 1.5, 15000);
    }
  }
  throw new Error('Session did not become ready within timeout.');
}

function globToRegExp(glob: string): RegExp {
  // Gitignore-style: '**/' matches zero or more directories (so '**/*.map'
  // also matches a root-level 'foo.map'), '**' crosses separators, '*' does not.
  // '**/' is swapped to NUL before the star passes and restored last, after the
  // '?' pass, since its replacement contains both '?' and '*'.
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*+/g, m => (m.length > 1 ? '.*' : '[^/]*'))
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(`^${escaped}$`);
}

function excludeFromDiff(diff: string, globs: string[]): { text: string; note?: string } {
  if (!globs.length) return { text: diff };
  const regexes = globs.map(globToRegExp);
  const sections = diff.split(/^(?=diff --git )/m);
  const kept: string[] = [];
  const excluded: string[] = [];
  for (const section of sections) {
    // Paths containing spaces are quoted by git: diff --git "a/x y" "b/x y"
    const m = section.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/m);
    const path = m?.[2]?.trim();
    if (path && regexes.some(r => r.test(path))) {
      excluded.push(path);
    } else {
      kept.push(section);
    }
  }
  if (!excluded.length) return { text: diff };
  core.info(`Excluded ${excluded.length} generated file(s) from review diff: ${excluded.join(', ')}`);
  return {
    text: kept.join(''),
    note:
      `Diffs for ${excluded.length} generated/excluded file(s) were omitted from the diff below (exclude_paths): ` +
      `${excluded.join(', ')}. These files ARE part of the PR — do NOT flag them as missing or unchanged.`,
  };
}

function truncateDiff(diff: string, maxChars: number): { text: string; truncatedNote?: string } {
  if (diff.length <= maxChars) return { text: diff };
  const text = diff.slice(0, maxChars);
  return {
    text,
    truncatedNote: `The diff was truncated: original ${diff.length} chars, kept first ${maxChars}. Some changes are not visible in the diff above; your review of the visible portion should state this caveat.`,
  };
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

function statusFromVerdict(
  verdict: Verdict,
  failOn: FailOn,
): { state: 'success' | 'failure'; description: string } {
  if (failOn === 'never') {
    return { state: 'success', description: `Review complete (verdict: ${verdict})` };
  }
  if (failOn === 'any') {
    return verdict === 'approve'
      ? { state: 'success', description: 'Approved' }
      : { state: 'failure', description: `Review verdict: ${verdict}` };
  }
  return verdict === 'block'
    ? { state: 'failure', description: 'Blocking issues found' }
    : { state: 'success', description: `Review complete (verdict: ${verdict})` };
}

run().catch(err => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
