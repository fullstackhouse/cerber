import { describe, expect, it } from "vitest";
import { Artifact, Comment, SCHEMA_VERSION } from "./artifact.js";
import { sendTreatment } from "./raised.js";
import { applyRevisions, mergeConcurrentEdits, restoreReview, snapshotReview } from "./revise.js";

function comment(over: Partial<Comment> = {}): Comment {
  return {
    id: "c1",
    path: "src/a.ts",
    line: 10,
    body: "AI wrote this.",
    chapterId: "one",
    severity: null,
    origin: "ai",
    status: "draft",
    editedByUser: false,
    fromChat: false,
    originalLine: null,
    drifted: false,
    alreadyRaised: null,
    ...over,
  };
}

function artifact(over: Partial<Artifact> = {}): Artifact {
  return {
    schemaVersion: SCHEMA_VERSION,
    id: "o/r#1",
    status: "ready",
    createdAt: "2026-08-19T00:00:00Z",
    updatedAt: "2026-08-19T00:00:00Z",
    pr: {
      owner: "o",
      repo: "r",
      number: 1,
      title: "t",
      url: "u",
      author: "a",
      body: "",
      baseRefName: "main",
      headRefName: "f",
      headSha: "abc",
      state: "OPEN",
      isDraft: false,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
    },
    diff: "",
    summary: "The original summary.",
    chapters: [{ id: "one", title: "One", explanation: "Explains one.", files: ["src/a.ts"] }],
    comments: [comment()],
    verdict: { recommendation: "comment", confidence: 70, reasoning: "because" },
    bodyOverride: null,
    run: null,
    sent: null,
    refresh: null,
    priorSends: [],
    filed: null,
    handoff: null,
    raisedCheck: null,
    settledAt: null,
    calibration: null,
    chat: [],
    preChat: null,
    pendingChat: null,
    ...over,
  };
}

const ids = () => {
  let n = 0;
  return () => `new-${++n}`;
};

describe("applyRevisions", () => {
  it("rewrites the summary", () => {
    const r = applyRevisions(artifact(), [{ kind: "summary", body: "What I actually verified." }]);
    expect(r.artifact.summary).toBe("What I actually verified.");
    expect(r.applied).toHaveLength(1);
    expect(r.refused).toHaveLength(0);
  });

  it("replaces the verdict", () => {
    const r = applyRevisions(artifact(), [
      { kind: "verdict", verdict: { recommendation: "approve", confidence: 90, reasoning: "read it" } },
    ]);
    expect(r.artifact.verdict).toEqual({ recommendation: "approve", confidence: 90, reasoning: "read it" });
  });

  it("rewrites a chapter, leaving the fields it did not mention alone", () => {
    const r = applyRevisions(artifact(), [
      { kind: "chapter", chapterId: "one", explanation: "Clearer now." },
    ]);
    expect(r.artifact.chapters[0]).toMatchObject({
      title: "One",
      explanation: "Clearer now.",
      files: ["src/a.ts"],
    });
  });

  it("edits an AI comment", () => {
    const r = applyRevisions(artifact(), [{ kind: "comment-edit", commentId: "c1", body: "Sharper." }]);
    expect(r.artifact.comments[0]!.body).toBe("Sharper.");
    // Rewritten on the user's say-so, so a re-review keeps it.
    expect(r.artifact.comments[0]!.fromChat).toBe(true);
  });

  it("drops a comment by marking it dropped, not by deleting it", () => {
    // Send already reads `status`, and the cockpit strikes a dropped comment
    // through — deleting the row would lose the record that it was ever made.
    const r = applyRevisions(artifact(), [{ kind: "comment-drop", commentId: "c1" }]);
    expect(r.artifact.comments).toHaveLength(1);
    expect(r.artifact.comments[0]!.status).toBe("dropped");
  });

  it("adds a comment as an AI draft", () => {
    const r = applyRevisions(
      artifact(),
      [{ kind: "comment-add", path: "src/b.ts", line: 3, body: "Missed this.", chapterId: null, severity: null }],
      { newId: ids() },
    );
    expect(r.artifact.comments).toHaveLength(2);
    expect(r.artifact.comments[1]).toMatchObject({
      id: "new-1",
      path: "src/b.ts",
      line: 3,
      origin: "ai",
      status: "draft",
      editedByUser: false,
      // Asked for in the conversation, so a re-review keeps it.
      fromChat: true,
    });
  });

  describe("severity", () => {
    it("lands with a comment-add", () => {
      const r = applyRevisions(
        artifact(),
        [{ kind: "comment-add", path: "src/b.ts", line: 3, body: "Broken.", chapterId: null, severity: "blocker" }],
        { newId: ids() },
      );
      expect(r.artifact.comments[1]!.severity).toBe("blocker");
    });

    it("re-grades on a comment-edit that names one", () => {
      const a = artifact({ comments: [comment({ severity: "blocker" })] });
      const r = applyRevisions(a, [
        { kind: "comment-edit", commentId: "c1", body: "Softer.", severity: "nit" },
      ]);
      expect(r.artifact.comments[0]!.severity).toBe("nit");
    });

    it("keeps the grade when a comment-edit does not mention it", () => {
      const a = artifact({ comments: [comment({ severity: "minor" })] });
      const r = applyRevisions(a, [{ kind: "comment-edit", commentId: "c1", body: "Reworded." }]);
      expect(r.artifact.comments[0]!.severity).toBe("minor");
    });

    it("clears the grade when a comment-edit sets it to null — no longer a finding", () => {
      const a = artifact({ comments: [comment({ severity: "minor" })] });
      const r = applyRevisions(a, [
        { kind: "comment-edit", commentId: "c1", body: "Actually just a question?", severity: null },
      ]);
      expect(r.artifact.comments[0]!.severity).toBeNull();
    });
  });

  describe("a finding somebody else already raised", () => {
    const match = (over: Partial<NonNullable<Comment["alreadyRaised"]>> = {}) => ({
      remarkId: "T_1",
      by: "someone",
      at: "2026-08-21T10:00:00.000Z",
      url: null,
      where: { kind: "thread" as const, path: "src/a.ts", line: 10, state: "open" as const, replyTo: "1" },
      reason: "same defect",
      decision: null,
      replied: null,
      others: [],
      ...over,
    });

    it("posts after a rewrite the user asked for, instead of being left out as a duplicate", () => {
      const a = artifact({ comments: [comment({ alreadyRaised: match() })] });
      const r = applyRevisions(a, [
        { kind: "comment-edit", commentId: "c1", body: "Reworded, and it breaks on the second run." },
      ]);
      expect(r.artifact.comments[0]!.alreadyRaised?.decision).toBe("send");
      expect(sendTreatment(r.artifact.comments[0]!)).toBe("post");
    });

    it("leaves the decision alone when the turn only re-grades", () => {
      const a = artifact({ comments: [comment({ alreadyRaised: match(), severity: "nit" })] });
      const r = applyRevisions(a, [
        { kind: "comment-edit", commentId: "c1", body: "AI wrote this.", severity: "blocker" },
      ]);
      expect(r.artifact.comments[0]!.severity).toBe("blocker");
      expect(r.artifact.comments[0]!.alreadyRaised?.decision).toBeNull();
    });
  });

  it("applies several revisions in one turn, in order", () => {
    const r = applyRevisions(
      artifact(),
      [
        { kind: "summary", body: "Rewritten." },
        { kind: "comment-drop", commentId: "c1" },
        { kind: "comment-add", path: "src/b.ts", line: null, body: "File-level.", chapterId: "one", severity: null },
      ],
      { newId: ids() },
    );
    expect(r.artifact.summary).toBe("Rewritten.");
    expect(r.artifact.comments[0]!.status).toBe("dropped");
    expect(r.artifact.comments[1]!.line).toBeNull();
    expect(r.applied).toHaveLength(3);
  });

  describe("the user's own words", () => {
    it("refuses to rewrite a comment the user wrote", () => {
      const a = artifact({ comments: [comment({ origin: "user", body: "Mine." })] });
      const r = applyRevisions(a, [{ kind: "comment-edit", commentId: "c1", body: "Not yours." }]);
      expect(r.artifact.comments[0]!.body).toBe("Mine.");
      expect(r.applied).toHaveLength(0);
      expect(r.refused[0]!.reason).toMatch(/user's own writing/);
    });

    it("refuses to rewrite an AI comment the user edited", () => {
      const a = artifact({ comments: [comment({ editedByUser: true, fromChat: false, body: "My rewrite." })] });
      const r = applyRevisions(a, [{ kind: "comment-edit", commentId: "c1", body: "Undone." }]);
      expect(r.artifact.comments[0]!.body).toBe("My rewrite.");
      expect(r.refused).toHaveLength(1);
    });

    it("refuses to drop the user's comment too", () => {
      const a = artifact({ comments: [comment({ origin: "user" })] });
      const r = applyRevisions(a, [{ kind: "comment-drop", commentId: "c1" }]);
      expect(r.artifact.comments[0]!.status).toBe("draft");
      expect(r.refused[0]!.reason).toMatch(/ask before dropping/);
    });

    it("does it anyway once the user has said so", () => {
      const a = artifact({ comments: [comment({ origin: "user", body: "Mine." })] });
      const r = applyRevisions(a, [{ kind: "comment-edit", commentId: "c1", body: "As asked." }], {
        allowUserComments: true,
      });
      expect(r.artifact.comments[0]!.body).toBe("As asked.");
      expect(r.refused).toHaveLength(0);
    });
  });

  describe("targets that do not exist", () => {
    it("refuses an unknown chapter rather than inventing one", () => {
      const r = applyRevisions(artifact(), [{ kind: "chapter", chapterId: "nope", title: "X" }]);
      expect(r.artifact.chapters).toHaveLength(1);
      expect(r.refused[0]!.reason).toMatch(/no chapter/);
    });

    it("refuses an unknown comment", () => {
      const r = applyRevisions(artifact(), [{ kind: "comment-edit", commentId: "nope", body: "X" }]);
      expect(r.refused[0]!.reason).toMatch(/no comment/);
    });

    it("keeps applying the rest of the turn after a refusal", () => {
      const r = applyRevisions(artifact(), [
        { kind: "comment-edit", commentId: "nope", body: "X" },
        { kind: "summary", body: "Still landed." },
      ]);
      expect(r.artifact.summary).toBe("Still landed.");
      expect(r.applied).toHaveLength(1);
      expect(r.refused).toHaveLength(1);
    });
  });

  it("leaves the input artifact untouched", () => {
    const a = artifact();
    applyRevisions(a, [{ kind: "summary", body: "Changed." }]);
    expect(a.summary).toBe("The original summary.");
  });
});

describe("mergeConcurrentEdits", () => {
  // A turn takes minutes. The cockpit stays live, so the user can be editing
  // while the answer is still being written.
  const before = () => artifact({ comments: [comment({ id: "c1", body: "AI wrote this." })] });

  it("keeps a comment the user edited while the turn was running", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const current = artifact({ comments: [comment({ id: "c1", body: "The user's own rewrite.", editedByUser: true })] });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.comments[0]!.body).toBe("The user's own rewrite.");
  });

  it("lets the turn's rewrite decide a match that is still undecided on disk", () => {
    // The match is the check's and comes from disk; the rewrite is still the
    // user asking for these words, so the duplicate stops holding them back.
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const undecided = {
      remarkId: "T_1",
      by: "someone",
      at: "2026-08-21T10:00:00.000Z",
      url: null,
      where: { kind: "thread" as const, path: "src/a.ts", line: 10, state: "open" as const, replyTo: "1" },
      reason: "same defect",
      decision: null,
      replied: null, others: [],
    };
    const current = artifact({ comments: [comment({ id: "c1", alreadyRaised: undecided })] });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.comments[0]!.body).toBe("The turn's rewrite.");
    expect(merged.comments[0]!.alreadyRaised).toMatchObject({ remarkId: "T_1", decision: "send" });
    expect(sendTreatment(merged.comments[0]!)).toBe("post");
  });

  it("re-decides nothing when a send landed while the turn ran", () => {
    // A sent review is a record of what was posted; the rewrite rule is off
    // there, as it is on the PATCH route and in the check's own fold.
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const undecided = {
      remarkId: "T_1",
      by: "someone",
      at: "2026-08-21T10:00:00.000Z",
      url: null,
      where: { kind: "thread" as const, path: "src/a.ts", line: 10, state: "open" as const, replyTo: "1" },
      reason: "same defect",
      decision: null,
      replied: null, others: [],
    };
    const current = artifact({
      status: "sent",
      sent: { at: "2026-08-21T11:00:00.000Z", event: "COMMENT", url: null, auto: false },
      comments: [comment({ id: "c1", alreadyRaised: undecided })],
    });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.comments[0]!.alreadyRaised?.decision).toBeNull();
    // The turn's words still land — it is the decision that is off, not the edit.
    expect(merged.comments[0]!.body).toBe("The turn's rewrite.");
  });

  it("keeps a match the check found, and your decision on it, under the turn's rewrite", () => {
    // The check folds onto the disk on its own; the turn's copy of the comment
    // predates it, and taking the turn's body must not take its stale match.
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const match = {
      remarkId: "T_1",
      by: "someone",
      at: "2026-08-21T10:00:00.000Z",
      url: null,
      where: { kind: "thread" as const, path: "src/a.ts", line: 10, state: "open" as const, replyTo: "1" },
      reason: "same defect",
      decision: "reply" as const,
      replied: null, others: [],
    };
    const raisedCheck = { at: "2026-08-21T10:01:00.000Z", checkingSince: null, remarks: ["T_1"], findings: ["c1"], error: null };
    const current = artifact({ comments: [comment({ id: "c1", alreadyRaised: match })], raisedCheck });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.comments[0]!.body).toBe("The turn's rewrite.");
    expect(merged.comments[0]!.alreadyRaised).toEqual(match);
    expect(merged.raisedCheck).toEqual(raisedCheck);
  });

  it("does not hand a review back after you gave it away mid-turn", () => {
    // A turn revises a draft; it never moves a review request. One that landed
    // while the turn ran has already told GitHub somebody else is reviewing
    // this, so restoring the pre-turn `null` would erase the only local record
    // of it — on a row whose request has genuinely moved.
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const handed = { at: "2026-08-21T10:03:00.000Z", to: "maks", withdrewYours: true, note: null };
    const merged = mergeConcurrentEdits(
      b,
      after,
      artifact({ comments: [comment({ id: "c1" })], handoff: handed }),
    );
    expect(merged.handoff).toEqual(handed);
  });

  it("does not undo a send that landed while the turn ran", () => {
    // Send does not wait for a turn. Restoring the turn's pre-send `null`
    // would leave `status: "sent"` with no `sent`, and the "already sent"
    // guard would let the same review go to GitHub a second time.
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const sent = { at: "2026-08-21T11:00:00.000Z", event: "APPROVE" as const, url: "https://github.com/o/r/pull/1#pullrequestreview-2", auto: false };
    const priorSends = [{ at: "2026-08-20T09:00:00.000Z", event: "COMMENT" as const, url: "https://github.com/o/r/pull/1#pullrequestreview-1", auto: false }];
    const calibration = {
      aiRecommendation: "approve" as const,
      aiConfidence: 70,
      sentEvent: "APPROVE" as const,
      aiCommentsTotal: 1,
      aiCommentsDropped: 0,
      aiCommentsEdited: 0,
      userCommentsAdded: 0,
    };
    const current = artifact({
      status: "sent",
      sent,
      priorSends,
      calibration,
      comments: [comment({ id: "c1" })],
    });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.status).toBe("sent");
    expect(merged.sent).toEqual(sent);
    expect(merged.priorSends).toEqual(priorSends);
    expect(merged.calibration).toEqual(calibration);
  });

  it("keeps the settledAt of a review marked reviewed while the turn ran", () => {
    // The stamp travels with the status: the fold already keeps the user's
    // `reviewed`, and without its date the poll cannot tell which side of the
    // settle a later review request falls on.
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const current = artifact({
      status: "reviewed",
      settledAt: "2026-08-21T10:05:00.000Z",
      comments: [comment({ id: "c1" })],
    });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.status).toBe("reviewed");
    expect(merged.settledAt).toBe("2026-08-21T10:05:00.000Z");
  });

  it("takes the turn's rewrite when the user did not touch it", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const merged = mergeConcurrentEdits(b, after, artifact({ comments: [comment({ id: "c1" })] }));
    expect(merged.comments[0]!.body).toBe("The turn's rewrite.");
  });

  it("keeps a comment the user dropped while the turn was running", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "Sharper." },
    ]);
    const current = artifact({ comments: [comment({ id: "c1", status: "dropped" })] });
    expect(mergeConcurrentEdits(b, after, current).comments[0]!.status).toBe("dropped");
  });

  it("does not resurrect a comment the user deleted while the turn was running", () => {
    // Delete removes the row outright (unlike drop, which marks it), so the
    // turn's copy is the only one left — pushing it back would undo the
    // deletion, which is exactly what this function exists to prevent.
    const b = before();
    const merged = mergeConcurrentEdits(b, b, artifact({ comments: [] }));
    expect(merged.comments).toEqual([]);
  });

  it("keeps a comment the user added while the turn was running", () => {
    const b = before();
    const current = artifact({
      comments: [comment({ id: "c1" }), comment({ id: "mine", origin: "user", body: "Spotted this." })],
    });
    const merged = mergeConcurrentEdits(b, b, current);
    expect(merged.comments.map((c) => c.id)).toEqual(["c1", "mine"]);
  });

  it("keeps a file the user marked as viewed while the turn was running", () => {
    const b = before();
    const viewed = { "src/a.ts": "0badf00d" };
    expect(mergeConcurrentEdits(b, b, artifact({ viewed })).viewed).toEqual(viewed);
  });

  it("keeps a comment the turn added", () => {
    const b = before();
    const { artifact: after } = applyRevisions(
      b,
      [{ kind: "comment-add", path: "src/b.ts", line: 1, body: "New.", chapterId: null, severity: null }],
      { newId: ids() },
    );
    const merged = mergeConcurrentEdits(b, after, artifact({ comments: [comment({ id: "c1" })] }));
    expect(merged.comments.map((c) => c.id)).toEqual(["c1", "new-1"]);
  });

  it("keeps a severity the user set while the turn was running", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "The turn's rewrite." },
    ]);
    const current = artifact({ comments: [comment({ id: "c1", severity: "blocker" })] });
    const merged = mergeConcurrentEdits(b, after, current);
    expect(merged.comments[0]!.severity).toBe("blocker");
    expect(merged.comments[0]!.body).toBe("AI wrote this.");
  });

  it("carries the turn's severity when the user left the comment alone", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [
      { kind: "comment-edit", commentId: "c1", body: "Rewritten.", severity: "minor" },
    ]);
    const merged = mergeConcurrentEdits(b, after, artifact({ comments: [comment({ id: "c1" })] }));
    expect(merged.comments[0]!.severity).toBe("minor");
  });

  it("keeps a queue status the user set while the turn was running", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [{ kind: "summary", body: "x" }]);
    const current = artifact({ ...b, status: "reviewed" });
    expect(mergeConcurrentEdits(b, after, current).status).toBe("reviewed");
  });

  it("keeps a verdict override the user set, when the turn did not touch the verdict", () => {
    const b = before();
    const { artifact: after } = applyRevisions(b, [{ kind: "summary", body: "x" }]);
    const mine = { recommendation: "approve" as const, confidence: 70, reasoning: "because" };
    const merged = mergeConcurrentEdits(b, after, artifact({ ...b, verdict: mine }));
    expect(merged.verdict).toEqual(mine);
  });

  it("keeps a send body the user wrote while the turn was running", () => {
    // A turn never writes one, so whatever the artifact says now is the user's.
    const b = before();
    const { artifact: after } = applyRevisions(b, [{ kind: "summary", body: "Rewritten." }]);
    const current = artifact({ ...b, bodyOverride: "My own words." });
    expect(mergeConcurrentEdits(b, after, current).bodyOverride).toBe("My own words.");
  });

  it("takes the turn's verdict when the turn did revise it", () => {
    const b = before();
    const theirs = { recommendation: "request_changes" as const, confidence: 80, reasoning: "found one" };
    const { artifact: after } = applyRevisions(b, [{ kind: "verdict", verdict: theirs }]);
    const merged = mergeConcurrentEdits(b, after, artifact({ ...b, verdict: null }));
    expect(merged.verdict).toEqual(theirs);
  });

  it("takes the turn's summary, chapters and verdict", () => {
    // Only comments are editable in the cockpit while a turn runs, so the rest
    // of the review has no concurrent writer to lose to.
    const b = before();
    const { artifact: after } = applyRevisions(b, [{ kind: "summary", body: "The turn's summary." }]);
    const merged = mergeConcurrentEdits(b, after, artifact({ summary: "stale" }));
    expect(merged.summary).toBe("The turn's summary.");
  });
});

describe("snapshot and restore", () => {
  it("puts the review back the way it was", () => {
    const before = artifact();
    const snap = snapshotReview(before, "2026-08-19T01:00:00Z");
    const { artifact: after } = applyRevisions(before, [
      { kind: "summary", body: "Argued into something else." },
      { kind: "comment-drop", commentId: "c1" },
    ]);
    const back = restoreReview(after, snap);
    expect(back.summary).toBe("The original summary.");
    expect(back.comments[0]!.status).toBe("draft");
  });

  it("keeps the conversation when the review is reset", () => {
    // Reset undoes the edits, not the argument that produced them — otherwise
    // you lose the reasoning along with the result.
    const snap = snapshotReview(artifact(), "2026-08-19T01:00:00Z");
    const chatted = artifact({
      summary: "Changed.",
      chat: [{ id: "t1", role: "user", at: "x", body: "hi", refs: [], revisions: [], refused: [], costUsd: null }],
    });
    expect(restoreReview(chatted, snap).chat).toHaveLength(1);
  });
});
