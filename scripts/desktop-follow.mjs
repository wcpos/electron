import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MIRRORS } from "./check-monorepo-drift.mjs";

export function assertTagAdvancesPin(pin, tag) {
  const pattern = /^v(\d+)\.(\d+)\.(\d+)$/;
  const pinned = pattern.exec(pin);
  const app = pattern.exec(tag);
  if (!pinned) throw new Error(`.monorepo-ref ${pin} is not a vX.Y.Z tag`);
  if (!app) throw new Error(`app tag ${tag} is not a vX.Y.Z tag`);
  const change = app.slice(1).map((part, index) => BigInt(part) - BigInt(pinned[index + 1])).find(Boolean) ?? 0n;
  if (change < 0n) throw new Error(`app tag ${tag} is older than .monorepo-ref ${pin}; refusing to move desktop backwards`);
}

export function nextDesktopVersion(current, appTag) {
  const desktop = /^(\d+)\.(\d+)\.(\d+)$/.exec(current);
  const app = /^v(\d+)\.(\d+)\.(\d+)$/.exec(appTag);
  if (!desktop) throw new Error(`invalid desktop version: ${current}`);
  if (!app) throw new Error(`invalid app tag: ${appTag}`);
  const laneChange = (BigInt(app[1]) - BigInt(desktop[1])) || (BigInt(app[2]) - BigInt(desktop[2]));
  if (laneChange < 0n) throw new Error(`app tag ${appTag} is behind desktop ${current}'s lane`);
  return `${app[1]}.${app[2]}.${laneChange > 0n ? 0 : BigInt(desktop[3]) + 1n}`;
}

export function exactMirrors(mirrors) {
  return mirrors
    .filter(({ local, monorepo = local, relation }) => relation === "exact" && !local.includes("#") && !monorepo.includes("#"))
    .map(({ local, monorepo = local }) => ({ local, monorepo }));
}

export function setVersion(packageJsonText, version) {
  const field = /("version"[ \t]*:[ \t]*")[^"\r\n]*"/;
  if (!field.test(packageJsonText)) throw new Error("no version line in package.json");
  return packageJsonText.replace(field, (_, prefix) => `${prefix}${version}"`);
}

export function shouldStartPublish(pr, packageVersion) {
  if (pr?.merged !== true) return { publish: false, reason: "merged" };
  if (pr.base?.ref !== "main") return { publish: false, reason: "base.ref" };
  if (pr.head?.repo?.full_name !== "wcpos/electron") return { publish: false, reason: "head.repo.full_name" };
  const release = typeof pr.head.ref === "string" && /^release\/(\d+\.\d+\.\d+)$/.exec(pr.head.ref);
  if (!release) return { publish: false, reason: "head.ref" };
  if (!Array.isArray(pr.labels) || !pr.labels.some((label) => label?.name === "desktop-follow")) return { publish: false, reason: "desktop-follow label" };
  if (pr.user?.login !== "translations-ci[bot]") return { publish: false, reason: "user.login" };
  if (release[1] !== packageVersion) return { publish: false, reason: "packageVersion" };
  return { publish: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2];
  if (tag === "--should-publish") {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    const decision = shouldStartPublish(event?.pull_request, pkg?.version);
    console.log(decision.publish ? "publish=yes" : `publish=no reason=${decision.reason}`);
    process.exit(0);
  }
  const pin = readFileSync(".monorepo-ref", "utf8").trim();
  if (pin === tag) {
    console.log(`desktop-follow: .monorepo-ref already ${tag}; nothing to do`);
    process.exit(0);
  }
  assertTagAdvancesPin(pin, tag);
  const packageText = readFileSync("package.json", "utf8");
  const version = nextDesktopVersion(JSON.parse(packageText).version, tag);
  writeFileSync(".monorepo-ref", `${tag}\n`);
  writeFileSync("package.json", setVersion(packageText, version));
  for (const { local, monorepo } of exactMirrors(MIRRORS)) {
    const bytes = execFileSync("gh", ["api", `repos/wcpos/monorepo/contents/${monorepo}?ref=${tag}`, "-H", "Accept: application/vnd.github.raw"]);
    if (!readFileSync(local).equals(bytes)) {
      writeFileSync(local, bytes);
      console.log(`copied ${local}`);
    }
  }
  console.log(`version=${version}`);
}
