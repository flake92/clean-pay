import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const tagPattern = /^v(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})\.(?:0|[1-9]\d{0,7})$/u;
const gitSha = /^[a-f0-9]{40}$/u;
const revisionPattern = /^[a-z0-9_]{1,32}$/u;
const api = "https://api.github.com/repos/remnashop/remnashop";

function pin(value) {
  if (!value || typeof value !== "object"
      || typeof value.tag !== "string" || !tagPattern.test(value.tag)
      || typeof value.sha !== "string" || !gitSha.test(value.sha)
      || typeof value.revision !== "string" || !revisionPattern.test(value.revision)) {
    throw Error("Pin requires a stable version tag, full SHA and exact Alembic revision");
  }
  return { tag: value.tag, sha: value.sha, revision: value.revision };
}

export function readCandidate(value) {
  if (!value || typeof value !== "object" || !Object.hasOwn(value, "candidate")) {
    throw Error("Candidate manifest is invalid");
  }
  const baseline = pin(value.baseline);
  if (value.candidate === null) return { baseline, candidate: null };
  const candidate = pin(value.candidate);
  const a = baseline.tag.slice(1).split(".").map(Number);
  const b = candidate.tag.slice(1).split(".").map(Number);
  const difference = b.map((item, index) => item - a[index]).find(item => item !== 0) ?? 0;
  if (difference <= 0 || candidate.sha === baseline.sha) throw Error("Candidate must be a newer distinct release");
  return { baseline, candidate };
}

async function github(path) {
  const response = await fetch(api + path, {
    redirect: "error", signal: AbortSignal.timeout(10000),
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw Error(`Official release lookup failed (HTTP ${response.status})`);
  return response.json();
}

async function verify(pin) {
  const release = await github(`/releases/tags/${pin.tag}`);
  if (release.tag_name !== pin.tag || release.draft !== false || release.prerelease !== false) {
    throw Error("Upstream release does not match the reviewed stable tag");
  }
  let ref = (await github(`/git/ref/tags/${pin.tag}`)).object;
  for (let depth = 0; ref?.type === "tag" && depth < 5; depth += 1) {
    if (!gitSha.test(ref.sha)) throw Error("Invalid annotated tag object");
    ref = (await github(`/git/tags/${ref.sha}`)).object;
  }
  if (ref?.type !== "commit" || ref.sha !== pin.sha) throw Error("Official tag does not resolve to the pinned SHA");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = readCandidate(JSON.parse(await readFile(process.argv[2], "utf8")));
  if (manifest.candidate === null) {
    await appendFile(process.env.GITHUB_OUTPUT, "ready=false\n");
    console.log("No reviewed candidate; no deployment or sandbox starts.");
  } else {
    await Promise.all([verify(manifest.baseline),verify(manifest.candidate)]);
    const { baseline, candidate } = manifest;
    await appendFile(process.env.GITHUB_OUTPUT, [
      "ready=true", "from_sha=" + baseline.sha, "to_sha=" + candidate.sha,
      "from_revision=" + baseline.revision, "to_revision=" + candidate.revision,
      "from_tag=" + baseline.tag, "to_tag=" + candidate.tag, "",
    ].join("\n"));
  }
}
