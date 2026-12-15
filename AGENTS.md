# AGENTS.md

Cerber: AI code-review cockpit. Claude reviews PRs into local JSON artifacts;
the user walks through them in a local React cockpit. **Hard rule: nothing
reaches GitHub without a deliberate human act, and only three things ever do:
(a) an explicit, user-confirmed Send — which, for a finding somebody else
already raised, may answer in their thread instead of opening a second one,
but only where you chose that on the finding, (b) daemon auto-send that the user
explicitly enabled with --auto-send — approve-only, confidence-threshold-gated,
every decision logged to autosend.ndjson, and (c) a handoff — one confirmed
click that moves the review request to somebody else, posts the note saying so,
and, only if you ticked the box for it, sends the draft along as a COMMENT
review through Send's own composition, thread replies you chose included.
Auto-send can never hand off or reply in a thread, and a handoff never forms a
verdict. No pending reviews, no reactions, and reviewing itself is read-only.**

## Product principles

- Fewest clicks wins every tie. A capability ships **on by default with a switch
  to turn it off**, never off with a switch to turn it on — source-backed
  review, the checkout, poll and auto-review all landed that way. The single
  deliberate exception is the GitHub write path: Send stays a human click,
  auto-send stays opt-in, and a handoff is a dialog you fill in rather than a
  button that fires.
- Never ship a default that half-works. If the obvious path (open cerber → see
  the PRs awaiting you, drafts already written) needs a manual step to be
  useful, the default is wrong; fix the default instead of documenting the step.
- Don't re-ask for a confirmation the user just gave. A second "are you sure" on
  the action they requested is friction wearing safety's coat.
- Secure by default, and don't offer the insecure shape at all. Where safety and
  convenience genuinely collide, cerber refuses the unsafe option outright
  rather than shipping it behind a warning (see the repo-trust refusal below).
- Review prose is written for someone who has NOT read the diff: plain words,
  effect before mechanism ("a code block was never closed, so everything after
  it displayed as code" — not the parser-level account). It is also shaped
  rather than poured: past two paragraphs a summary breaks into fixed sections
  (🎯 problem, 🔧 fix, 🧭 impact, 🧩 how the pieces fit, 🔍 details, ⚠️ worth
  knowing — drop the ones with nothing to say, and a small PR gets no headings
  at all), anything someone must do by hand before the merge or deploy opens
  the summary as a `> [!WARNING]` alert instead of waiting in ⚠️ (the cockpit
  draws GitHub's alerts the way GitHub does, in `web/src/Markdown.tsx`), the
  verdict is
  one lead sentence then bullets, and a comment leads with the finding on its
  own line. Summary and verdict split the work rather than overlap: the
  summary describes the PR, the verdict alone carries the review's own
  verification ("ran the tests", "couldn't check X") — neither retells the
  other, and the cockpit shows the summary first. 🧭 says what merging does and
  who sees what change; 🧩, for a PR adding a flow or changing how parts work
  together, even inside one module, zooms through the C4 levels it changes in
  `mermaid` flowcharts, which GitHub draws itself
  and the cockpit draws on demand (`web/src/diagrams.ts`). The rules live in
  `src/runner/prompt.ts` and were tuned against real reviews — change them
  from evidence, not taste.
- Findings are graded `blocker | minor | nit`; only a blocker blocks approval,
  and an ungraded comment is not a finding (a question, a note) — never
  "unknown severity". Grades assume the finding is true: doubt lives in the
  verdict's reasoning, never in a softened grade. Once anything is graded the
  verdict follows from the worst finding still standing, with nothing in
  between: a blocker → request changes, none → approve. "I take no position"
  is the same hedge as a softened grade, one field over — if something would
  stop you approving, that is a blocker, so grade it. A comment verdict is
  left for the one review that rule cannot reach: the one that graded nothing
  at all and only asks questions. Severity is advisory — no code derives or
  enforces the verdict from it; the cockpit only points out when they
  disagree — but the blocker count is shown wherever there is room for it (the
  review's chip, the queue's strip), because that is the fact a reader can
  check the verdict against. Confidence is the other half and a different
  claim: how sure the review is of *itself* — findings real, grades right,
  nothing worth blocking missed — never whether the PR should merge, which the
  verdict already answers. It rides along wherever the verdict is shown, and
  is spelled out ("72% sure of the findings") beside the findings it is about.
  It is also the auto-send threshold's dial. The grade is rendered from the field, never written into the
  body: one badge (`src/core/severity.ts`) opens the comment's own text in the
  cockpit, on GitHub and in the export, so a comment reads the same in all
  three — and the grade survives GitHub, where a chip would not exist.

## Architecture

`docs/lifecycle.md` is the reference for the statuses, the queue's visibility
rules, filing/archiving, and the re-review guards. Keep it true when you change
any of them — it names the files each rule lives in.

`SPEC.md` is the RFC-style specification of the whole product — schemas,
lifecycle, tool policy, the send path, in normative language. A PR that
changes behavior the spec describes updates the spec in the same PR; a
divergence you find but don't fix goes in its Appendix B rather than being
left unwritten. Code and tests win when they disagree.


- `src/core/` — artifact schema (zod, versioned — the contract between AI and
  cockpit), state store (`~/.cerber/reviews/*.json`, plain JSON, no DB),
  gh client (shells out to `gh`, no tokens handled — and holds all three
  writes, each named as what it is; `fetchAssignableUsers` is the read behind
  the handoff's suggestions, and uses `assignees` rather than `collaborators`
  because only the first works without push access), diff utils,
  re-anchoring (`anchor.ts`/`refresh.ts` — pulls a review onto a newer head by
  matching each comment's line *text*, never a fuzzy guess; `supersede` there
  is the other half: the sends a re-review has replaced, kept as a record
  rather than dropped), review revision
  (`revise.ts` — applies a chat turn's edits, refuses the user's own comments,
  and folds a finished turn onto whatever the artifact says now), source checkouts
  (`checkout.ts` — shallow `refs/pull/N/head` clone per PR under `~/.cerber/src`;
  an LRU cache of 8, evicted as reviews run, reclaimable with `cerber prune`),
  trust rules (`trust.ts` — `@login`, `@org/team`, `@org/*`; people only, no
  way to trust a repo; denials win), the per-review history
  (`history.ts` — appended by `saveArtifact` itself, never by its callers, so
  no write path can forget it; a watchlist of what changed, who wrote it from
  an ambient `withWriter`, and `noteHistory` for the decisions that changed
  nothing) and settings
  (`config.ts` — `~/.cerber/config.json`, zod-validated, written by the CLI and
  the cockpit's settings screen)
- `src/runner/` — review prompt + headless `claude -p --output-format
  stream-json` runner (rides the user's login; prompt on stdin; validate output
  with zod, retry once on bad JSON; `progress.ts` turns the run's own events
  into the plain-English lines the cockpit and the logs show while it works). Runs inside the PR checkout with `Read`/`Grep`/`Glob`
  only; `--no-source` reviews the diff alone, with every tool off and an empty cwd.
  `chat.ts` is one turn of a conversation about a finished draft: it resumes the
  review's own session (`run.sessionId`, captured from `claude -p`), re-clones an
  evicted checkout so resume is whole, and revises the artifact directly
- `src/server/` — Hono API + static cockpit serving, plus the inbox loop
  (`daemon.ts`, on by default in `serve`): polls PRs awaiting review into
  `awaiting` stub artifacts, drafts a review for each unless
  auto-review is off for its repo (`daemon.autoReview`, overridden per repo
  either way by `daemon.autoReviewRepos` — `core/autoreview.ts`) or the PR
  asked only a team of yours and `daemon.autoReviewTeamRequests` is off. Your own
  open PRs come in through a second `author:@me` search and are never drafted,
  announced, filed, reopened or auto-sent, and Send takes only a comment there
  (`isOwnPr` in `core/own.ts`; `docs/lifecycle.md` §5). It archives merged/closed PRs, and files a draft
  under settled once GitHub has moved past it without cerber's help. Three
  reasons, most-telling first (`filed.reason`): you submitted a review there
  (`fetchOwnReview`), you commented and nobody has answered since
  (`lastWordOfYours`), or nobody is asking any more. Someone answering your
  comment deliberately files nothing — that reply is addressed to you.
  `run.trigger` spares a draft you asked for after having spoken; the
  withdrawal reason is stricter still (poll-written drafts only, and it
  confirms against the PR with `fetchReviewRequests` before acting, because
  there its only evidence is a search index's silence). The poll also does the
  reverse (`reopenIfAskedAgain`, `reopenIfAskedInWords`): a settled row comes
  back when someone asked for you *again* after you settled it — the one thing
  that reopens a `reviewed`/`skipped` row, since your skip answered whatever
  was open at the time and cannot have answered a later ask. It turns on
  `settledAt` dating the decision and the newer of two asks: the last
  `REVIEW_REQUESTED_EVENT` naming you, and the last comment naming you
  (`lastMentionOfYou`) — because "@you this is ready for another look" is the
  same ask and GitHub has no event for it. The button is read first and spares
  the second call; a row GitHub has stopped asking about (you reviewed on
  github.com) gets the comment check alone, off the state-refresh leash. Team
  requests and team mentions never count, because this undoes a decision of
  yours, and neither do bots or your own comments. Config's `daemon`
  block is re-read every poll, so cockpit toggles apply without a restart.
  Each poll also publishes what it found (`status.awaiting`): the queue filters
  on what you settled locally, which stops matching what GitHub asks you for the
  moment you skip a PR, so the cockpit needs the list to name the awaiting PRs
  its own filters are hiding rather than claim there are none. Each entry also
  carries whose move it is, read from the PR conversation (`classifyReply`) —
  an open request only means you never pressed GitHub's review button, not that
  anyone is blocked on you. Bots are excluded, and a read that fails reports
  `unknown` rather than guessing silence at someone who did reply.
  Each piece of news about a PR is also announced once on this machine — at most
  two, "nobody is drafting this" and "here is the draft" (`core/notify.ts` —
  `notify-send` on Linux, quiet where there is neither): the cockpit's own bell
  needs a live, permitted tab, so it is silent exactly when the user is furthest
  from cerber. The tap goes out when the row is worth coming back for
  (`isNews`), not when it arrives — with auto-review on that is the draft
  landing, and the notice leads with what it found, because a tap onto "no run
  yet" spends the walk back for nothing and the moment there was finally
  something to read would pass in silence. A PR nobody is drafting (auto-review
  off, a run that failed) is announced as it lands, since that is all the news
  there will be — and a run that dies before it owns the artifact is written
  onto the row as `failed`, so "nothing is coming" is a fact both bells can
  read rather than one the poll keeps to itself. `notified` on the artifact is
  the ledger, and absent ≠ null: null is "owed a tap", a record is "told, and
  what was said", absent is a row nobody meant to announce — so a restart
  re-announces nothing and an upgrade announces no backlog. It is stamped even
  when the toggle is off, so switching it on doesn't deliver a quiet week all
  at once. It records *what* was said because a failed run is retried on the
  next poll: a row told "nobody drafted this" is news again once a draft
  exists (`pendingNews`), while one already announced as drafted stays quiet
  however its next re-review ends — a PR you were told about is not news for
  getting worse. The cockpit's bell says the same with a draft-specific
  seen-key. Clicking the tap opens the review, which on macOS is why cerber
  builds its own `Cerber.app` under `~/.cerber` and posts through that: a
  notification can only open the app that posted it, and `osascript`'s belong to
  Script Editor. macOS drops one silently unless the bundle has a stable
  identifier, a signature that survived the plist edits, and a home
  LaunchServices will register — the fallback for any of that failing is the
  plain `osascript` tap
- `src/core/raised.ts` + `src/runner/raised.ts` — findings somebody else
  already raised on the PR. The review is written **blind** to existing
  comments (anchoring, and they are third-party text) and compared afterwards:
  `fetchPriorRemarks` reads the threads (with resolution, which only GraphQL
  has) and review bodies of everyone but you and the author, bots included; a
  small model with no tools judges "same defect?" in one call; the match lands
  on the comment as `alreadyRaised`. The check runs at the end of every review,
  on opening a review in the cockpit, and after a chat turn that added a
  finding — incrementally (`raisedCheck` lists what was compared), so with
  nothing new it is one GitHub read and no model call. `sendTreatment` is the
  one rule Send and the cockpit share: undecided is left out, except on a
  resolved thread, which posts; the user can drop it, send it anyway, or reply
  in their thread. Nothing is ever dropped without the user — and rewriting a
  finding is the user (`rewriteFinding`): undecided means nobody looked at the
  duplicate, so an edit by hand or through the chat decides it to post, since
  what would go up is their words and not the ones the check compared
- `src/cli/` — commander CLI (`review`, `list`, `serve`)
- `web/` — Vite + React cockpit; imports shared diff utils from `../src/core/diff`.
  `notify.ts` is the arrival bell: it polls the queue from every screen and
  raises a desktop notification for PRs this browser has never seen, on the same
  `isNews` timing the daemon uses — a row held back for its draft is not
  recorded as seen either, or the announcement would be spent on the silence.
  Browser state, not config — the permission is the browser's, so the switch and
  the announced-keys record live in localStorage beside it. It stands down when
  the daemon announces on this same machine (`daemonAnnouncesHere`), so one
  PR is one popup; a cockpit served from a non-loopback host keeps ringing,
  since that machine's tap lands where nobody is looking. `favicon.ts` is the
  quiet half of the same job: a dot on the tab icon while the inbox holds
  anything, re-derived on every read of the queue (`fetchReviews`) so no screen
  can leave it stale. `theme.ts` is the light/dark pin: the stylesheet's tokens
  are `light-dark()` pairs that follow the machine on their own, and a pin is
  browser state beside the bell's, applied before paint by `index.html`.
  `mdblocks.ts` turns a markdown file's patch back into the
  document, in blocks that keep their source line numbers — a file the PR adds
  opens that way, since there the diff is the file with `+` in front of every
  line, and the block numbers are what let the review's comments stay where
  they point. A file the PR edits stays a diff (the change is the point) and
  says, when read, that it is only the hunks: removals are not in a document,
  so the reading view marks the changed blocks, marks where lines were taken
  out between them, counts the lines it skipped, and keeps the diff one click
  away

## Conventions

- TypeScript strict, ESM (NodeNext in src/, bundler in web/)
- State files are user-editable: read defensively, write atomically (tmp+rename)
- Zero config: ride existing `gh`/`claude` logins, degrade gracefully
- `pnpm typecheck && pnpm test` must pass before commit
- Before changing CI (workflows, runners, shards, triggers), read [dev-costs](docs/dev-costs.md); a change adding recurring CI cost states its weekly cost and basis in the PR body.
- Conventional commits — they drive the release: every green merge to `main`
  runs semantic-release, so `feat:` ships a minor and `fix:` a patch. Never
  hand-bump `version`, and never let anything but CI cut a tag or a release.
  The one exception is recovering a half-finished release: deleting stranded
  refs so CI can re-cut them, or creating the GitHub release npm already has a
  version for. That is for a human, or an agent the user has explicitly asked, working through `.releaserc.md` — which never deletes a tag whose version is already on the registry. Never on your own initiative, and never a step
  the runbook does not list. The committed
  `version` is the sentinel `0.0.0-development` and stays that way — the real
  one is written on the way to the registry, never committed back, because the
  release may not push to `main`. Don't "fix" the sentinel, and don't add
  `@semantic-release/git` back to do it for you; `.releaserc.md` says why.

## Don'ts

- Don't add GitHub write calls outside the four that exist: Send
  (`submitReview`, plus `replyInThread` for the findings you marked "reply in
  their thread" — posted by `postReplies` after the review, never on their own
  and never by auto-send), and a handoff's two (`handOffReview`,
  `postIssueComment`). A fifth needs the hard rule at the top of this file
  rewritten in the same PR, not bent — and it has to be the shape those are:
  one human click, nothing inferred, and the panel saying what will happen
  before it does. A handoff's note is a plain
  issue comment on purpose: `pulls/…/reviews` with a COMMENT event looks the
  same in the thread and is a review everywhere that counts one, and only Send
  may speak as a review.
- Don't let a handoff form a verdict, and don't let it post the draft by
  itself. It can carry the draft — that is what the box is for, and it goes
  through `buildReviewPayload`/`submitReview` rather than a second composition —
  but always as COMMENT, because handing a PR over hands the judgement over with
  it. And the box stays off by default: a handoff is reachable from a row nobody
  opened, where the draft is whatever the poll wrote, so defaulting it on would
  publish an unread review under the user's name. That is the one place a
  capability here does not ship on-by-default, and the reason is the same one
  Send exists for.
- Don't add a database or config wizard — plain files, zero config. Settings
  are one JSON file with a zod schema and sane defaults; absent must keep
  working, and every field must be hand-editable
- Don't handle API keys — `gh` and `claude` own auth
- A re-review replaces the AI's draft, not the user's comments. Theirs — written,
  rewritten by hand, or added/rewritten through the chat (`fromChat`) — are
  carried onto the new head (`carryYours`, re-anchored by line text) at the
  claim *and* in the fold, so success, failure and a comment written mid-run
  all keep them. A push from the author is not the user's decision, and the
  chat transcript survives naming them. Don't carry on one path only.
- Don't let a re-review discard a *decision*, on any path it can take. Its
  result is folded onto whatever the artifact says now (`mergeRunResult`)
  rather than written over it, so a send stands and the chat is kept. The one
  decision a re-review may take *over* is the send it is replacing — because
  replacing the draft is the only way back into a sent review — and even that
  is kept rather than dropped: the claim files it under `priorSends`
  (`supersede`), so `sent` goes on meaning "this draft is the one on GitHub"
  and the surfaces that could post a second review (Send's note, auto-send,
  a handoff's draft box) can all still see the first.
  `reviewed` and `skipped` survive a new push
  (`SETTLED_BY_YOU` in `review.ts`), because a row dragged back into the inbox
  every time the author pushes is cerber overruling you, and a settle or a send
  that lands mid-run outlives the run. Only `ready` and `sent` track the head —
  against `run.reviewedSha`, the commit the AI actually read, never `pr.headSha`,
  which a refresh moves forward whenever a draft is merely opened. The way back
  in is the re-review button, which forces. A chat turn is held to a stricter
  line than a re-review — it refuses to rewrite the user's own comments, and
  its result is folded onto the current artifact (`mergeConcurrentEdits`)
  rather than overwriting whatever they edited while the turn ran. The
  difference is deliberate: a re-review is asking for a new draft, a chat turn
  is asking for an edit to this one
- Don't put a second control over one decision. What Send posts follows the
  verdict and the verdict buttons are right above it, so the cockpit has no
  "send as…" switch beside the button — the way to post an approve is to say
  the review approves. The summary is cerber's own reading of the PR, not
  something to hand-edit; the body that posts is the thing worth editing.
- Don't let what posts drift from what the cockpit shows without saying so.
  The GitHub body is composed from the draft (summary, walkthrough, the
  comments that can't post inline, footer). The one exception is a body the
  user wrote by hand in the send panel (`bodyOverride`) — it replaces the
  composed one outright, footer included, and every line of that panel that
  describes the payload has to say which of the two is about to post.
- Don't add an accept step to a revision the user asked for. The chat agent
  writes the draft directly; Send is where a human vouches for what reaches
  GitHub, and one pre-chat snapshot is the way back. A per-turn undo is
  propose/accept machinery wearing a different name
- Don't start an AI run without claiming `runner/inflight` — the daemon's timer
  and the cockpit's button both write the same artifact file
- Don't hold an HTTP request open for an AI run. A review and a chat turn both
  take minutes: they start detached, answer `202`, and put their state on the
  artifact (`status: running`, `pendingChat`) for the cockpit to poll — failures
  included, since there is no response left to hand them to. A held request dies
  at a reverse proxy's read timeout and tells the user it broke while the run
  quietly succeeds
- Don't show the review run what others already said on the PR, and don't
  let cerber drop a finding because somebody else raised it. The comparison
  happens after the review (`runner/raised.ts`), and a match only changes what
  Send does by default — the user decides
- Don't give the review run a tool it doesn't need. The default run reads and
  nothing else, and treats everything in the checkout as untrusted PR content
  rather than instructions. Only a PR the user trusted (`config.json`, `--trust`)
  gets Bash — and never Edit/Write: a review reads and runs, it doesn't fix
- Don't let a run hold GitHub credentials. Bash plus a stored credential would
  make "nothing reaches GitHub without a Send" a request rather than a fact:
  the fetch credential is per-command, and the run's env blanks the tokens,
  disables git's global *and* system config (`GIT_CONFIG_NOSYSTEM`), and closes
  ssh (no agent, no default identity). It is not a sandbox — say so rather than
  implying one
- Don't let anything but the user grant trust. Not the PR, not its author's
  association, not a heuristic — trust is a claim about people, stated up front
- Don't let a repo stand in for the people who can open PRs against it. A repo
  takes PRs from anyone, so cerber refuses repo-shaped trust rules outright
  rather than qualifying them; a failed membership lookup means "not a member"
- Don't make the checkout a precondition — it's on by default, but if git or
  `gh` can't produce one, log it and review the diff alone
