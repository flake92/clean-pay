import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as connect } from "@/app/auth/v1/session/subscriptions/connect/route";
import { redisCommand } from "@/backend/cache/redis";
import { createNativeSession, loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

vi.mock("@/backend/cache/redis",()=>({redisCommand:vi.fn()}));
vi.mock("@/backend/config/env",()=>({
  getEnv:()=>({publicAppUrl:"https://app.test",remnawave:{subscriptionOrigins:["https://connect.test"]},
    webRefreshKeyring:{primary:{id:"fixture",secret:"synthetic-encryption-key"},previous:[]}}),
}));

const transport=vi.fn(), state=new Map<string,string>();
const origin=new URL("https://upstream.test");
const fixture={accessToken:"fixture.access.jwt",refresh:"fixture-refresh",csrf:"fixture-csrf",
  userId:17,canonicalEmail:"fixture@example.test"};
const link="https://connect.test/fake-owned-path";
const a={id:81,status:"ACTIVE",expire_at:"2037-01-05T13:14:15.123456Z",
  paused_by_channel_leave:false,url:link,connect_signature:"synthetic-private-signature"};
const owned=()=>createNativeSession(origin,fixture,30);
function invoke(handle?:string,query="subscription_id=81",requestOrigin="https://app.test",body?:string){
  return connect(new Request("https://app.test/auth/v1/session/subscriptions/connect?"+query, {
    method:"POST",body,headers:{origin:requestOrigin,authorization:"Bearer browser-supplied",
      cookie:handle?"__Host-cleanpay-v1-session="+handle:"access_token=legacy"},
  }));
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",transport);
  vi.stubEnv("CLEAN_PAY_V1_REQUEST_CODE","true");
  vi.stubEnv("CLEAN_PAY_V1_NATIVE_SESSION","true");
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_CONNECT","true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN",origin.origin);
  vi.mocked(redisCommand).mockImplementation(async parts=>{
    const [op,key,value]=parts; const k=String(key);
    if(op==="SET"){state.set(k,String(value));return "OK";}
    const entry=state.get(k)??null;
    if(op==="GETDEL")state.delete(k);
    return entry;
  });
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it("requires the separate production-disabled flag, trusted origin and native handle",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_CONNECT",undefined);
  expect((await invoke()).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_SUBSCRIPTION_CONNECT","true");
  expect((await invoke(undefined,"subscription_id=81","https://outside.test")).status).toBe(403);
  expect((await invoke()).status).toBe(401);
  vi.stubEnv("NODE_ENV","production");
  expect((await invoke("a".repeat(64))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/session/subscriptions/connect")).toBe(true);
  expect(isPublicPath("/auth/v1/session/subscriptions/connect/extra")).toBe(false);
});

it("rejects ambiguity, extra parameters, unsafe numbers and POST bodies before upstream",async()=>{
  const artifact=(await owned())!;
  for(const query of ["","subscription_id=0","subscription_id=081","subscription_id=9007199254740992",
    "subscription_id=81&subscription_id=82","subscription_id=81&redirect=https%3A%2F%2Ffixture.invalid"]){
    expect((await invoke(artifact.handle,query)).status).toBe(400);
  }
  expect((await invoke(artifact.handle,"subscription_id=81","https://app.test","{}")).status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
});

it("accepts a routed bodyless POST stream but rejects even one unlabelled payload byte",async()=>{
  const artifact=(await owned())!;
  const request = (bytes: Uint8Array[]) => new Request(
    "https://app.test/auth/v1/session/subscriptions/connect?subscription_id=81",
    {
      method:"POST", headers:{origin:"https://app.test",cookie:"__Host-cleanpay-v1-session="+artifact.handle},
      body:new ReadableStream<Uint8Array>({start(controller){
        for(const value of bytes) controller.enqueue(value);
        controller.close();
      }}),
      duplex:"half",
    } as RequestInit & { duplex:"half" },
  );
  expect((await connect(request([Uint8Array.of(0)]))).status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
  transport.mockResolvedValueOnce(Response.json({items:[a],total:1}));
  const accepted=await connect(request([]));
  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({url:link,happ:expect.stringMatching(/^happ:\/\/crypt4\/[A-Za-z0-9+/]{683}=$/u)});
});

it("returns only one selected destination over the existing actor-scoped upstream read",async()=>{
  const artifact=(await owned())!;
  transport.mockResolvedValueOnce(Response.json({items:[{...a,id:80,url:"https://connect.test/not-selected"},a],
    total:2,account:"fixture@example.test"},{headers:{"set-cookie":"upstream-token=private"}}));
  const result=await invoke(artifact.handle);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.get("location")).toBeNull();
  expect(result.headers.getSetCookie()).toEqual([]);
  expect(await result.json()).toEqual({url:link,happ:expect.stringMatching(/^happ:\/\/crypt4\/[A-Za-z0-9+/]{683}=$/u)});
  expect(transport).toHaveBeenCalledTimes(1);
  const [url,init]=transport.mock.calls[0];
  expect(String(url)).toBe("https://upstream.test/api/v1/subscriptions/me");
  expect(init).toMatchObject({method:"GET",redirect:"error",cache:"no-store",
    headers:{authorization:"Bearer fixture.access.jwt"}});
  expect(init.body).toBeUndefined();
});

it("does not fall back for absent, expired, disabled or paused subscriptions",async()=>{
  const artifact=(await owned())!;
  for(const row of [{...a,id:82},{...a,status:"EXPIRED"},{...a,status:"DISABLED"},
    {...a,paused_by_channel_leave:true},{...a,expire_at:"2000-01-01T00:00:00Z"}]){
    transport.mockResolvedValueOnce(Response.json({items:[row],total:1}));
    const result=await invoke(artifact.handle);
    expect(result.status).toBe(404);
    expect(await result.text()).toBe("");
  }
});

it("rejects destinations outside the strict HTTPS origin policy without leaking them",async()=>{
  const artifact=(await owned())!;
  for(const url of ["https://outside.test/p","https://connect.test:9443/p","https://user@connect.test/p",
    "https://connect.test/p#fragment","https://connect.test/p\\another","http://connect.test/p",
    "javascript:alert(1)","https://connect.test/p\tb"]){
    transport.mockResolvedValueOnce(Response.json({items:[{...a,url}],total:1}));
    const result=await invoke(artifact.handle);
    expect(result.status).toBe(404);
    expect(await result.text()).toBe("");
  }
});

it("does not return a URL from a malformed, duplicate or unbounded upstream response",async()=>{
  const artifact=(await owned())!;
  for(const payload of [{items:[a,a],total:2},{items:[a],total:2},{items:[{...a,paused_by_channel_leave:"false"}],total:1},
    {items:[a],total:1,body:"x".repeat(70000)}]){
    transport.mockResolvedValueOnce(Response.json(payload));
    const result=await invoke(artifact.handle);
    expect(result.status).toBe(502);
    expect(await result.text()).toBe("");
  }
});

it("does not release the destination if the opaque local session was revoked in flight",async()=>{
  const artifact=(await owned())!;
  transport.mockImplementationOnce(async()=>{
    await loadNativeSession(origin,artifact.handle,true);
    return Response.json({items:[a],total:1});
  });
  const result=await invoke(artifact.handle);
  expect(result.status).toBe(401);
  expect(await result.text()).toBe("");
});
