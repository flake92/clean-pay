"use client";
import { StagingGiftPanel, type StagingGiftCheckout, type StagingGiftSubmit } from "@/frontend/components/staging-gift-panel";
const routes={
  checkout:"/auth/v1/session/gifts/staging-checkout",
  reveal:"/auth/v1/session/gifts/staging-reveal",
  redeem:"/auth/v1/session/gifts/staging-redeem",
} as const;
const submit:StagingGiftSubmit=async(action,payload)=>{
  const response=await fetch(routes[action],{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),
    credentials:"same-origin",cache:"no-store",redirect:"error",
  });
  const result={status:response.status,body:null as Record<string,unknown>|null};
  if(response.ok){
    const value:unknown=await response.json();
    if(value && typeof value==="object" && !Array.isArray(value))result.body=value as Record<string,unknown>;
  }
  return result;
};
export function StagingGiftClient({checkout}:{checkout:StagingGiftCheckout|null}){
  return <StagingGiftPanel checkout={checkout} submit={submit}/>;
}
