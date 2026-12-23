import { notFound } from "next/navigation";

import { V1ConnectPage } from "@/app/_components/v1-pages";
import { remnashopV1Enabled } from "@/shared/edge/remnashop-v1-mode";

export const dynamic = "force-dynamic";

export default function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!remnashopV1Enabled(process.env)) notFound();
  return <V1ConnectPage searchParams={searchParams} />;
}
