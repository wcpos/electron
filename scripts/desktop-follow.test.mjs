import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { MIRRORS } from "./check-monorepo-drift.mjs";
import { exactMirrors, nextDesktopVersion, setVersion } from "./desktop-follow.mjs";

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
