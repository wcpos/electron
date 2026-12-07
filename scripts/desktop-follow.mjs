import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MIRRORS } from "./check-monorepo-drift.mjs";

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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2];
  if (readFileSync(".monorepo-ref", "utf8").trim() === tag) {
    console.log(`desktop-follow: .monorepo-ref already ${tag}; nothing to do`);
    process.exit(0);
  }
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
