import { nativeCabinetPreviewEnabled } from "@/shared/edge/native-cabinet-preview";

export function nativeReferralPreviewEnabled(env: Readonly<Record<string, string | undefined>>) {
  return nativeCabinetPreviewEnabled(env) && env.CLEAN_PAY_V1_REFERRAL_SUMMARY === "true";
}

export type NativeReferralPreview = {
  referralCode: string | null;
  pointsBalance: string;
  bonusDays: number;
  countsByLevel: ReadonlyArray<{ level: 1 | 2 | 3; count: number }>;
};

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;
const plainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

export function decodeNativeReferralPreview(value: unknown): NativeReferralPreview | null {
  if (!plainRecord(value)) return null;
  const { referralCode, pointsBalance, bonusDays, countsByLevel } = value;
  if (referralCode !== null && (typeof referralCode !== "string" ||
    !/^[A-Za-z0-9-]{3,64}$/u.test(referralCode))) return null;
  if (typeof pointsBalance !== "string" || !/^[0-9]{1,14}(?:\.[0-9]{1,6})?$/u.test(pointsBalance)
    || !isCount(bonusDays) || !plainRecord(countsByLevel)) return null;
  const buckets: Array<{ level: 1 | 2 | 3; count: number }> = [];
  if (Object.keys(countsByLevel).some((key) => key !== "1" && key !== "2" && key !== "3")) return null;
  for (const level of [1, 2, 3] as const) {
    if (!Object.hasOwn(countsByLevel, String(level))) continue;
    const count = countsByLevel[String(level)];
    if (!isCount(count)) return null;
    buckets.push({ level, count });
  }
  return { referralCode, pointsBalance, bonusDays, countsByLevel: buckets };
}
