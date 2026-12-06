// Every file electron mirrors from wcpos/monorepo, and how it must relate to the monorepo's file at
// .monorepo-ref. Nothing is shared at runtime (102d0d9); this is a drift check only.
// `monorepo` defaults to the same path as `local`; `file#a.b` names a JSON value inside a file.
// Usage: node scripts/check-monorepo-drift.mjs (needs GH_TOKEN or a `gh` login).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const MIRRORS = [
  { local: "scripts/patch-rxdb-premium-sqlite-query-translation.mjs", relation: "exact" },
  { local: "scripts/rxdb-premium-sqlite-query-translation.test.mjs", relation: "exact" },
  { local: "scripts/patch-rxdb-premium-open-write-count.mjs", relation: "exact" },
  { local: "scripts/rxdb-premium-open-write-count.test.mjs", relation: "exact" },
  { local: "src/main/redact.ts", monorepo: "packages/utils/src/logger/redact.ts", relation: "exact" },
  { local: "src/main/device-key.ts", monorepo: "packages/printer/src/transport/device-key.ts", relation: "lines-subset" },
  { local: "src/main/translations/locales.json", monorepo: "packages/core/src/hooks/use-locale/locales.json", relation: "json-equal" },
  { local: "patches/rxdb@17.6.0.patch", relation: "patch-files-subset", why: "main runs storage only (422b1a3)" },
  { local: "src/ipc-channels.ts", monorepo: "packages/printer/src/ipc/channels.cts", relation: "channel-names-subset" },
  { local: "package.json#dependencies.rxdb", monorepo: "package.json#devDependencies.rxdb", relation: "dep-equal" },
  { local: "package.json#dependencies.rxdb-premium", monorepo: "package.json#devDependencies.rxdb-premium", relation: "dep-equal" },
  {
    local: "src/main/pii-redact.ts",
    monorepo: "packages/utils/src/logger/sentry-core.ts",
    relation: "different",
    why: "subset of the walkers; electron drops a throwing event whole (sentry-filters.ts)",
  },
];

const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const lines = (content) => String(content).split("\n");

// Each relation returns a problem string, or undefined when the pair holds.
const RELATIONS = {
  exact: (local, monorepo) => (sha256(local) === sha256(monorepo) ? undefined : "content differs (sha256)"),
  "json-equal": (local, monorepo) =>
    isDeepStrictEqual(JSON.parse(local), JSON.parse(monorepo)) ? undefined : "parsed JSON differs",
  "lines-subset": (local, monorepo) => {
    const theirs = lines(monorepo);
    let at = 0;
    for (const line of lines(local)) {
      while (at < theirs.length && theirs[at] !== line) at++;
      if (at === theirs.length) return `line not in the monorepo file, in order: ${JSON.stringify(line)}`;
      at++;
    }
  },
  "patch-files-subset": (local, monorepo) => {
    const ours = patchBlocks(local);
    if (ours.size === 0) return "no `diff --git` blocks in the local patch";
    const theirs = patchBlocks(monorepo);
    for (const [header, block] of ours) {
      if (!theirs.has(header)) return `monorepo patch has no block for ${header}`;
      if (theirs.get(header) !== block) return `block differs: ${header}`;
    }
  },
  "channel-names-subset": (localSource, monorepoSource) => {
    // Comments are not declarations: a commented-out array or prefix must not stand in for the real one.
    const [local, monorepo] = [localSource, monorepoSource].map((source) => String(source).replace(COMMENTS, ""));
    for (const name of ["INVOKE_CHANNELS", "SEND_CHANNELS", "ON_CHANNELS"]) {
      const ours = channelArray(local, name);
      const theirs = channelArray(monorepo, name);
      if (!ours?.length || !theirs?.length) return `${name} is not a non-empty literal array on both sides`;
      const missing = theirs.filter((channel) => !ours.includes(channel));
      if (missing.length) return `${name} lacks ${missing.join(", ")}`;
    }
    const prefix = (source) => /export const RXDB_IPC_CHANNEL_PREFIX = ['"]([^'"]+)['"]/.exec(source)?.[1];
    const [ours, theirs] = [prefix(local), prefix(monorepo)];
    if (!ours || ours !== theirs) return `RXDB_IPC_CHANNEL_PREFIX ${ours} != ${theirs}`;
  },
  "dep-equal": (local, monorepo) =>
    typeof local === "string" && local !== "" && local === monorepo ? undefined : `${local} != ${monorepo}`,
  different: () => undefined,
};

function patchBlocks(patch) {
  const blocks = new Map();
  for (const block of String(patch).split(/^(?=diff --git )/m).filter((part) => part.startsWith("diff --git ")))
    blocks.set(block.slice(0, block.indexOf("\n")), block);
  return blocks;
}

function channelArray(source, name) {
  // The literal must end the declaration: only `as const` / `satisfies <type>` may follow the `]`.
  const declaration = new RegExp(`export const ${name} = \\[([^\\]]*)\\](?:\\s+as const)?(?:\\s+satisfies [^;\\n]+)?\\s*;`);
  const body = declaration.exec(String(source))?.[1];
  if (body === undefined) return undefined;
  // Anything but a plain string literal makes the array unreadable.
  const items = body.split(",").map((item) => item.trim()).filter(Boolean);
  const names = items.map((item) => /^(['"])([^'"]+)\1$/.exec(item)?.[2]);
  return names.includes(undefined) ? undefined : names;
}

// `path#a.b` reads the file and walks the JSON path; a plain path is the file content.
async function resolveSide(read, spec) {
  const [path, pointer] = spec.split("#");
  const content = await read(path);
  return pointer === undefined ? content : pointer.split(".").reduce((value, key) => value?.[key], JSON.parse(content));
}

/**
 * Checks every mirror; returns one problem string per failing entry (empty = no drift).
 * A missing file on either side, an unknown relation, or a `different` entry without `why` is a problem.
 */
export async function checkMirrors(fetchMonorepoFile, readLocal, mirrors = MIRRORS) {
  const problems = [];
  for (const mirror of mirrors) {
    const monorepoPath = mirror.monorepo ?? mirror.local;
    const label = `${mirror.local} vs wcpos/monorepo/${monorepoPath} (${mirror.relation})`;
    const compare = Object.hasOwn(RELATIONS, mirror.relation) ? RELATIONS[mirror.relation] : undefined;
    if (!compare) { problems.push(`${label}: unknown relation`); continue; }
    if (mirror.relation === "different" && !mirror.why?.trim()) { problems.push(`${label}: needs a why`); continue; }
    try {
      const local = await resolveSide(readLocal, mirror.local);
      const monorepo = await resolveSide(fetchMonorepoFile, monorepoPath);
      const problem = compare(local, monorepo);
      if (problem) problems.push(`${label}: ${problem}`);
    } catch (error) {
      problems.push(`${label}: ${error.message.split("\n")[0]}`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const ref = readFileSync(resolve(root, ".monorepo-ref"), "utf8").trim();
  const fetchMonorepoFile = async (path) =>
    execFileSync("gh", ["api", `repos/wcpos/monorepo/contents/${path}?ref=${ref}`, "-H", "Accept: application/vnd.github.raw"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  const readLocal = async (path) => readFileSync(resolve(root, path));
  const problems = await checkMirrors(fetchMonorepoFile, readLocal);
  for (const problem of problems) console.log(`::error::${problem} at ${ref}: copy the monorepo file over the local one, or bump .monorepo-ref`);
  if (problems.length) process.exit(1);
  console.log(`monorepo drift: all ${MIRRORS.length} mirrors hold against wcpos/monorepo at ${ref}`);
}
