import { notFound, redirect } from "next/navigation";

import { V1PaymentResultPage } from "@/app/_components/v1-pages";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";

export const dynamic = "force-dynamic";

/** RemnaShop sends the customer here from the payment page. */
export default async function PaymentResultPage({ searchParams }: {
  searchParams: Promise<{ order_id?: string | string[] }>;
}) {
  if (!remnashopV1Enabled(process.env)) notFound();
  const { order_id: value } = await searchParams;
  if (typeof value !== "string" || !/^[1-9]\d{0,14}$/u.test(value)) redirect("/cabinet");
  return <V1PaymentResultPage orderId={Number(value)} />;
}
