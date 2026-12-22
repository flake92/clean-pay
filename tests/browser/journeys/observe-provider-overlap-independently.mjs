import { createJourneySanitizedErrorEvidence } from "./journey-error-evidence.mjs";
import {
  observeIndependentProvider,
  parseLiveOverlapArguments,
} from "./run-production-image-live-overlap.mjs";

try {
  const { phase, plan } = parseLiveOverlapArguments(["run", ...process.argv.slice(2)]);
  if (phase !== null) throw new Error("Independent provider observation accepts no release phase.");
  await observeIndependentProvider(plan);
} catch (error) {
  process.stderr.write(JSON.stringify({
    status: "independent_provider_observation_failed",
    ...createJourneySanitizedErrorEvidence(error),
  }) + "\n");
  process.exitCode = 1;
}
