import { readStagingLegacyHistory } from "@/app/_composition/staging-legacy-archive-runtime";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return readStagingLegacyHistory(request);
}
