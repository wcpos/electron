import test from "node:test";
import assert from "node:assert/strict";
import { checkMirrors, MIRRORS } from "./check-monorepo-drift.mjs";

// In-memory sides: a path absent from the map is a missing file, as gh api's 404 or readFileSync's ENOENT would be.
const reader = (files) => async (path) => {
  if (!Object.hasOwn(files, path)) throw new Error(`no such file: ${path}`);
  return files[path];
};
const run = (mirror, local, monorepo) => checkMirrors(reader(monorepo), reader(local), [mirror]);

const channels = (invoke, send, on, prefix = "rxdb-ipc-renderer-storage|") => `
export const INVOKE_CHANNELS = [\n${invoke.map((c) => `\t'${c}',`).join("\n")}\n] as const;
export const SEND_CHANNELS = [${send.map((c) => `'${c}'`).join(", ")}] as const;
export const ON_CHANNELS = [${on.map((c) => `"${c}"`).join(", ")}] as const;
export const RXDB_IPC_CHANNEL_PREFIX = '${prefix}';
`;
const block = (file, body) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${body}\n`;
const pkg = (kind, rxdb) => JSON.stringify({ [kind]: { rxdb } });

// Per relation: a fixture pair that holds, then drifted variants that must each be a problem.
const CASES = {
  exact: {
    mirror: { local: "a.mjs", relation: "exact" },
    pass: [{ "a.mjs": "x\n" }, { "a.mjs": Buffer.from("x\n") }],
    fail: { "one byte differs": [{ "a.mjs": "x\n" }, { "a.mjs": "x \n" }] },
  },
  "json-equal": {
    mirror: { local: "l.json", monorepo: "m.json", relation: "json-equal" },
    pass: [{ "l.json": '{"gsw":{"name":"Swiss German","nativeName":"S"}}' }, { "m.json": '{\n  "gsw": {\n    "nativeName": "S",\n    "name": "Swiss German"\n  }\n}\n' }],
    fail: {
      "a renamed key": [{ "l.json": '{"gsw":{"native":"S"}}' }, { "m.json": '{"gsw":{"nativeName":"S"}}' }],
      "invalid JSON": [{ "l.json": "{" }, { "m.json": "{}" }],
    },
  },
  "lines-subset": {
    mirror: { local: "dk.ts", monorepo: "dk2.ts", relation: "lines-subset" },
    pass: [{ "dk.ts": "a\nc\n" }, { "dk2.ts": "a\nb\nc\n" }],
    fail: {
      "a local-only line": [{ "dk.ts": "a\nz\nc\n" }, { "dk2.ts": "a\nb\nc\n" }],
      "lines out of order": [{ "dk.ts": "c\na\n" }, { "dk2.ts": "a\nb\nc\n" }],
    },
  },
  "patch-files-subset": {
    mirror: { local: "p.patch", relation: "patch-files-subset", why: "storage only" },
    pass: [{ "p.patch": block("sqlite.js", "+x") }, { "p.patch": block("sqlite.js", "+x") + block("rx-change-event.js", "+y") }],
    fail: {
      "a hunk differs": [{ "p.patch": block("sqlite.js", "+x") }, { "p.patch": block("sqlite.js", "+z") }],
      "a file only in the local patch": [{ "p.patch": block("other.js", "+x") }, { "p.patch": block("sqlite.js", "+x") }],
      "no diff --git blocks": [{ "p.patch": "garbage\n" }, { "p.patch": "garbage\n" }],
    },
  },
  "channel-names-subset": {
    mirror: { local: "ipc.ts", monorepo: "channels.cts", relation: "channel-names-subset" },
    pass: [
      { "ipc.ts": channels(["a", "b", "extra"], ["s"], ["o"]) },
      { "channels.cts": channels(["b", "a"], ["s"], ["o"]).replace("] as const;", "] as const satisfies readonly (keyof IpcInvokeChannels)[];") },
    ],
    fail: {
      "an invoke channel missing": [{ "ipc.ts": channels(["a"], ["s"], ["o"]) }, { "channels.cts": channels(["a", "usb-query-model"], ["s"], ["o"]) }],
      "a send channel missing": [{ "ipc.ts": channels(["a"], [], ["o"]) }, { "channels.cts": channels(["a"], ["s"], ["o"]) }],
      "an on channel missing": [{ "ipc.ts": channels(["a"], ["s"], ["o"]) }, { "channels.cts": channels(["a"], ["s"], ["o", "p"]) }],
      "the rxdb prefix differs": [{ "ipc.ts": channels(["a"], ["s"], ["o"], "x|") }, { "channels.cts": channels(["a"], ["s"], ["o"]) }],
      "a channel commented out locally": [
        { "ipc.ts": channels(["a"], ["s"], ["o"]).replace("\t'a',", "\t'a',\n\t// 'usb-query-model',\n\t/* 'novu', */") },
        { "channels.cts": channels(["a", "usb-query-model"], ["s"], ["o"]) },
      ],
      "a commented-out declaration ahead of the real one": [
        { "ipc.ts": channels(["a"], ["s"], ["o"]) },
        { "channels.cts": `/* export const INVOKE_CHANNELS = ['a']; */\n${channels(["a", "usb-query-model"], ["s"], ["o"])}` },
      ],
      "a commented-out prefix ahead of the real one": [
        { "ipc.ts": channels(["a"], ["s"], ["o"]) },
        { "channels.cts": `// export const RXDB_IPC_CHANNEL_PREFIX = 'rxdb-ipc-renderer-storage|';\n${channels(["a"], ["s"], ["o"], "other|")}` },
      ],
      "a trailing expression in the monorepo": [
        { "ipc.ts": channels(["a"], ["s"], ["o"]) },
        { "channels.cts": channels(["a"], ["s"], ["o"]).replace("] as const;", "].concat('usb-query-model') as const;") },
      ],
      "a trailing expression locally": [
        { "ipc.ts": channels(["a"], ["s"], ["o"]).replace("] as const;", "].filter(Boolean) as const;") },
        { "channels.cts": channels(["a"], ["s"], ["o"]) },
      ],
      "a non-literal element locally": [{ "ipc.ts": channels(["a"], ["s"], ["o"]).replace("\t'a',", "\t'a',\n\t...MORE,") }, { "channels.cts": channels(["a"], ["s"], ["o"]) }],
      "a non-literal element in the monorepo": [{ "ipc.ts": channels(["a"], ["s"], ["o"]) }, { "channels.cts": channels(["a"], ["s"], ["o"]).replace("\t'a',", "\t'a',\n\tDYNAMIC,") }],
      "an array missing": [{ "ipc.ts": "export const INVOKE_CHANNELS = ['a'];" }, { "channels.cts": channels(["a"], ["s"], ["o"]) }],
    },
  },
  "dep-equal": {
    mirror: { local: "package.json#dependencies.rxdb", monorepo: "package.json#devDependencies.rxdb", relation: "dep-equal" },
    pass: [{ "package.json": pkg("dependencies", "17.6.0") }, { "package.json": pkg("devDependencies", "17.6.0") }],
    fail: {
      "a version differs": [{ "package.json": pkg("dependencies", "17.6.0") }, { "package.json": pkg("devDependencies", "17.7.0") }],
      "absent on both sides": [{ "package.json": "{}" }, { "package.json": "{}" }],
    },
  },
  different: {
    mirror: { local: "pii.ts", monorepo: "core.ts", relation: "different", why: "deliberate" },
    pass: [{ "pii.ts": "a" }, { "core.ts": "b" }],
    fail: {},
  },
};

for (const [relation, { mirror, pass, fail }] of Object.entries(CASES)) {
  const [local, monorepo] = pass;
  const localPath = mirror.local.split("#")[0];
  const monorepoPath = (mirror.monorepo ?? mirror.local).split("#")[0];

  test(`${relation}: a matching pair has no problem`, async () => {
    assert.deepEqual(await run(mirror, local, monorepo), []);
  });
  for (const [name, [driftLocal, driftMonorepo]] of Object.entries(fail)) {
    test(`${relation}: ${name} is a problem`, async () => {
      const problems = await run(mirror, driftLocal, driftMonorepo);
      assert.equal(problems.length, 1, problems.join("\n"));
      assert.ok(problems[0].startsWith(`${mirror.local} vs wcpos/monorepo/`), problems[0]);
    });
  }
  test(`${relation}: a missing local file is a problem`, async () => {
    assert.match((await run(mirror, {}, monorepo)).join(), new RegExp(`no such file: ${localPath}`));
  });
  test(`${relation}: a missing monorepo file is a problem`, async () => {
    assert.match((await run(mirror, local, {})).join(), new RegExp(`no such file: ${monorepoPath}`));
  });
}

test("every relation in MIRRORS has fixtures here, so none goes untested", () => {
  for (const { relation } of MIRRORS) assert.ok(Object.hasOwn(CASES, relation), relation);
});

test("an unknown relation name is a problem, not a pass", async () => {
  for (const relation of ["sha-equal", "toString", undefined]) {
    const problems = await run({ local: "a", relation }, { a: "x" }, { a: "x" });
    assert.deepEqual(problems, [`a vs wcpos/monorepo/a (${relation}): unknown relation`]);
  }
});

test("a `different` entry without a why is a problem", async () => {
  const problems = await run({ local: "a", relation: "different", why: " " }, { a: "x" }, { a: "y" });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /needs a why/);
});

test("one problem per drifted entry; the matching ones stay quiet", async () => {
  const files = { "a.mjs": "x", "b.mjs": "y" };
  const mirrors = [{ local: "a.mjs", relation: "exact" }, { local: "b.mjs", relation: "exact" }];
  const problems = await checkMirrors(reader({ "a.mjs": "x", "b.mjs": "z" }), reader(files), mirrors);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^b\.mjs vs/);
});

test("MIRRORS covers every pair the shell script checked", () => {
  const pairs = new Set(MIRRORS.map((m) => `${m.local}:${m.monorepo ?? m.local}:${m.relation}`));
  for (const pair of [
    "scripts/patch-rxdb-premium-sqlite-query-translation.mjs:scripts/patch-rxdb-premium-sqlite-query-translation.mjs:exact",
    "scripts/rxdb-premium-sqlite-query-translation.test.mjs:scripts/rxdb-premium-sqlite-query-translation.test.mjs:exact",
    "scripts/patch-rxdb-premium-open-write-count.mjs:scripts/patch-rxdb-premium-open-write-count.mjs:exact",
    "scripts/rxdb-premium-open-write-count.test.mjs:scripts/rxdb-premium-open-write-count.test.mjs:exact",
    "src/main/redact.ts:packages/utils/src/logger/redact.ts:exact",
    "package.json#dependencies.rxdb:package.json#devDependencies.rxdb:dep-equal",
    "package.json#dependencies.rxdb-premium:package.json#devDependencies.rxdb-premium:dep-equal",
  ])
    assert.ok(pairs.has(pair), pair);
});
