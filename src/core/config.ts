import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { cerberHome } from "./state.js";
import { TrustRuleError, parseTrustRule } from "./trust.js";

export const MAX_INTERVAL_MINUTES = 1440;
const OWNER_REPO = /^[\w.-]+\/[\w.-]+$/;

/**
 * `~/.cerber/config.json` — everything cerber lets you decide, in one file the
 * cockpit can write and you can still edit by hand. Absent means defaults, so
 * "no config" stays a working state.
 *
 * Rules stay one-line strings rather than objects: the same syntax you type at
 * `cerber trust`, readable in a diff, and short enough to explain in a tooltip.
 */
/**
 * The background loop `cerber serve` runs. Both knobs default ON — the cockpit
 * is an inbox: open it and the PRs awaiting your review are already there,
 * drafts and all. Flip them here (or in the cockpit's Settings), or per-run
 * with `--no-poll` / `--no-auto-review`.
 */
export const DaemonConfigSchema = z.object({
  /** Discover PRs awaiting your review and list them as `awaiting`. */
  poll: z.boolean().default(true),
  /** Draft an AI review for whatever lands in the queue. Never sends. */
  autoReview: z.boolean().default(true),
  /**
   * Per-repo exceptions to `autoReview`, either way: `false` leaves that repo's
   * PRs waiting for a click, `true` drafts them even with `autoReview` off.
   * Resolved by `autoReviewFor` in core/autoreview.ts.
   */
  autoReviewRepos: z
    .record(z.string(), z.boolean())
    // The match ignores case, so two spellings of one repo would leave the
    // answer to key order — refused, like any other key that can't mean one thing.
    .superRefine((repos, ctx) => {
      const seen = new Map<string, string>();
      for (const key of Object.keys(repos)) {
        // Checked here, not as the record's key schema: zod 4 reports a bad key only as
        // "Invalid key in record", which tells the person nothing.
        if (!OWNER_REPO.test(key)) {
          ctx.addIssue({ code: "custom", path: [key], message: "expected owner/repo" });
          continue;
        }
        const first = seen.get(key.toLowerCase());
        if (first !== undefined) ctx.addIssue({ code: "custom", path: [key], message: `same repo as ${first}` });
        else seen.set(key.toLowerCase(), key);
      }
    })
    .default({}),
  /**
   * Draft PRs whose review was requested only from a team you are on. Off
   * leaves them waiting for a click, in every repo — a request naming you is
   * drafted either way. Resolved by `autoReviewFor` too.
   */
  autoReviewTeamRequests: z.boolean().default(true),
  /**
   * Tap this machine's notification centre when a PR is worth coming back for
   * — the draft landing, or the arrival itself when nothing is going to be
   * drafted (`isNews` in `core/notify.ts`). The cockpit's bell needs a tab open
   * and permitted; this one only needs `serve` running, which is the point.
   */
  notify: z.boolean().default(true),
  /** Capped at a day: past ~25 days Node's setTimeout overflows and fires at once. */
  intervalMinutes: z.number().int().positive().max(MAX_INTERVAL_MINUTES).default(5),
  parallel: z.number().int().positive().default(3),
  /** Repos to watch (owner/repo). Empty = everything your gh account can see. */
  repos: z.array(z.string()).default([]),
  /**
   * Your own PRs with no activity for longer than this many days are left out
   * of the inbox — applied in the author search itself (`updated:>=`), so they
   * never arrive and never take a slot of its 50. 0 or null turns the cut off.
   * Your own PRs only: a review somebody asked you for is never aged out.
   */
  ownPrMaxAgeDays: z.number().int().nonnegative().nullable().default(30),
});
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

export const ConfigSchema = z.object({
  /** Whose PRs may be reviewed by running code. See core/trust.ts for syntax. */
  trust: z
    .array(z.string())
    .default([])
    // Checked here so a rule cerber cannot honour is caught when you write it,
    // not silently ignored until you wonder why a review never runs anything.
    .superRefine((lines, ctx) => {
      lines.forEach((line, index) => {
        try {
          parseTrustRule(line);
        } catch (err: unknown) {
          if (!(err instanceof TrustRuleError)) throw err;
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: err.message });
        }
      });
    }),
  // prefault, not default: zod 4 returns a default as-is, so `{}` would skip the inner defaults.
  daemon: DaemonConfigSchema.prefault({}),
});
export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG: Config = ConfigSchema.parse({});

export function configPath(): string {
  return path.join(cerberHome(), "config.json");
}

export async function loadConfig(): Promise<Config> {
  const raw = await fs.readFile(configPath(), "utf8").catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });

  if (raw === null) return ConfigSchema.parse({});

  try {
    return ConfigSchema.parse(JSON.parse(raw));
  } catch (err: unknown) {
    // A hand-edited file with a typo shouldn't silently turn trust off — that
    // would be a quiet security change in the *safe* direction, but a review
    // would then behave differently for reasons nobody can see. So: stop, and
    // say which entry is wrong in the words the person needs, not as a dump.
    throw new Error(`${configPath()} is not valid cerber config:\n${describeConfigError(err)}`);
  }
}

function describeConfigError(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .map((issue) => `  ${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
      .join("\n");
  }
  if (err instanceof SyntaxError) return `  not JSON — ${err.message}`;
  return `  ${err instanceof Error ? err.message : String(err)}`;
}

/** Write atomically — the cockpit and a `cerber trust` can both be writing.
 *  Accepts schema input (defaults fill the gaps), so callers may omit blocks. */
export async function saveConfig(config: z.input<typeof ConfigSchema>): Promise<string> {
  const file = configPath();
  await fs.mkdir(cerberHome(), { recursive: true });
  const tmp = `${file}.tmp`;
  let validated: Config;
  try {
    validated = ConfigSchema.parse(config);
  } catch (err: unknown) {
    throw new Error(describeConfigError(err).trim());
  }
  await fs.writeFile(tmp, JSON.stringify(validated, null, 2) + "\n");
  await fs.rename(tmp, file);
  return file;
}
