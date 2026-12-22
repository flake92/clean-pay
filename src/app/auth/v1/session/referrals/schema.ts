import { z } from "zod";
const level = z.enum(["1","2","3"]);
const decimal = z.string().regex(/^[0-9]{1,14}(?:\.[0-9]{1,6})?$/u);
const count = z.number().int().min(0).max(2147483647);
const rewardType = z.enum(["POINTS","EXTRA_DAYS"]);
export const ownReferralSummary = z.object({
  referral_code: z.string().regex(/^[A-Za-z0-9-]{3,64}$/u).nullable(),
  points: decimal,
  bonus_days: count,
  counts_by_level: z.partialRecord(level,count),
  rewards: z.array(z.object({ type:rewardType, amount:decimal, created_at:z.iso.datetime({offset:true}) })).max(1000),
  program: z.object({ enabled:z.boolean(), reward_type:rewardType, reward_strategy:z.enum(["AMOUNT","PERCENT"]),
    accrual_strategy:z.enum(["FIRST_PAYMENT","EVERY_PAYMENT"]), reward_amounts:z.partialRecord(level,decimal), max_level:z.number().int().min(1).max(3) }),
}).transform(value=>({
  referralCode:value.referral_code,
  pointsBalance:value.points,
  bonusDays:value.bonus_days,
  countsByLevel:value.counts_by_level,
  rewards:value.rewards.map(r=>({type:r.type,amount:r.amount,createdAt:r.created_at})),
  program:{enabled:value.program.enabled,rewardType:value.program.reward_type,rewardStrategy:value.program.reward_strategy,
    accrualStrategy:value.program.accrual_strategy,rewardAmounts:value.program.reward_amounts,maxLevel:value.program.max_level},
}));
