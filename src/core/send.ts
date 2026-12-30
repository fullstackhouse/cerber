import { Artifact, Calibration, Comment, Verdict } from "./artifact.js";
import type { ReplyOutcome } from "./gh.js";
import { isOwnPr } from "./own.js";
import { newSideLines } from "./diff.js";
import { sendTreatment } from "./raised.js";
import { withGrade } from "./severity.js";

export type ReviewEvent = "APPROVE" | "COMMENT" | "REQUEST_CHANGES";

export function eventForRecommendation(rec: Verdict["recommendation"]): ReviewEvent {
  return { approve: "APPROVE", comment: "COMMENT", request_changes: "REQUEST_CHANGES" }[
    rec
  ] as ReviewEvent;
}

/**
 * Why Send refuses this event on this PR, or null when it may go.
 *
 * Your own PR takes a comment and nothing else: GitHub refuses an approve or a
 * change request from a PR's author, and GitHub's error after the click is a
 * worse place to learn that than here.
 * A login nobody could fetch refuses nothing; GitHub is still the last word.
 */
export function ownPrRefusal(
  pr: { author: string },
  event: ReviewEvent,
  login: string | null,
): string | null {
  if (event === "COMMENT" || !isOwnPr(pr, login)) return null;
  const what = event === "APPROVE" ? "an approve" : "a change request";
  return `this is your own PR, and GitHub takes no ${what} from its author — send it as a comment`;
}

/** What Send posts by default: the verdict's event, except on your own PR. */
export function defaultSendEvent(
  artifact: Pick<Artifact, "pr" | "verdict">,
  login: string | null,
): ReviewEvent {
  if (isOwnPr(artifact.pr, login)) return "COMMENT";
  return artifact.verdict ? eventForRecommendation(artifact.verdict.recommendation) : "COMMENT";
}

export interface InlineComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export interface ReviewPayload {
  event: ReviewEvent;
  body: string;
  comments: InlineComment[];
  /** Comments that could not be attached inline (no/invalid line) — folded into the body. */
  folded: Comment[];
  /**
   * Findings somebody else already raised, answered in their thread instead of
   * posted again. Posted after the review, one reply each (`postReplies`).
   */
  replies: { commentId: string; replyTo: string; body: string }[];
  /** Findings somebody else already raised and nobody decided to post: left out. */
  held: Comment[];
  /** Head commit the review was drafted against; anchors inline comments there. */
  commitId?: string;
}

function graded(c: Comment): string {
  return withGrade(c.body, c.severity);
}

const collapsed = (title: string, content: string) =>
  `<details><summary>${title}</summary>\n\n${content.trim()}\n\n</details>`;

/**
 * What of the summary stays open on GitHub, and what is collapsed.
 *
 * The PR carries its own description, so the sections retelling it are one
 * click away there. Anything before the first section stays open — that is
 * where a `> [!WARNING]` step sits — and so does ⚠️, which closes the summary.
 * A summary with no sections is already short and stays as it is.
 */
function splitSummary(summary: string): { open: string; collapsed: string } {
  // A `### ` quoted inside a code block is no section, and cutting there would
  // leave the fence open. Blanked at equal length, so the offsets still fit.
  const headings = summary.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?(?:^ {0,3}\1[`~]*[ \t]*$|$(?![\s\S]))/gm, (block) => " ".repeat(block.length));
  const first = headings.search(/^### /m);
  if (first < 0) return { open: summary.trim(), collapsed: "" };
  const risk = headings.search(/^### ⚠/m);
  const end = risk < 0 ? summary.length : risk;
  return {
    open: [summary.slice(0, first).trim(), summary.slice(end).trim()].filter(Boolean).join("\n\n"),
    collapsed: summary.slice(first, end).trim(),
  };
}

/**
 * Build the GitHub review payload from an artifact.
 * Includes every comment that is not dropped, except the ones somebody else
 * already raised: those are held back or answered in that reviewer's thread,
 * as `sendTreatment` says. Comments whose line is not part of the diff (GitHub
 * would reject them) are folded into the review body.
 */
export function buildReviewPayload(artifact: Artifact, event: ReviewEvent): ReviewPayload {
  const active = artifact.comments.filter((c) => c.status !== "dropped");
  const anchorable = newSideLines(artifact.diff);

  const inline: InlineComment[] = [];
  const folded: Comment[] = [];
  const replies: ReviewPayload["replies"] = [];
  const held: Comment[] = [];
  for (const c of active) {
    const treatment = sendTreatment(c);
    if (treatment === "hold") {
      held.push(c);
      continue;
    }
    if (treatment === "reply" && c.alreadyRaised?.where.kind === "thread") {
      replies.push({ commentId: c.id, replyTo: c.alreadyRaised.where.replyTo, body: graded(c) });
      continue;
    }
    // A drifted comment's line number may still exist in the diff, but it now
    // holds different code — posting there would point the author at something
    // the comment was never about.
    if (!c.drifted && c.line != null && anchorable.get(c.path)?.has(c.line)) {
      inline.push({ path: c.path, line: c.line, side: "RIGHT", body: graded(c) });
    } else {
      folded.push(c);
    }
  }

  const parts: string[] = [];
  const summary = splitSummary(artifact.summary);
  if (summary.open) parts.push(summary.open);
  if (folded.length > 0) {
    parts.push("", "## Additional notes", "");
    for (const c of folded) {
      // A drifted comment's line no longer exists, so name it as "was at" —
      // pointing a reader at a line number that moved is worse than no number.
      const at = c.line != null ? `:${c.drifted ? `~${c.line}` : c.line}` : "";
      parts.push(`- \`${c.path}${at}\` — ${graded(c)}`);
    }
  }
  if (summary.collapsed) parts.push("", collapsed("What this PR does", summary.collapsed));
  if (artifact.chapters.length > 0) {
    const chapters = artifact.chapters.map((ch) => `**${ch.title}**\n\n${ch.explanation}`);
    parts.push("", collapsed("Walkthrough", chapters.join("\n\n")));
  }
  parts.push("", "---", "_Reviewed with [cerber](https://github.com/fullstackhouse/cerber) 🐕 — drafted by AI, sent by a human._");

  return {
    event,
    // A body the user wrote by hand replaces the composed one outright,
    // footer and folded notes included: it is the review's own comment, and
    // half-honouring it — keeping a footer they deleted, re-appending notes
    // they cut — would post something nobody wrote. It is not trimmed either,
    // which is not fussiness: a body opening on an indented line is a markdown
    // code block, and trimming it would silently repaint it as a paragraph.
    // Only the composed body is trimmed — the parts above put a blank line in
    // front of it. The composition still runs regardless, because `folded` is
    // what the cockpit uses to say which comments have no line to land on.
    body: artifact.bodyOverride ?? parts.join("\n").trim(),
    comments: inline,
    folded,
    replies,
    held,
    commitId: artifact.pr.headSha || undefined,
  };
}

/** Snapshot of AI-proposal vs human-final, recorded at send time for `cerber stats`. */
export function computeCalibration(artifact: Artifact, event: ReviewEvent): Calibration {
  const ai = artifact.comments.filter((c) => c.origin === "ai");
  return {
    aiRecommendation: artifact.verdict?.recommendation ?? null,
    aiConfidence: artifact.verdict?.confidence ?? null,
    sentEvent: event,
    aiCommentsTotal: ai.length,
    aiCommentsDropped: ai.filter((c) => c.status === "dropped").length,
    aiCommentsEdited: ai.filter((c) => c.editedByUser).length,
    userCommentsAdded: artifact.comments.filter((c) => c.origin === "user").length,
  };
}

/**
 * Write how a Send's replies went onto the comments they answered for. A reply
 * that failed leaves `replied` null, which is what the cockpit reads to say so.
 */
export function recordReplies(artifact: Artifact, outcomes: ReplyOutcome[]): Artifact {
  const posted = new Map(outcomes.filter((o) => o.error === null).map((o) => [o.commentId, o]));
  if (posted.size === 0) return artifact;
  return {
    ...artifact,
    comments: artifact.comments.map((c) => {
      const o = posted.get(c.id);
      return o && c.alreadyRaised ? { ...c, alreadyRaised: { ...c.alreadyRaised, replied: { at: o.at, url: o.url } } } : c;
    }),
  };
}

/** "2 replies did not post: …" — or null when every one did. */
export function describeReplyFailures(outcomes: ReplyOutcome[]): string | null {
  const failed = outcomes.filter((o) => o.error !== null);
  if (failed.length === 0) return null;
  return (
    `${failed.length} ${failed.length === 1 ? "reply" : "replies"} in an existing thread did not post: ` +
    failed.map((o) => o.error).join("; ")
  );
}
