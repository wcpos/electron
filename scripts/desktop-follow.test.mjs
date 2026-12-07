import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MIRRORS } from "./check-monorepo-drift.mjs";
import { assertTagAdvancesPin, exactMirrors, nextDesktopVersion, setVersion, shouldStartPublish } from "./desktop-follow.mjs";

test("an older app tag cannot move the pin backwards", () => {
  for (const [pin, tag] of [["v2.0.5", "v2.0.4"], ["v2.0.10", "v2.0.9"], ["v2.1.0", "v2.0.9"], ["v3.0.0", "v2.9.9"]]) {
    assert.throws(() => assertTagAdvancesPin(pin, tag), {
      message: `app tag ${tag} is older than .monorepo-ref ${pin}; refusing to move desktop backwards`,
    });
  }
});

test("an equal or newer app tag is accepted", () => {
  for (const [pin, tag] of [["v2.0.5", "v2.0.6"], ["v2.0.9", "v2.0.10"], ["v2.0.9", "v2.1.0"], ["v2.0.5", "v2.0.5"]]) {
    assert.equal(assertTagAdvancesPin(pin, tag), undefined);
  }
});

test("the pin and app tag must both be vX.Y.Z tags", () => {
  assert.throws(() => assertTagAdvancesPin("3c82de5e", "v2.0.6"), { message: ".monorepo-ref 3c82de5e is not a vX.Y.Z tag" });
  assert.throws(() => assertTagAdvancesPin("v2.0.5", "2.0.6"), { message: "app tag 2.0.6 is not a vX.Y.Z tag" });
});

test("the same app lane increments the desktop patch", () => {
  assert.equal(nextDesktopVersion("2.0.7", "v2.0.5"), "2.0.8");
});

test("a newer app minor starts at patch zero", () => {
  assert.equal(nextDesktopVersion("2.0.9", "v2.1.0"), "2.1.0");
});

test("a newer major takes precedence over a lower minor", () => {
  assert.equal(nextDesktopVersion("2.10.3", "v3.0.7"), "3.0.0");
});

test("an older app lane is rejected", () => {
  assert.throws(() => nextDesktopVersion("2.1.3", "v2.0.9"), { message: "app tag v2.0.9 is behind desktop 2.1.3's lane" });
});

test("an app version without the tag prefix is rejected", () => {
  assert.throws(() => nextDesktopVersion("2.0.7", "2.0.5"));
});

test("a prerelease tag is rejected", () => {
  assert.throws(() => nextDesktopVersion("2.0.7", "v2.0.5-beta.1"));
});

test("an invalid current desktop version is rejected", () => {
  assert.throws(() => nextDesktopVersion("v2.0.7", "v2.0.5"));
});

test("only exact whole-file mirrors are copied, including redact.ts from its monorepo path", () => {
  const copies = exactMirrors(MIRRORS);
  assert.deepEqual(copies.find(({ local }) => local === "src/main/redact.ts"), {
    local: "src/main/redact.ts", monorepo: "packages/utils/src/logger/redact.ts",
  });
  for (const { local, monorepo } of copies) {
    assert.doesNotMatch(local, /#/);
    assert.doesNotMatch(monorepo, /#/);
    assert.equal(MIRRORS.find((mirror) => mirror.local === local).relation, "exact");
  }
  assert.deepEqual(exactMirrors([
    { local: "copy", relation: "exact" },
    { local: "pkg#key", monorepo: "source", relation: "exact" },
    { local: "pkg", monorepo: "source#key", relation: "exact" },
  ]), [{ local: "copy", monorepo: "copy" }]);
});

test("setting the real package version changes exactly one line", () => {
  const text = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const current = JSON.parse(text).version;
  const next = nextDesktopVersion(current, `v${current}`);
  const updated = setVersion(text, next);
  assert.equal(JSON.parse(updated).version, next);
  assert.equal(updated, text.replace(`\t"version": "${current}",\n`, `\t"version": "${next}",\n`));
});

test("setting a version preserves later version fields and requires a version line", () => {
  const text = '{"version": "1", "nested": {"version": "1"}}';
  assert.equal(setVersion(text, "2"), '{"version": "2", "nested": {"version": "1"}}');
  assert.throws(() => setVersion("{}", "2"));
});

const mergedPr = {
  merged: true,
  base: { ref: "main" },
  head: { ref: "release/2.0.8", repo: { full_name: "wcpos/electron" } },
  labels: [{ name: "desktop-follow" }],
  user: { login: "translations-ci[bot]" },
};
const translationHead = { ...mergedPr.head, ref: "chore/update-translation-version" };
const handCutHead = { ...mergedPr.head, ref: "release/2.0.7" };
const mini = { login: "wcpos-mini[bot]" };

test("the merged desktop-follow PR starts Publish", () => {
  assert.deepEqual(shouldStartPublish(mergedPr, "2.0.8"), { publish: true });
});

for (const [name, changes, reason, version = "2.0.8"] of [
  ["translation PR", { head: translationHead, labels: [] }, "head.ref"],
  ["translation PR with desktop-follow label", { head: translationHead }, "head.ref"],
  ["sync copy", { head: { ...mergedPr.head, ref: "fix/pii-redact-monorepo-copy" }, user: mini, labels: [] }, "head.ref"],
  ["Dependabot", { head: { ...mergedPr.head, ref: "dependabot/npm_and_yarn/x" }, user: { login: "dependabot[bot]" } }, "head.ref"],
  ["hand-cut release", { head: handCutHead, user: mini, labels: [] }, "desktop-follow label", "2.0.7"],
  ["hand-cut release with desktop-follow label", { head: handCutHead, user: mini }, "user.login", "2.0.7"],
  ["fork", { head: { ...mergedPr.head, repo: { full_name: "someone/electron" } } }, "head.repo.full_name"],
  ["closed without merging", { merged: false }, "merged"],
  ["stable base", { base: { ref: "1.11.x" } }, "base.ref"],
  ["package version mismatch", {}, "packageVersion", "2.0.7"],
]) {
  test(`${name} does not start Publish`, () => {
    assert.deepEqual(shouldStartPublish({ ...mergedPr, ...changes }, version), { publish: false, reason });
  });
}

test("the closed-PR workflow checks out only the merge and dispatches without publishing", () => {
  const workflow = readFileSync(new URL("../.github/workflows/desktop-follow-publish.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s*pull_request:\s*$/m);
  assert.match(workflow, /^\s*types: \[closed\]\s*$/m);
  assert.deepEqual(workflow.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("ref:")), [
    "ref: ${{ github.event.pull_request.merge_commit_sha }}",
  ]);
  assert.match(workflow, /gh workflow run tag-and-release\.yml/);
  for (const forbidden of ["pull_request_target", "workflow_run", "secrets.", "head.sha", "head.ref", "release edit", "draft=false", "--latest", "releases/", "git tag", "git push"]) {
    assert.equal(workflow.includes(forbidden), false, `unexpected ${forbidden}`);
  }
});
