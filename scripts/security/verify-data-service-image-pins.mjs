import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const pins = {
  postgres: {
    local: "postgres:17-alpine@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73",
    mirror: "public.ecr.aws/docker/library/postgres@sha256:18cfe3ef5e6815560c98237d6216d1e5119702fb0f3894c8785dd58b8bbe5d73",
  },
  redis: {
    local: "redis:7-alpine@sha256:ff02b58f971e7d7d156a1267e283fcbbeee91773b6aa36c49dac28ecfe28eadf",
    mirror: "public.ecr.aws/docker/library/redis@sha256:ff02b58f971e7d7d156a1267e283fcbbeee91773b6aa36c49dac28ecfe28eadf",
  },
};

function expected(role, mode) {
  if (!Object.hasOwn(pins, role) || !["local", "mirror"].includes(mode)) throw new Error("missing or unsupported renderer mode/role");
  return pins[role][mode];
}

export function resolveDataServiceImages(config, mode) {
  // Compose config can render all services even when given a service selector.
  // Accept only the two-role projection or the exact audited full sandbox shape.
  const shape = Object.keys(config?.services ?? {}).sort().join(",");
  const sandbox = "app,db-grant-sync,db-role-provision,migration,postgres,reconciliation-worker,redis,retention-hold,retention-worker";
  if (shape !== "postgres,redis" && shape !== sandbox) throw new Error("unexpected Compose sandbox service set");
  return ["postgres", "redis"].map((role) => {
    const pin = expected(role, mode);
    if (config.services[role]?.image !== pin) throw new Error("resolved image outside the fixed pin for " + role);
    return pin;
  });
}

export function verifyDataServiceMetadata(image, role, mode) {
  const expectedPin = expected(role, mode);
  const digest = expectedPin.split("@")[1];
  const accepted = mode === "mirror" ? [expectedPin]
    : [role + "@" + digest, "docker.io/library/" + role + "@" + digest];
  if (image?.Os !== "linux" || !/^[a-z0-9]+$/.test(image.Architecture ?? "")
      || (mode === "mirror" && image.Architecture !== "amd64")
      || !Array.isArray(image.RepoDigests) || !image.RepoDigests.some((ref) => accepted.includes(ref))) {
    throw new Error("engine did not report the fixed image digest and required runtime platform for " + role);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [operation, mode, role] = process.argv.slice(2);
  try {
    const json = JSON.parse(readFileSync(0, "utf8"));
    if (operation === "resolve") console.log(resolveDataServiceImages(json, mode).join("\n"));
    else if (operation === "metadata") verifyDataServiceMetadata(json, role, mode);
    else throw new Error("missing pin check operation");
  } catch (error) {
    console.error("data-service pin verification: " + error.message);
    process.exitCode = 1;
  }
}
