#!/usr/bin/env node
// DP3 fix-PR gate. Contract: docs/security/dependabot-autofix.md (fsh-monorepo).
// Decides from the PR's diff alone whether a `fix(deps): patch Dependabot security alerts`
// PR needs no human thought. It never runs code from the PR: it reads file contents through
// the GitHub API. Exit 0 = safe to auto-merge, 1 = leave it for the Lead, 2 = usage error.
//
//   node dp3-fix-gate.mjs <owner/repo> <pr-number> [head-sha]   (default: the PR's head now)
//
// Safe means all of:
// - every changed file is an npm-family lockfile or a package.json, modified (not added,
//   removed or renamed);
// - a package.json differs only inside resolutions / overrides / pnpm.overrides, and every
//   changed value there is a plain version range (no npm: aliases, git, file:, link:, URLs);
// - every line a lockfile gains has a shape the gate knows (no comments, explicit YAML keys,
//   git/file/link/tarball sources);
// - every changed lockfile entry downloads the registry's own tarball for its name and version
//   (npm/yarn v1: the canonical URL on a host the base lockfile already used; yarn berry: an
//   `npm:` resolution of the same name and version; pnpm: integrity only), so the package
//   manager's integrity check ties it to that exact release;
// - no package gains a major version it didn't have (0.x: the minor counts as the major), no
//   new package name appears, and no package goes down within a major.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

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

function parseBerryResolution(r) {
  const m = r.replace(BUILTIN_PATCH, "").match(/^((?:@[^/@]+\/)?[^@]+)@(?:npm:([^:@]+)|patch:\1@npm%3A([^:@#]+)::version=[^&]+&hash=[0-9a-f]+)$/);
  return m ? { name: m[1], version: m[2] || m[3] } : null;
}

// ---------- checks ----------
export function checkLockfile(file, before, after) {
  const problems = [];
  const kind = lockKind(file, after);
  if (kind !== lockKind(file, before)) return [`${file}: lockfile format changed`];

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
  for (const [name, vs] of b) {
    if (!a.has(name)) { problems.push(`${file}: new package ${name}@${[...vs].join(",")}`); continue; }
    const byMajor = (set) => {
      const m = new Map();
      for (const v of set) { const k = majorOf(v); if (!m.has(k)) m.set(k, []); m.get(k).push(v); }
      return m;
    };
    const was = byMajor(a.get(name));
    for (const [major, list] of byMajor(vs)) {
      if (!was.has(major)) { problems.push(`${file}: ${name} moves to a new major (${[...a.get(name)].join(",")} -> ${list.join(",")})`); continue; }
      if (major.startsWith("?")) continue;
      const sort = (l) => [...l].sort(cmpVer);
      const [oldMin, oldMax] = [sort(was.get(major))[0], sort(was.get(major)).at(-1)];
      const [newMin, newMax] = [sort(list)[0], sort(list).at(-1)];
      if (cmpVer(newMin, oldMin) < 0 || cmpVer(newMax, oldMax) < 0) {
        problems.push(`${file}: ${name} goes down (${sort(was.get(major)).join(",")} -> ${sort(list).join(",")})`);
      }
    }
  }
  return problems;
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

export function checkFile(status, file, before, after) {
  const b = basename(file);
  if (status !== "modified") return [`${file}: ${status} (only modified files pass)`];
  try {
    if (LOCKFILES.has(b)) return checkLockfile(file, before(), after());
    if (b === "package.json") return checkManifest(file, before(), after());
    return [`${file}: not a lockfile or package.json`];
  } catch (e) {
    return [`${file}: could not check (${String(e.message).split("\n")[0]})`];
  }
}

// ---------- CLI ----------
function main() {
  const [repo, pr, headArg] = process.argv.slice(2);
  if (!repo || !pr) {
    console.error("usage: dp3-fix-gate.mjs <owner/repo> <pr-number> [head-sha]");
    process.exit(2);
  }
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  const ghJson = (args) => JSON.parse(gh(args));
  const prInfo = () => ghJson(["api", `repos/${repo}/pulls/${pr}`]);

  const problems = [];
  const start = prInfo();
  const head = headArg || start.head.sha;
  const merged = start.merged_at != null; // lets the gate be replayed on merged PRs
  if (!merged && start.head.sha !== head) problems.push(`the PR head moved (${start.head.sha.slice(0, 7)} != ${head.slice(0, 7)})`);
  const base = ghJson(["api", `repos/${repo}/compare/${start.base.ref}...${head}`]).merge_base_commit.sha;
  const files = gh(["api", "--paginate", `repos/${repo}/pulls/${pr}/files?per_page=100`, "--jq", ".[] | [.status, .filename] | @tsv"])
    .trim().split("\n").filter(Boolean).map((l) => l.split("\t"));
  if (files.length === 0) problems.push("the PR changes no files");
  if (files.length !== start.changed_files || files.length >= 3000) problems.push(`file list incomplete (${files.length} of ${start.changed_files})`);

  const raw = (path, ref) => () =>
    gh(["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${encodeURIComponent(path).replaceAll("%2F", "/")}?ref=${ref}`]);
  for (const [status, file] of files) problems.push(...checkFile(status, file, raw(file, base), raw(file, head)));

  if (!merged && prInfo().head.sha !== head) problems.push("the PR head moved while checking");

  console.log(`${repo}#${pr} head ${head.slice(0, 7)} base ${base.slice(0, 7)}: ${files.length} files`);
  if (problems.length) {
    console.log(`NEEDS A HUMAN (${problems.length}):`);
    for (const p of problems.slice(0, 50)) console.log(`- ${p}`);
    if (problems.length > 50) console.log(`- ... and ${problems.length - 50} more`);
    process.exit(1);
  }
  console.log("OK: lockfiles and same-major overrides only, registry tarballs only");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
