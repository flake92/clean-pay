import { ownReferralSummary } from "./schema";
import {
  getEnv, cancelUpstreamResponseBody, credentialedFetch, readBoundedResponseText, loadNativeSession,
  nativeOrigin, nativeSessionEnabled, readNativeSessionHandle, validateRequestSource,
} from "@/app/_composition/remnashop-v1-runtime";

const headers = {"cache-control":"private, no-store","x-content-type-options":"nosniff"};
const reply=(status:number)=>new Response(null,{status,headers});
export async function POST(request:Request) {
  if(process.env.NODE_ENV==="production" || !nativeSessionEnabled()
    || process.env.CLEAN_PAY_V1_REFERRAL_SUMMARY!=="true") return reply(404);
  if(!validateRequestSource({headers:request.headers,trustedAppUrl:getEnv().publicAppUrl}).ok) return reply(403);
  if(new URL(request.url).search)return reply(400);
  // App Router can expose a bodyless request as a zero-byte stream.
  if(request.body!==null){
    try{
      await readBoundedResponseText(new Response(request.body,{headers:request.headers}),{maxBytes:0});
    }catch{return reply(400);}
  }
  const handle=readNativeSessionHandle(request);
  if(!handle)return reply(401);
  try{
    const origin=nativeOrigin();
    const session=await loadNativeSession(origin,handle);
    if(!session)return reply(401);
    const upstream=await credentialedFetch(new URL("/api/v1/referrals/me",origin),{
      method:"GET",headers:{authorization:"Bearer "+session.accessToken},cache:"no-store",
      signal:AbortSignal.any([request.signal,AbortSignal.timeout(5000)]),
    });
    if(upstream.status!==200){
      await cancelUpstreamResponseBody(upstream);
      return reply(upstream.status===401 || upstream.status===403 ? 401 : 502);
    }
    let decoded;
    try{decoded=ownReferralSummary.safeParse(JSON.parse(await readBoundedResponseText(upstream,{maxBytes:131072})));}catch{return reply(502);}
    if(!decoded.success)return reply(502);
    const after=await loadNativeSession(origin,handle);
    if(!after || after.accessToken!==session.accessToken || after.userId!==session.userId
      || after.canonicalEmail!==session.canonicalEmail)return reply(401);
    return Response.json(decoded.data,{headers});
  }catch{return reply(503);}
}
