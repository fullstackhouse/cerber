import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * The release is the one thing here that cannot fail on a pull request. It runs
 * only on the merge to `main`, where a mistake costs a release rather than a red
 * check — which is how v0.35.0 came to be lost. These are the checks that run on
 * the PR instead. `.releaserc.md` has the reasoning behind each of them.
 */
const require = createRequire(import.meta.url);
const root = (name: string): URL => new URL(`../${name}`, import.meta.url);
const read = (name: string): string => readFileSync(root(name), "utf8");
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const releaserc = JSON.parse(read(".releaserc.json")) as Record<string, unknown> & {
  plugins: (string | [string, unknown])[];
};
const manifest = require("../package.json") as {
  version: string;
  release?: unknown;
  scripts: Record<string, string>;
};

const pluginName = (p: string | [string, unknown]): string => (Array.isArray(p) ? p[0] : p);

describe("release config", () => {
  /**
   * Everything below reads `.releaserc.json`, so first prove that is the file
   * semantic-release reads. It resolves config through `cosmiconfig("release")`
   * with the default search places, which try `package.json` and then
   * `.releaserc` *before* `.releaserc.json` — so either of those would shadow
   * it, leaving these assertions inspecting a file nothing loads while the live
   * config re-added the plugin below.
   */
  it("is loaded from the file these tests check", () => {
    expect(
      manifest.release,
      "a `release` key in package.json outranks .releaserc.json; see .releaserc.md",
    ).toBeUndefined();
    expect(existsSync(root(".releaserc")), "a bare .releaserc outranks .releaserc.json; see .releaserc.md").toBe(
      false,
    );
  });

  /**
   * `plugins` is not the only key that loads one. `lib/plugins/index.js` does
   * `options = { ...plugins, ...options }`, so a top-level step key —
   * `prepare`, `publish`, `verifyConditions`, … — loads a plugin on its own,
   * and `extends` pulls in a shared config's step keys wholesale. Either would
   * put `@semantic-release/git` back in `prepare` with the allowlist below
   * still passing, so pin the file's shape before reading it.
   */
  it("wires plugins only through the key these tests check", () => {
    expect(
      Object.keys(releaserc).sort(),
      "a step key or `extends` can load a release plugin past the allowlist; see .releaserc.md",
    ).toEqual(["branches", "plugins"]);
  });

  it("runs only plugins that write no branch", () => {
    // An allowlist rather than a ban on `@semantic-release/git`, because it is
    // not the only way back to the outage: `@semantic-release/exec` can run its
    // own `git push`, and a fork or shared config can arrive under any name.
    expect(
      releaserc.plugins.map(pluginName),
      "a new release plugin must be checked for whether it pushes a branch; see .releaserc.md",
    ).toEqual([
      "@semantic-release/commit-analyzer",
      "@semantic-release/release-notes-generator",
      "@semantic-release/npm",
      "@semantic-release/github",
    ]);
  });

  it("reads commits with the conventionalcommits preset, so `feat!:` is a major", () => {
    // The default angular preset parses `feat!:` to no type at all: no release,
    // no notes line, and the change ships unannounced in the next release. Both
    // plugins parse commits, so both need it, or the version and the notes
    // disagree about what was breaking.
    const presetOf = (name: string): unknown => {
      const entry = releaserc.plugins.find((p) => pluginName(p) === name);
      return Array.isArray(entry) ? (entry[1] as { preset?: unknown } | undefined)?.preset : undefined;
    };
    for (const name of ["@semantic-release/commit-analyzer", "@semantic-release/release-notes-generator"]) {
      expect(presetOf(name), `${name} without the preset drops \`feat!:\`; see .releaserc.md`).toBe(
        "conventionalcommits",
      );
    }
  });

  it("keeps the reasoning next to the config", () => {
    // `.releaserc.json` cannot hold a comment, so the why lives beside it —
    // and it is where the failure messages here send a reader, so it has to be
    // there to be read.
    expect(existsSync(root(".releaserc.md")), ".releaserc.md is where these failures send the reader").toBe(true);
  });
});

describe("the sentinel version", () => {
  const guard = fileURLToPath(root("scripts/refuse-sentinel-publish.mjs"));
  /** A dry-run flag leaking in from the caller would make the refusal vacuous. */
  const cleanEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    delete env.npm_config_dry_run;
    return env;
  };

  it("is what the manifest carries", () => {
    // The real version is written on the way to the registry and never
    // committed back, so whatever sits here describes no release. A number
    // would quietly name the release before last.
    expect(
      manifest.version,
      "package.json version must stay the sentinel — the release never commits one; see .releaserc.md",
    ).toBe("0.0.0-development");
  });

  it("is refused by prepublishOnly, which runs the guard before the build", () => {
    expect(
      manifest.scripts.prepublishOnly,
      "the guard must run before the build, and its failure must stop the publish",
      // Anchored to the end: `… && pnpm build || true` passes a prefix match
      // while making the whole script exit 0, so the refusal stops nothing.
    ).toMatch(/^node scripts\/refuse-sentinel-publish\.mjs && [^|;&]+$/);
  });

  /**
   * Run it rather than assert its shape. A guard that always exits 0 — an
   * inverted comparison, a typo in the sentinel constant, a `|| true` — reads
   * identically from the outside, and this one sits in the release's own path:
   * if it were to throw on a *real* version it would fail nothing until the
   * merge to `main`, which is the failure class this file exists to prevent.
   */
  it("refuses a publish of the committed tree", () => {
    const { status, stderr } = spawnSync(process.execPath, [guard], {
      encoding: "utf8",
      env: cleanEnv(),
      timeout: 30_000,
    });
    expect(status, "a publish of the sentinel must be refused").toBe(1);
    expect(stderr).toMatch(/Refusing to publish 0\.0\.0-development/);
  });

  it("allows a publish once the version is real, as it is in CI", () => {
    // The release job's publish step writes the tagged version before
    // `npm publish`, so this is the state every real release reaches the
    // guard in — and the direction that matters most, because getting it
    // wrong blocks releases rather than letting one through. The guard resolves the manifest relative
    // to itself, so the fixture mirrors the layout rather than the path.
    const dir = mkdtempSync(join(tmpdir(), "cerber-publish-guard-"));
    try {
      mkdirSync(join(dir, "scripts"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "probe", version: "1.2.3" }));
      const copy = join(dir, "scripts", "refuse-sentinel-publish.mjs");
      writeFileSync(copy, readFileSync(guard));
      const { status, stderr } = spawnSync(process.execPath, [copy], {
        encoding: "utf8",
        env: cleanEnv(),
        timeout: 30_000,
      });
      expect(status, `the guard must not block a real release: ${stderr}`).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stands aside for a dry run, which publishes nothing", () => {
    // Both npm and pnpm set this for `publish --dry-run`. It is also the escape
    // hatch for @semantic-release/npm's unused `attemptPublishDryRun`: were a
    // later version to call it from `verifyConditions` — before `prepare`
    // writes the real version — this guard would otherwise fail every release.
    const { status } = spawnSync(process.execPath, [guard], {
      encoding: "utf8",
      env: { ...cleanEnv(), npm_config_dry_run: "true" },
      timeout: 30_000,
    });
    expect(status, "`publish --dry-run` publishes nothing, so there is nothing to refuse").toBe(0);
  });

  it("is what the CLI reports, because it reads the manifest", () => {
    // Not a source match: `const version = "0.5.0"` passed to `.version(version)`
    // satisfies any shape assertion while being the exact drift the comment
    // above that line records. Run it and compare.
    const { stdout, stderr, status, error } = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli/index.ts", "--version"],
      { cwd: repoRoot, encoding: "utf8", timeout: 60_000 },
    );
    expect(status, `the CLI must run: ${error?.message ?? ""}${stderr}`).toBe(0);
    expect(stdout.trim(), "--version must come from the manifest, not a literal").toBe(manifest.version);
    // Comparing output to the manifest cannot catch a literal that happens to
    // equal it — `const version = "0.0.0-development"` would satisfy the line
    // above while the published CLI reported the sentinel forever. So also
    // require the read itself — in the one module the CLI and the cockpit share.
    expect(read("src/cli/index.ts"), "the CLI must take its version from core/version").toMatch(
      /from "\.\.\/core\/version\.js"/,
    );
    expect(read("src/core/version.ts"), "the version must be read from the manifest, not written here").toMatch(
      /package\.json/,
    );
  });
});

type Step = {
  uses?: string;
  run?: string;
  if?: unknown;
  "continue-on-error"?: unknown;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
};
type Job = {
  env?: Record<string, unknown>;
  concurrency?: string | { group?: string; "cancel-in-progress"?: boolean };
  "timeout-minutes"?: number;
  steps?: Step[];
  secrets?: unknown;
};
type Workflow = { env?: Record<string, unknown>; jobs?: Record<string, Job | undefined> };

/**
 * The config file was never the only way to undo this. These read the workflow
 * as YAML rather than as text, so they see what Actions sees: a `run: |` block
 * and a flow-style `with: { token: … }` are the same to a parser, and a comment
 * cannot trip them.
 */
describe("the release workflow", () => {
  const workflow = (parse(read(".github/workflows/ci.yml")) ?? {}) as Workflow;
  const release = workflow.jobs?.release;
  // Every workflow, not just this one: a PAT in a second file is still a
  // credential on this repo, and the release is the job that could use it.
  const workflowFiles = readdirSync(root(".github/workflows")).filter((name) => /\.ya?ml$/.test(name));

  it("has a release job at all", () => {
    // Everything below reads this job, so a rename would otherwise turn every
    // assertion in here into a vacuous pass on an undefined object.
    expect(release, "the guards below all read jobs.release").toBeDefined();
  });

  /**
   * Deliberately crude: an exact allowlist over the raw text, not a reading of
   * Actions expression syntax. Three attempts at the latter were each bypassed —
   * a regex against the JSON form that could never match, a per-form list that
   * missed `format('{0}', secrets)`, and an expression extractor that stopped at
   * the first `}}` inside a string literal. Interpreting that syntax correctly
   * is a parser's job, and getting it subtly wrong yields a guard that reads as
   * working while passing a stored PAT.
   *
   * So: every occurrence of `secrets` in every workflow must be part of the one
   * known-good reference. Nothing is interpreted, so there is no syntax to hide
   * in. It fails closed — a second secret, however legitimate, turns this red
   * and has to be added here on purpose, which is the point. Not needing a
   * stored credential is exactly what lets the release keep the pull-request
   * rule instead of bypassing it.
   */
  it("names no credential beyond the job's own GITHUB_TOKEN", () => {
    const allowed = "${{ secrets.GITHUB_TOKEN }}";
    for (const file of workflowFiles) {
      const remaining = read(`.github/workflows/${file}`).split(allowed).join("");
      expect(
        remaining.match(/secrets/gi) ?? [],
        `${file} references a credential other than ${allowed}; see .releaserc.md`,
      ).toEqual([]);
    }
  });

  it("is not cancelled by a workflow-level concurrency group", () => {
    // A top-level `cancel-in-progress: true` — the usual "save CI minutes"
    // edit — cancels the in-flight release too, stranding a tag, and the job's
    // own block below would not notice.
    const top = (parse(read(".github/workflows/ci.yml")) as { concurrency?: unknown }).concurrency;
    const normalised = typeof top === "string" ? { group: top } : ((top ?? {}) as Record<string, unknown>);
    expect(
      normalised["cancel-in-progress"] ?? false,
      "a workflow-level cancel would kill a release mid-publish; see .releaserc.md",
    ).toBe(false);
  });

  it("hands the checkout no credential of its own", () => {
    // The checkout is the step whose credential would outlive it and enable the
    // push. A `token:` or an `ssh-key:` would hand it a stored one. And
    // `persist-credentials` stays at its default: the step pushes `release`
    // with the job's own GITHUB_TOKEN that the checkout persists, so `false`
    // would fail every release at that push.
    const checkouts = (release?.steps ?? []).filter((step) => /actions\/checkout/.test(step.uses ?? ""));
    expect(checkouts.length, "the release job must still check out the repo").toBe(1);
    const given = Object.entries(checkouts[0]?.with ?? {}).filter(([key]) =>
      /^(token|ssh-key|password|persist-credentials)$/i.test(key),
    );
    expect(
      given.map(([key]) => key),
      "a credential given to the checkout outlives the step and can push; see .releaserc.md",
    ).toEqual([]);
  });

  it("passes semantic-release no config of its own", () => {
    // `--plugins` and `--extends` override the config file entirely, so every
    // assertion in "release config" above would be inspecting a file the run
    // ignores. A parsed `run` is one string whether it was written inline or
    // as a block, so a flag cannot hide in the formatting.
    const invocations = (release?.steps ?? [])
      .map((step) => step.run)
      .filter((run): run is string => !!run && /(?<![@/\w-])semantic-release\b/.test(run));
    expect(invocations.length, "the release step must still invoke semantic-release").toBe(1);
    // The step is a script that fast-forwards `release` first, so check the
    // line that runs semantic-release, not the whole block.
    const lines = (invocations[0] ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /(?<![@/\w-])semantic-release\b/.test(line) && !line.startsWith("#"));
    expect(lines, "a CLI flag overrides .releaserc.json; see .releaserc.md").toEqual([
      "GITHUB_REF=refs/heads/release pnpm exec semantic-release",
    ]);
  });

  it("releases from the release branch it fast-forwards", () => {
    // semantic-release only releases its branch's tip, and refuses a checkout
    // behind the remote, so releasing from main skipped every run a merge
    // overtook. The job pushes `release` to the commit CI passed and releases
    // from there; env-ci reads the branch from GITHUB_REF, which says main on
    // this push, hence the override checked above.
    expect(releaserc.branches, "semantic-release must release from `release`; see .releaserc.md").toEqual([
      "release",
    ]);
    const run = (release?.steps ?? []).map((step) => step.run ?? "").join("\n");
    expect(run, "the job must fast-forward `release` to the commit CI passed").toContain(
      'git push --quiet origin "$GITHUB_SHA:refs/heads/release"',
    );
  });

  it("publishes to npm in its own step, under the run's own GITHUB_REF", () => {
    // npm builds the provenance statement's source ref from GITHUB_REF. Inside
    // semantic-release that is the override, refs/heads/release, while the
    // OIDC certificate says refs/heads/main, and npmjs rejects the mismatch
    // (E422). So semantic-release must not publish, and the step that does
    // must not see the override.
    const npm = releaserc.plugins.find((p) => pluginName(p) === "@semantic-release/npm");
    expect(
      Array.isArray(npm) ? (npm[1] as { npmPublish?: unknown } | undefined)?.npmPublish : undefined,
      "semantic-release would publish under GITHUB_REF=refs/heads/release; see .releaserc.md",
    ).toBe(false);
    const steps = release?.steps ?? [];
    const releaseAt = steps.findIndex((step) => /(?<![@/\w-])semantic-release\b/.test(step.run ?? ""));
    const publishAt = steps.findIndex((step) => /^\s*npm publish\s*$/m.test(step.run ?? ""));
    expect(publishAt, "a step after semantic-release must run `npm publish`").toBeGreaterThan(releaseAt);
    expect(releaseAt).toBeGreaterThanOrEqual(0);
    const publish = steps[publishAt];
    expect(publish?.if, "a publish that can be skipped silently ships nothing").toBeUndefined();
    expect(publish?.["continue-on-error"], "a failed publish must turn the run red").toBeUndefined();
    // Shell comments survive YAML parsing, so read only the commands.
    const commands = (publish?.run ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    const at = (pattern: RegExp): number => commands.findIndex((line) => pattern.test(line));
    expect(at(/git tag --points-at HEAD/), "it publishes the version tagged on this commit").toBeGreaterThanOrEqual(0);
    expect(
      at(/git tag --list 'v\[0-9\]\*' \| sort -V \| tail -1/),
      "it skips a tag that is not the newest, or a re-run moves npm's `latest` back; see .releaserc.md",
    ).toBeGreaterThanOrEqual(0);
    expect(at(/npm view /), "it skips a version npm already has, so a re-run can recover").toBeGreaterThanOrEqual(0);
    expect(at(/npm view /), "the registry check must come before the publish").toBeLessThan(at(/^npm publish$/));
    const refSetters = [workflow.env, release?.env, publish?.env].flatMap((env) =>
      Object.keys(env ?? {}).filter((key) => /^GITHUB_REF$/i.test(key)),
    );
    expect(refSetters, "the publish must see the run's own GITHUB_REF").toEqual([]);
    expect(publish?.run ?? "", "the publish must see the run's own GITHUB_REF").not.toMatch(/GITHUB_REF/);
  });

  it("serialises releases rather than racing them", () => {
    // Two merges in quick succession otherwise both compute the same next
    // version. Cancelling one mid-release is worse: between the tag push and
    // the publish, a cancel leaves a tag with nothing published behind it —
    // the one state here that needs a human, per .releaserc.md.
    const concurrency =
      typeof release?.concurrency === "string" ? { group: release.concurrency } : release?.concurrency;
    expect(concurrency?.group, "concurrent releases race for the same version").toBe("release");
    // Actions defaults this to false, so an omitted value is the safe one.
    expect(
      concurrency?.["cancel-in-progress"] ?? false,
      "a cancelled release can leave a tag with nothing behind it",
    ).toBe(false);
    // Serialising means a wedged run holds every later release. Actions kills
    // it at 360 minutes regardless, in the same stranded-tag state, so a
    // timeout buys nothing on safety and a lot on how long the group is held.
    const timeout = release?.["timeout-minutes"];
    expect(timeout, "a wedged release would otherwise hold the group for Actions' six-hour default").toBeDefined();
    expect(timeout ?? Infinity).toBeLessThanOrEqual(60);
  });
});
