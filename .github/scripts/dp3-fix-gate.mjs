#!/usr/bin/env node
// DP3 fix-PR gate. Contract: docs/security/dependabot-autofix.md (fsh-monorepo).
// Decides from the PR's diff alone whether a `fix(deps): patch Dependabot security alerts`
// PR needs no human thought. It never runs code from the PR: it reads file contents through
// the GitHub API. Exit 0 = safe to auto-merge, 1 = leave it for the Lead, 2 = error (usage, or a
// failed GitHub read: no verdict is printed then).
//
//   node dp3-fix-gate.mjs [--agent-verified] <owner/repo> <pr-number> [head-sha]
//   (head-sha defaults to the PR's head now)
//
// --agent-verified: the fix agent and a second agent found that the version moves change no
// runtime behaviour (contract, Fix procedure step 6). It waives only the "new major" and "new
// package" findings; every source, shape and file rule still applies.
//
// Safe means all of:
// - every changed file is an npm-family lockfile or a package.json, modified (not added,
//   removed or renamed);
// - a package.json differs only inside resolutions / overrides / pnpm.overrides, and every
//   changed value there is a plain version range (no npm: aliases, git, file:, link:, URLs);
// - every line a lockfile gains has a shape the gate knows (no comments, explicit YAML keys,
//   git/file/link/tarball sources); a changed top-level `overrides:` block in pnpm-lock.yaml must
//   equal the `pnpm.overrides` of the package.json beside it at the PR head;
// - every changed lockfile entry downloads the registry's own tarball for its name and version
//   (npm/yarn v1: the canonical URL on a host the base lockfile already used; yarn berry: an
//   `npm:` resolution of the same name and version; pnpm: integrity only), so the package
//   manager's integrity check ties it to that exact release;
// - no package gains a major version it didn't have (0.x: the minor counts as the major), no
//   new package name appears, and no package goes down within a major (a lower version appears,
//   or the highest installed version drops; dropping one of several installed copies is not going
//   down when every range declared on the name is still met). Exception (yarn berry
//   and package-lock v2+, which record declared ranges and the repo's own manifests): a
//   transitive package may gain a major or appear when no manifest of the repo names it, every
//   range declared on it is met by a version in the lockfile, and each new version is asked for
//   by one of those ranges, i.e. its dependents chose it in their own in-range release.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LOCKFILES = new Set(["yarn.lock", "pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json"]);
const OVERRIDE_PATHS = [["resolutions"], ["overrides"], ["pnpm", "overrides"]];
const VER = String.raw`v?\d+(?:\.\d+){0,2}(?:-[\w.]+)?(?:\+[\w.]+)?`;
const PLAIN_RANGE = new RegExp(String.raw`^(?:[~^]|[<>]=?|=)?\s*${VER}(?:\s+(?:[<>]=?)\s*${VER})?$`);
const BUILTIN_PATCH = /#(?:optional!|~)builtin<compat\/[\w-]+>/g;

const basename = (p) => p.split("/").pop();
const lines = (t) => t.split("\n").map((l) => l.replace(/\r$/, ""));

// ---------- versions ----------
const parseVer = (v) => {
  const m = String(v).replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?/);
  return m ? { n: [+m[1], +m[2], +m[3]], pre: m[4] || null } : null;
};
const majorOf = (v) => {
  const p = parseVer(v);
  if (!p) return `?${v}`; // not semver: any change counts as a new major
  return p.n[0] === 0 ? `0.${p.n[1]}` : String(p.n[0]);
};
const cmpVer = (a, b) => {
  const x = parseVer(a), y = parseVer(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
};

// ---------- added lines (multiset difference) ----------
function addedLines(before, after) {
  const count = new Map();
  for (const l of lines(before)) count.set(l, (count.get(l) || 0) + 1);
  const out = [];
  for (const l of lines(after)) {
    const c = count.get(l) || 0;
    if (c > 0) count.set(l, c - 1);
    else out.push(l);
  }
  return out;
}

const SHAPES = {
  berry: [
    /^$/,
    /^"[^"#\s][^"#]*":$/, // block header (quoted descriptors)
    /^[^\s"#:][^\s#]*:$/, // block header (bare descriptor)
    /^ {2}version: \d[\w.+-]*$/,
    /^ {2}resolution: "[^"#]+"$/,
    /^ {2}(dependencies|peerDependencies|optionalDependencies|dependenciesMeta|peerDependenciesMeta|bin):$/,
    /^ {4}"?[^\s"#:]+"?: "?[^"#\s][^"#]*"?$/,
    /^ {4}"?[^\s"#:]+"?:$/,
    /^ {6}(optional|built|unplugged): (true|false)$/,
    /^ {2}checksum: [0-9a-z/]+$/,
    /^ {2}languageName: node$/,
    /^ {2}linkType: hard$/,
    /^ {2}conditions: [^#]+$/,
  ],
  yarn1: [
    /^$/,
    /^[^\s#][^#]*:$/, // block header
    /^ {2}version "[^"#]+"$/,
    /^ {2}resolved "https:\/\/[^"\s]+"$/, // checked semantically
    /^ {2}integrity sha(1|256|384|512)-[A-Za-z0-9+/=]+$/,
    /^ {2}(dependencies|optionalDependencies):$/,
    /^ {4}"?[^\s"#]+"? "?[^"#\s][^"#]*"?$/,
  ],
  pnpm: [
    /^$/,
    /^ {2}'?[^\s'#?{][^'#{]*'?:$/, // package or importer key
    /^ {2}'?[^\s'#?{][^'#{]*'?: \{\}$/, // snapshot without dependencies
    /^ {4}resolution: \{integrity: sha512-[A-Za-z0-9+/=]+\}$/,
    /^ {4}(engines|cpu|os|libc): [^#]*$/,
    /^ {4}(dependencies|devDependencies|optionalDependencies|peerDependencies|peerDependenciesMeta|transitivePeerDependencies|bundledDependencies):$/,
    /^ {4}(hasBin|requiresBuild|dev|optional|deprecated): [^#]*$/,
    /^ {6}'?[^\s'#?]+'?: [^#]*$/,
    /^ {6}'?[^\s'#?]+'?:$/,
    /^ {6}- [^\s#]+$/,
    /^ {8}(specifier|version|optional): [^#]*$/,
  ],
};
// Sources a lockfile line may never gain.
const BANNED = /\btarball\b|(?<![\w.-])(git\+|git:|github:|file:|link:|portal:|exec:|ssh:|http:)/;
// YAML features that could make a line mean something its shape doesn't show: anchors,
// aliases, merge keys, tags. Also any non-integrity resolution in pnpm.
const YAML_TRICKS = /(?<![\w'"])[&*][\w-]|<<|!!|(?<![\w'"])![\w<]/;
const PNPM_SOURCE = /\b(resolution|repo|commit|type|directory|path)\s*:/;

// pnpm-lock.yaml's top-level `overrides:` block, as pnpm writes it: one `  key: value` line per
// override. Returns the text without the block, the block's lines, and its parsed map (null when a
// line has any other shape).
const yamlScalar = (s) => {
  let m;
  if ((m = s.match(/^'((?:[^']|'')*)'$/))) return m[1].replaceAll("''", "'");
  if ((m = s.match(/^"([^"\\]*)"$/))) return m[1];
  return /^[^\s'"#&*!|>%{}[\],`]/.test(s) && !/\s#|\s$/.test(s) ? s : null;
};
function splitPnpmOverrides(text) {
  const rest = [];
  const block = [];
  let inBlock = false;
  for (const line of lines(text)) {
    if (/^\S/.test(line)) inBlock = line === "overrides:";
    if (inBlock && line !== "overrides:" && line !== "") block.push(line);
    else if (!inBlock) rest.push(line);
  }
  let map = Object.create(null); // a `__proto__` key stays an own key
  for (const l of block) {
    const m = l.match(/^ {2}('(?:[^']|'')+'|"[^"\\]+"|[^\s'"][^:]*?): (.+)$/);
    const [k, v] = m ? [yamlScalar(m[1]), yamlScalar(m[2])] : [];
    if (k == null || v == null || Object.hasOwn(map, k)) { map = null; break; }
    map[k] = v;
  }
  return { rest: rest.join("\n"), block, map };
}

function lockKind(file, text) {
  const b = basename(file);
  if (b === "pnpm-lock.yaml") return "pnpm";
  if (b === "yarn.lock") return /^__metadata:/m.test(text) ? "berry" : "yarn1";
  return "npm";
}

// ---------- parsing ----------
const descriptorName = (d) => {
  d = d.trim().replace(/^["']|["']$/g, "");
  const at = d.indexOf("@", 1);
  return at > 0 ? d.slice(0, at) : d;
};

// yarn (v1 and berry): blocks keyed by their header line.
function yarnBlocks(text) {
  const blocks = [];
  let cur = null;
  for (const line of lines(text)) {
    if (/^\S.*:$/.test(line) && !line.startsWith("__metadata") && !line.startsWith("#")) {
      cur = { header: line, body: [] };
      blocks.push(cur);
    } else if (cur && line.startsWith(" ")) cur.body.push(line);
    else cur = line.startsWith(" ") ? cur : null;
  }
  for (const b of blocks) {
    b.text = [b.header, ...b.body].join("\n");
    b.names = b.header.slice(0, -1).split(", ").map((d) => descriptorName(d.replace(BUILTIN_PATCH, "")));
    b.version = (b.body.map((l) => l.match(/^ {2}version:? "?([^"\s]+)"?$/)).find(Boolean) || [])[1];
    b.resolution = (b.body.map((l) => l.match(/^ {2}resolution: "([^"]+)"$/)).find(Boolean) || [])[1];
    b.resolved = (b.body.map((l) => l.match(/^ {2}resolved "([^"]+)"$/)).find(Boolean) || [])[1];
    b.local = /@(workspace|link|portal|file):/.test(b.header);
  }
  return blocks;
}

function pnpmPackages(text) {
  const out = [];
  let inSection = false;
  for (const line of lines(text)) {
    if (/^\S/.test(line)) { inSection = /^(packages|snapshots):/.test(line); continue; }
    if (!inSection) continue;
    const m = line.match(/^ {2}['"]?\/?((?:@[^/@\s'"]+\/)?[^/@\s'"(]+)@([^(:'"\s]+)/);
    if (m) out.push({ name: m[1], version: m[2] });
  }
  return out;
}

function npmPackages(text) {
  const json = JSON.parse(text);
  const out = new Map(); // key -> entry
  for (const [key, entry] of Object.entries(json.packages || {})) if (key) out.set(key, entry);
  if (!json.packages) {
    const walk = (deps, prefix) => {
      for (const [name, entry] of Object.entries(deps || {})) {
        const key = `${prefix}node_modules/${name}`;
        out.set(key, entry);
        walk(entry.dependencies, `${key}/`);
      }
    };
    walk(json.dependencies, "");
  }
  return out;
}
const npmName = (key) => key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);

const tarballPath = (name, version) => {
  const base = name.startsWith("@") ? name.split("/")[1] : name;
  return `/${name}/-/${base}-${version}.tgz`;
};
// Hosts the base lockfile already downloads from: only its resolved URLs count (a funding or
// deprecation link is not a registry).
const hostsOf = (text) => new Set([...text.matchAll(/(?:"resolved": "|^ {2}resolved ")https:\/\/([^/\s"'#]+)/gm)].map((m) => m[1]));

function canonicalUrl(url, name, version, hosts) {
  const m = url.match(/^https:\/\/([^/]+)(\/[^#?]+)(#[0-9a-f]+)?$/);
  if (!m) return `not a plain https registry URL: ${url}`;
  if (!hosts.has(m[1])) return `new download host ${m[1]}`;
  if (decodeURIComponent(m[2]).replace(/%2f/gi, "/") !== tarballPath(name, version)) {
    return `${name}@${version} downloads ${m[2]}, not its own tarball`;
  }
  return null;
}

// Map<name, Set<version>> for the version rules.
function versions(kind, text) {
  const map = new Map();
  const add = (n, v) => {
    if (!n || !v || v.startsWith("0.0.0-use.local")) return;
    if (!map.has(n)) map.set(n, new Set());
    map.get(n).add(v);
  };
  if (kind === "pnpm") for (const p of pnpmPackages(text)) add(p.name, p.version);
  else if (kind === "npm") {
    for (const [key, e] of npmPackages(text)) if (!e.link) add(npmName(key), e.version);
  } else {
    for (const b of yarnBlocks(text)) {
      if (b.local) continue;
      const res = b.resolution && parseBerryResolution(b.resolution);
      add(res ? res.name : b.names[0], res ? res.version : b.version);
    }
  }
  return map;
}

// ---------- semver ranges (just enough to read declared dependency ranges) ----------
const partial = (s) => {
  const m = s.match(/^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([\w.]+))?$/);
  if (!m) return null;
  const n = [m[1], m[2], m[3]].map((x) => (x === undefined || /[xX*]/.test(x) ? null : +x));
  const k = n.findIndex((x) => x === null);
  return { n: n.map((x) => x ?? 0), k: k === -1 ? 3 : k, pre: m[4] || null };
};
const cmpP = (x, y) => {
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] - y.n[i];
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
};
const bump = (p, i) => ({ n: p.n.map((x, j) => (j < i ? x : j === i ? x + 1 : 0)), pre: null });

// One comparator ("^1.2", ">=0.5.0", "1.x") -> predicate on a parsed version, or null if unknown.
function comparator(tok) {
  if (tok === "*" || /^[xX]$/.test(tok)) return () => true;
  const m = tok.match(/^(\^|~|>=|<=|>|<|=)?(.+)$/);
  const p = m && partial(m[2]);
  if (!p || (p.pre && p.k < 3)) return null;
  const op = m[1] || "=";
  const lo = { n: p.n, pre: p.pre };
  const upper = p.k === 0 ? null : bump(p, p.k - 1); // exclusive bound of a partial version
  const ge = (v) => cmpP(v, lo) >= 0;
  if (op === "=") return p.k === 3 ? (v) => cmpP(v, lo) === 0 : (v) => ge(v) && (!upper || cmpP(v, upper) < 0);
  if (op === "^") {
    if (p.k === 0) return () => true;
    const i = p.n[0] > 0 || p.k === 1 ? 0 : p.n[1] > 0 || p.k === 2 ? 1 : 2;
    return (v) => ge(v) && cmpP(v, bump(p, i)) < 0;
  }
  if (op === "~") return p.k === 0 ? () => true : (v) => ge(v) && cmpP(v, bump(p, Math.min(p.k, 2) - 1)) < 0;
  if (op === ">=") return ge;
  if (op === ">") return p.k === 3 ? (v) => cmpP(v, lo) > 0 : upper ? (v) => cmpP(v, upper) >= 0 : () => false;
  if (op === "<") return (v) => cmpP(v, lo) < 0;
  return p.k === 3 ? (v) => cmpP(v, lo) <= 0 : upper ? (v) => cmpP(v, upper) < 0 : () => true; // <=
}

// Does `version` satisfy the declared `range`? null when the range is not a plain npm range
// (aliases, git, patch:, hyphen ranges): callers treat that as "no".
export function satisfies(range, version) {
  let r = String(range).trim();
  if (r.startsWith("npm:")) r = r.slice(4);
  if (/[@:/#]|\s-\s/.test(r)) return null;
  const v = parseVer(version);
  if (!v) return null;
  let known = true;
  const ok = r.split("||").some((set) => {
    const toks = set.trim().replace(/([<>=~^]+)\s+/g, "$1").split(/\s+/).filter(Boolean);
    const preds = toks.map(comparator);
    if (preds.some((p) => !p)) { known = false; return false; }
    // A prerelease only matches a set that names a prerelease of the same x.y.z.
    if (v.pre && !toks.some((t) => { const p = partial(t.replace(/^[<>=~^]+/, "")); return p && p.pre && cmpP({ n: p.n, pre: null }, { n: v.n, pre: null }) === 0; })) return false;
    return preds.every((p) => p(v));
  });
  return ok ? true : known ? false : null;
}

// ---------- dependency graph ----------
// Every registry entry with the ranges it declares, and the names the repo's own manifests list.
// null when the lockfile doesn't record both: pnpm lists resolved versions, not ranges; yarn v1
// doesn't say which entries are the repo's own.
function lockGraph(kind, text) {
  const direct = new Set();
  const own = []; // [name, range] the repo's own manifests declare
  const entries = [];
  if (kind === "berry") {
    let workspaces = 0;
    for (const b of yarnBlocks(text)) {
      const ws = /@workspace:/.test(b.header);
      if (ws) workspaces++;
      const deps = {};
      const peers = {};
      let section = null;
      for (const l of b.body) {
        const s = l.match(/^ {2}(\w+):$/);
        if (s) { section = s[1]; continue; }
        if (/^ {2}\S/.test(l)) { section = null; continue; }
        const d = l.match(/^ {4}"?([^\s"]+?)"?: "?([^"]+?)"?$/);
        if (!d) continue;
        if (section === "dependencies" || section === "optionalDependencies") deps[d[1]] = d[2];
        else if (section === "peerDependencies") peers[d[1]] = d[2];
      }
      if (ws || b.local) {
        for (const [n, r] of [...Object.entries(deps), ...Object.entries(peers)]) { direct.add(n); own.push([n, r]); }
        continue;
      }
      const res = b.resolution && parseBerryResolution(b.resolution);
      entries.push({ name: res ? res.name : b.names[0], version: res ? res.version : b.version, deps, peers });
    }
    return workspaces ? { direct, own, entries } : null;
  }
  if (kind === "npm") {
    const pkgs = JSON.parse(text).packages;
    if (!pkgs) return null;
    for (const [key, e] of Object.entries(pkgs)) {
      if (e.link) continue;
      if (!key.includes("node_modules/")) {
        for (const sec of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
          for (const [n, r] of Object.entries(e[sec] || {})) { direct.add(n); own.push([n, r]); }
        }
        continue;
      }
      entries.push({ name: npmName(key), version: e.version, integrity: e.integrity, deps: { ...e.dependencies, ...e.optionalDependencies }, peers: { ...e.peerDependencies } });
    }
    return { direct, own, entries };
  }
  return null;
}

const entrySig = (e) => stable([e.name, e.version, e.deps, e.peers]);
const ranges = (m) => stable(Object.fromEntries(Object.entries(m || {}).map(([k, v]) => [k, String(v).replace(/^npm:/, "")])));

// What the exception may rely on, or why it can't apply. The ranges must be the packages' real
// ones: every entry the PR adds or changes has to declare exactly what its published manifest
// on the public registry declares (opts.manifest), or a PR could invent a dependent to "choose"
// anything. That manifest must also be the one the entry installs: package-lock entries carry
// the tarball's integrity; for berry, opts.publicNpm(name) says whether the repo's .yarnrc sends
// that name to public npm (a private registry's package could be squatted on npm).
function exemptionContext(kind, before, after, opts) {
  const g0 = lockGraph(kind, before);
  const g1 = lockGraph(kind, after);
  if (!g0 || !g1) return { why: "this lockfile format doesn't record declared ranges" };
  const old = new Set(g0.entries.map(entrySig));
  const unconfirmed = [];
  for (const e of g1.entries) {
    if (old.has(entrySig(e))) continue;
    opts.need?.add(`${e.name}@${e.version}`);
    const m = opts.manifest?.(e.name, e.version);
    const same = kind === "npm" ? m?.dist?.integrity && m.dist.integrity === e.integrity : opts.publicNpm?.(e.name) === true;
    if (!m || !same || ranges(e.deps) !== ranges({ ...m.dependencies, ...m.optionalDependencies }) || ranges(e.peers) !== ranges(m.peerDependencies)) {
      unconfirmed.push(`${e.name}@${e.version}`);
    }
  }
  if (unconfirmed.length) {
    return { why: `the registry doesn't confirm the dependency lists of ${unconfirmed.slice(0, 5).join(", ")}${unconfirmed.length > 5 ? ` and ${unconfirmed.length - 5} more` : ""}` };
  }
  const asked = new Map();
  const all = new Map();
  const add = (map, n, r) => { if (!map.has(n)) map.set(n, []); map.get(n).push(r); };
  const kept = new Set(g1.entries.map((e) => e.name));
  // Only entries the repo's own manifests reach can ask for a package: an unreachable cycle of
  // new entries is not anybody's choice.
  const reach = new Set(g1.direct);
  for (let grew = true; grew;) {
    grew = false;
    for (const e of g1.entries) {
      if (!reach.has(e.name)) continue;
      for (const n of Object.keys(e.deps)) if (!reach.has(n)) { reach.add(n); grew = true; }
    }
  }
  // A dependent the PR drops entirely still has its say: its ranges come from the base lockfile.
  for (const [n, r] of g1.own) add(all, n, r);
  const voters = [...g1.entries, ...g0.entries.filter((e) => !kept.has(e.name))];
  for (const e of voters) {
    for (const [n, r] of Object.entries(e.deps)) { add(all, n, r); if (kept.has(e.name) && reach.has(e.name)) add(asked, n, r); }
    for (const [n, r] of Object.entries(e.peers)) add(all, n, r);
  }
  return { direct: new Set([...g0.direct, ...g1.direct]), asked, all };
}

// A new major (or a new package) is the choice of the packages that depend on it when: none of
// the repo's manifests names it, every range declared on it (peers included) is met by a version
// in the lockfile, so nothing was forced past a dependent's range, and each new version is asked
// for by a dependency range. The risk is then the dependents' own in-range releases, which the
// rest of the gate already admits.
function chosenByDependents(ctx, name, present, added) {
  if (!ctx.direct || ctx.direct.has(name)) return false;
  const asked = ctx.asked.get(name) || [];
  if (!asked.length) return false;
  const sat = (r, v) => satisfies(r, v) === true;
  return ctx.all.get(name).every((r) => [...present].some((v) => sat(r, v))) && added.every((v) => asked.some((r) => sat(r, v)));
}

function parseBerryResolution(r) {
  const m = r.replace(BUILTIN_PATCH, "").match(/^((?:@[^/@]+\/)?[^@]+)@(?:npm:([^:@]+)|patch:\1@npm%3A([^:@#]+)::version=[^&]+&hash=[0-9a-f]+)$/);
  return m ? { name: m[1], version: m[2] || m[3] } : null;
}

// ---------- checks ----------
// opts.manifest(name, version): the published manifest, or null if unavailable; without it the
// version-move exception never applies. opts.need collects the name@versions it would ask for.
// problems.waivable holds the indexes of findings an agent review may waive (version moves).
export function checkLockfile(file, before, after, opts = {}) {
  const problems = [];
  Object.defineProperty(problems, "waivable", { value: new Set() });
  const waivable = (msg) => { problems.waivable.add(problems.length); problems.push(msg); };
  const kind = lockKind(file, after);
  if (kind !== lockKind(file, before)) return [`${file}: lockfile format changed`];

  if (kind === "pnpm") {
    const ob = splitPnpmOverrides(before);
    const oa = splitPnpmOverrides(after);
    if (stable(ob.block) !== stable(oa.block)) problems.push(...checkPnpmOverrides(file, ob, oa, opts.pnpmOverrides?.()));
    [before, after] = [ob.rest, oa.rest];
  }
  if (kind !== "npm") {
    for (const l of addedLines(before, after)) {
      if (BANNED.test(l)) { problems.push(`${file}: added line has a non-registry source: ${l.trim()}`); continue; }
      const probe = kind === "berry" ? l.replace(BUILTIN_PATCH, "") : l;
      if (YAML_TRICKS.test(probe)) { problems.push(`${file}: added line uses YAML anchors, aliases or tags: ${l.trim()}`); continue; }
      if (kind === "pnpm" && PNPM_SOURCE.test(l) && !/^ {4}resolution: \{integrity: sha512-[A-Za-z0-9+/=]+\}$/.test(l)) {
        problems.push(`${file}: added line sets a package source: ${l.trim()}`); continue;
      }
      if (!SHAPES[kind].some((re) => re.test(probe))) problems.push(`${file}: unrecognised added line: ${l.trim().slice(0, 120)}`);
    }
  }

  const hosts = hostsOf(before);
  if (kind === "berry" || kind === "yarn1") {
    const old = new Set(yarnBlocks(before).map((b) => b.text));
    for (const b of yarnBlocks(after)) {
      if (old.has(b.text)) continue;
      if (b.local) { problems.push(`${file}: changed local entry ${b.header}`); continue; }
      if (!b.version) { problems.push(`${file}: entry without a version: ${b.header}`); continue; }
      if (kind === "berry") {
        const res = b.resolution && parseBerryResolution(b.resolution);
        if (!res) { problems.push(`${file}: ${b.header} resolves to ${b.resolution || "nothing"}, not an npm: release`); continue; }
        if (res.version !== b.version) problems.push(`${file}: ${res.name} resolution ${res.version} != version ${b.version}`);
        for (const n of b.names) if (n !== res.name) problems.push(`${file}: ${n} resolves to a different package (${res.name})`);
      } else {
        if (new Set(b.names).size !== 1) { problems.push(`${file}: ${b.header} names several packages`); continue; }
        if (!b.resolved) { problems.push(`${file}: ${b.header} has no resolved URL`); continue; }
        const bad = canonicalUrl(b.resolved, b.names[0], b.version, hosts);
        if (bad) problems.push(`${file}: ${bad}`);
      }
    }
  } else if (kind === "npm") {
    const own = (t) => Object.entries(JSON.parse(t).packages || {}).filter(([k]) => !k.includes("node_modules/"));
    const ownBefore = new Map(own(before));
    for (const [key, e] of own(after)) if (stable(ownBefore.get(key)) !== stable(e)) problems.push(`${file}: changed root or workspace entry "${key}"`);
    const old = npmPackages(before);
    for (const [key, e] of npmPackages(after)) {
      if (JSON.stringify(old.get(key)) === JSON.stringify(e)) continue;
      const name = npmName(key);
      if (e.link || e.inBundle) { problems.push(`${file}: changed ${e.link ? "link" : "bundled"} entry ${key}`); continue; }
      if (e.name && e.name !== name) { problems.push(`${file}: ${key} is an alias for ${e.name}`); continue; }
      if (!e.version || !e.resolved) { problems.push(`${file}: ${key} lacks version or resolved`); continue; }
      const bad = canonicalUrl(e.resolved, name, e.version, hosts);
      if (bad) problems.push(`${file}: ${bad}`);
    }
  }

  const a = versions(kind, before);
  const b = versions(kind, after);
  if (b.size === 0 && after.trim()) problems.push(`${file}: could not read any packages`);
  let ctx;
  const chosen = (name, present, added) => {
    ctx ??= exemptionContext(kind, before, after, opts);
    if (ctx.why) { if (!notes.some((n) => n.includes(ctx.why))) notes.push(`${file}: version moves held because ${ctx.why}`); return false; }
    return chosenByDependents(ctx, name, present, added);
  };
  const stillMet = (name, present) => {
    ctx ??= exemptionContext(kind, before, after, opts);
    if (ctx.why) return false;
    return (ctx.all.get(name) || []).every((r) => [...present].some((v) => satisfies(r, v) === true));
  };
  const notes = [];
  Object.defineProperty(problems, "notes", { value: notes });
  for (const [name, vs] of b) {
    if (!a.has(name)) {
      if (chosen(name, vs, [...vs])) { notes.push(`${file}: new transitive package ${name}@${[...vs].join(",")}, within its dependents' ranges`); continue; }
      waivable(`${file}: new package ${name}@${[...vs].join(",")}`);
      continue;
    }
    const byMajor = (set) => {
      const m = new Map();
      for (const v of set) { const k = majorOf(v); if (!m.has(k)) m.set(k, []); m.get(k).push(v); }
      return m;
    };
    const was = byMajor(a.get(name));
    for (const [major, list] of byMajor(vs)) {
      if (!was.has(major)) {
        const move = `${name} moves to a new major (${[...a.get(name)].join(",")} -> ${list.join(",")})`;
        if (chosen(name, vs, list)) notes.push(`${file}: transitive ${move}, within its dependents' ranges`);
        else waivable(`${file}: ${move}`);
        continue;
      }
      if (major.startsWith("?")) continue;
      const sort = (l) => [...l].sort(cmpVer);
      const [oldMin, oldMax] = [sort(was.get(major))[0], sort(was.get(major)).at(-1)];
      const [newMin, newMax] = [sort(list)[0], sort(list).at(-1)];
      // Down = a version below the old lowest appears, or the highest drops. A drop to a version
      // already installed is only a copy disappearing, and passes when every range declared on the
      // name (the repo's own and its dependents') is still met: else a dependent fell back onto an
      // older copy. Lockfiles without declared ranges (pnpm, yarn v1) keep holding it.
      const dropped = cmpVer(newMax, oldMax) < 0;
      if (cmpVer(newMin, oldMin) < 0 || (dropped && !(was.get(major).includes(newMax) && stillMet(name, vs)))) {
        problems.push(`${file}: ${name} goes down (${sort(was.get(major)).join(",")} -> ${sort(list).join(",")})`);
      }
    }
  }
  return problems;
}

// A changed overrides block is fine only when it is exactly the manifest's pnpm.overrides, which
// checkManifest holds to plain ranges when the PR changes them.
function checkPnpmOverrides(file, ob, oa, manifest) {
  const out = [];
  for (const l of addedLines(ob.block.join("\n"), oa.block.join("\n"))) {
    if (BANNED.test(l)) out.push(`${file}: added override has a non-registry source: ${l.trim()}`);
    else if (YAML_TRICKS.test(l)) out.push(`${file}: added override uses YAML anchors, aliases or tags: ${l.trim()}`);
  }
  if (!oa.map) return [...out, `${file}: unrecognised line in the overrides block`];
  if (!manifest || typeof manifest !== "object") return [...out, `${file}: overrides changed, but the package.json beside it has no pnpm.overrides to match`];
  for (const [k, v] of Object.entries(oa.map)) {
    if (!Object.hasOwn(manifest, k)) out.push(`${file}: override ${k} is not in pnpm.overrides`);
    else if (String(manifest[k]).trim() !== v) out.push(`${file}: override ${k} = ${v} but pnpm.overrides says ${manifest[k]}`);
  }
  for (const k of Object.keys(manifest)) if (!Object.hasOwn(oa.map, k)) out.push(`${file}: pnpm.overrides ${k} is missing from the lockfile`);
  return out;
}

const getPath = (obj, path) => path.reduce((o, k) => (o == null ? undefined : o[k]), obj);
function dropPath(obj, path) {
  const parent = getPath(obj, path.slice(0, -1));
  if (parent && typeof parent === "object") delete parent[path.at(-1)];
}
const stable = (v) => JSON.stringify(v, (_, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));

export function checkManifest(file, before, after) {
  const problems = [];
  const a = JSON.parse(before);
  const b = JSON.parse(after);
  for (const path of OVERRIDE_PATHS) {
    const was = getPath(a, path) || {};
    const now = getPath(b, path) || {};
    if (typeof now !== "object" || Array.isArray(now)) { problems.push(`${file}: ${path.join(".")} is not a map`); continue; }
    for (const [key, value] of Object.entries(now)) {
      if (stable(was[key]) === stable(value)) continue;
      if (typeof value !== "string" || !PLAIN_RANGE.test(value.trim())) {
        problems.push(`${file}: ${path.join(".")}["${key}"] = ${JSON.stringify(value)} is not a plain version range`);
      }
    }
  }
  const ra = structuredClone(a);
  const rb = structuredClone(b);
  for (const path of OVERRIDE_PATHS) { dropPath(ra, path); dropPath(rb, path); }
  for (const r of [ra, rb]) if (r.pnpm && Object.keys(r.pnpm).length === 0) delete r.pnpm;
  if (stable(ra) !== stable(rb)) problems.push(`${file}: changes outside resolutions/overrides`);
  return problems;
}

export function checkFile(status, file, before, after, opts = {}) {
  const b = basename(file);
  if (status !== "modified") return [`${file}: ${status} (only modified files pass)`];
  try {
    if (LOCKFILES.has(b)) return checkLockfile(file, before(), after(), opts);
    if (b === "package.json") return checkManifest(file, before(), after());
    return [`${file}: not a lockfile or package.json`];
  } catch (e) {
    if (e instanceof GhError) throw e; // no verdict on a partial read
    return [`${file}: could not check (${String(e.message).split("\n")[0]})`];
  }
}

// ---------- CLI ----------
// Any failed GitHub read ends the run with an error and no verdict: a verdict on part of the PR
// would be a guess (nestjs-query#111 got one after a 404).
export class GhError extends Error {}
// Published manifests from the public npm registry (a read; nothing is installed or run).
async function fetchManifests(specs) {
  const out = new Map();
  const queue = [...specs];
  const worker = async () => {
    for (let spec = queue.pop(); spec; spec = queue.pop()) {
      const at = spec.lastIndexOf("@");
      const [name, version] = [spec.slice(0, at), spec.slice(at + 1)];
      try {
        const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}/${encodeURIComponent(version)}`, { signal: AbortSignal.timeout(15000) });
        const m = res.ok ? await res.json() : null;
        out.set(spec, m && m.name === name && m.version === version ? m : null);
      } catch {
        out.set(spec, null);
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const agentVerified = args[0] === "--agent-verified";
  const [repo, pr, headArg] = agentVerified ? args.slice(1) : args;
  if (!repo || !pr) {
    console.error("usage: dp3-fix-gate.mjs [--agent-verified] <owner/repo> <pr-number> [head-sha]");
    process.exit(2);
  }
  const gh = (args) => {
    try {
      return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      throw new GhError(`gh ${args.filter((a) => !a.startsWith("Accept:")).join(" ")} failed: ${String(e.stderr || e.message).trim()}`);
    }
  };
  const ghJson = (args) => JSON.parse(gh(args));
  const prInfo = () => ghJson(["api", `repos/${repo}/pulls/${pr}`]);

  const problems = [];
  const start = prInfo();
  const head = headArg || start.head.sha;
  const merged = start.merged_at != null; // lets the gate be replayed on merged PRs
  if (!merged && start.head.sha !== head) problems.push(`the PR head moved (${start.head.sha.slice(0, 7)} != ${head.slice(0, 7)})`);
  // A merged PR's head is already in its base branch: replay it against the base it was opened on.
  const baseRef = merged ? start.base.sha : start.base.ref;
  const base = ghJson(["api", `repos/${repo}/compare/${baseRef}...${head}`]).merge_base_commit.sha;
  const files = gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--jq", ".[] | [.status, .filename] | @tsv"])
    .trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
  if (files.length === 0) problems.push("the PR changes no files");
  if (files.length !== start.changed_files || files.length >= 3000) problems.push(`file list incomplete (${files.length} of ${start.changed_files})`);

  const cache = new Map();
  const raw = (path, ref) => () => {
    const key = `${ref}:${path}`;
    if (!cache.has(key)) {
      cache.set(key, gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${encodeURIComponent(path).replaceAll("%2F", "/")}?ref=${ref}`]));
    }
    return cache.get(key);
  };
  // Which names a berry project sends to public npm, from the base branch's .yarnrc.yml files
  // (repo root and the lockfile's directory): any other registry, default or per scope, is private.
  // A missing .yarnrc.yml is known from its directory's listing, never from a failed read.
  const listing = new Map();
  const exists = (path, ref) => {
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const key = `${ref}:${dir}`;
    if (!listing.has(key)) {
      const url = `repos/${repo}/contents${dir ? `/${encodeURIComponent(dir).replaceAll("%2F", "/")}` : ""}?ref=${ref}`;
      listing.set(key, new Set(ghJson(["api", url]).map((e) => e.name)));
    }
    return listing.get(key).has(basename(path));
  };
  const yarnrc = (path) => (exists(path, base) ? raw(path, base)() : "");
  const rcFor = new Map(); // read only for berry entries the exception asks about
  const publicNpm = (file) => (name) => {
    if (!rcFor.has(file)) rcFor.set(file, readRc(file));
    return rcFor.get(file)(name);
  };
  const readRc = (file) => {
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/") + 1) : "";
    const rcs = [...new Set([".yarnrc.yml", `${dir}.yarnrc.yml`])].map(yarnrc).join("\n");
    const PUBLIC = /^["']?https:\/\/registry\.(npmjs\.org|yarnpkg\.com)\/?["']?$/;
    const server = [...rcs.matchAll(/^npmRegistryServer:\s*(\S+)/gm)].map((m) => m[1]);
    if (server.some((u) => !PUBLIC.test(u))) return () => false;
    const scopes = new Set([...rcs.matchAll(/^ {2}["']?([\w.-]+)["']?:\s*$/gm)].map((m) => `@${m[1].replace(/^@/, "")}/`));
    if (/^npm(Scopes|Registries):/m.test(rcs) && !/^npmScopes:/m.test(rcs)) return () => false; // unknown shape
    return (name) => ![...scopes].some((s) => name.startsWith(s));
  };
  // First pass learns which published manifests the version-move exception needs; second decides.
  const need = new Set();
  // pnpm-lock.yaml's overrides block must match the pnpm.overrides of the package.json beside it.
  const pnpmOverrides = (file) => () => {
    const pj = `${file.slice(0, file.length - basename(file).length)}package.json`;
    return exists(pj, head) ? JSON.parse(raw(pj, head)()).pnpm?.overrides : undefined;
  };
  for (const [status, file] of files) checkFile(status, file, raw(file, base), raw(file, head), { need, pnpmOverrides: pnpmOverrides(file) });
  const manifests = await fetchManifests(need);
  const notes = [];
  const waivable = [];
  for (const [status, file] of files) {
    const found = checkFile(status, file, raw(file, base), raw(file, head), { manifest: (n, v) => manifests.get(`${n}@${v}`), publicNpm: publicNpm(file), pnpmOverrides: pnpmOverrides(file) });
    found.forEach((p, i) => (agentVerified && found.waivable?.has(i) ? waivable : problems).push(p));
    notes.push(...(found.notes || []));
  }
  for (const p of waivable) notes.push(`agent-verified: ${p}`);

  if (!merged && prInfo().head.sha !== head) problems.push("the PR head moved while checking");

  console.log(`${repo}#${pr} head ${head.slice(0, 7)} base ${base.slice(0, 7)}: ${files.length} files`);
  for (const n of notes.slice(0, 50)) console.log(`note: ${n}`);
  if (problems.length) {
    console.log(`NEEDS A HUMAN (${problems.length}):`);
    for (const p of problems.slice(0, 50)) console.log(`- ${p}`);
    if (problems.length > 50) console.log(`- ... and ${problems.length - 50} more`);
    process.exit(1);
  }
  console.log(waivable.length
    ? "OK: lockfiles and plain-range overrides only, registry tarballs only; version moves verified by the agents"
    : "OK: lockfiles and plain-range overrides only, registry tarballs only, version moves only where dependents chose them");
}

// Compare real paths: under a symlinked dir (macOS /tmp -> /private/tmp) the URL and argv
// differ, and a silent exit 0 would read as "safe to merge".
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().catch((e) => {
    console.error(e instanceof GhError ? `error: ${e.message}` : e);
    process.exit(2);
  });
}
