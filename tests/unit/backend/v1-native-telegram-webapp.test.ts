import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST, DELETE } from "@/app/auth/v1/telegram/webapp/route";
import { redisCommand } from "@/backend/cache/redis";
import { loadNativeSession } from "@/backend/integrations/remnashop/native-cabinet-session";
import { assertRateLimit } from "@/backend/limits/rate-limit";
import { isPublicPath } from "@/shared/edge/proxy-route-policy";

vi.mock("@/backend/cache/redis",()=>({redisCommand:vi.fn()}));
vi.mock("@/backend/limits/rate-limit",()=>({assertRateLimit:vi.fn()}));
vi.mock("@/backend/config/env",()=>({
  getEnv:()=>({publicAppUrl:"https://app.test",
    webRefreshKeyring:{primary:{id:"fixture",secret:"synthetic-encryption-key"},previous:[]}}),
}));

const fixtureOrigin=new URL("https://upstream.test");
const fixtureActor={id:17,telegram_id:183127,email:null,username:"never-forwarded"};
const clock=()=>Math.floor(Date.now()/1000);
const proof=(suffix="a",stamp=clock())=>"auth_date="+stamp+"&user=%7B%7D&hash="+suffix.repeat(64);
const state=new Map<string,string>();
const fetchMock=vi.fn();

function req(method:string, body?:object, cookie="", source="https://app.test", query=""){
  return new Request("https://app.test/auth/v1/telegram/webapp"+query, {
    method,headers:{origin:source,cookie,"content-type":"application/json",authorization:"discarded-browser-authorization"},
    body:body?JSON.stringify(body):undefined,
  });
}
function wire(expires=800) {
  const headers=new Headers({"content-type":"application/json"});
  headers.append("set-cookie","cabinet_refresh_token=fixture_refresh; HttpOnly");
  headers.append("set-cookie","cabinet_csrf_token=fixture_csrf");
  return Response.json({access_token:"fixture.access.jwt",expires_in:expires},{headers});
}
async function created(payload=proof()) {
  fetchMock.mockResolvedValueOnce(wire()).mockResolvedValueOnce(Response.json(fixtureActor));
  const result=await POST(req("POST",{initData:payload}));
  expect(result.status).toBe(204);
  const raw=result.headers.getSetCookie();
  expect(raw).toHaveLength(1);
  expect(raw[0]).toMatch(/^__Host-cleanpay-v1-telegram=[a-f0-9]{64}/u);
  expect(raw[0]).toContain("HttpOnly");
  expect(raw[0]).toContain("Secure");
  expect(raw[0]).toContain("Max-Age=600");
  expect(raw[0]).not.toContain("fixture");
  return raw[0].split(";")[0];
}

beforeEach(()=>{
  vi.resetAllMocks(); state.clear();
  vi.stubGlobal("fetch",fetchMock);
  vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_WEBAPP","true");
  vi.stubEnv("CLEAN_PAY_V1_API_ORIGIN",fixtureOrigin.origin);
  vi.mocked(redisCommand).mockImplementation(async parts=>{
    const [op,key,value]=parts; const k=String(key);
    if(op==="SET"){if(state.has(k))return null;state.set(k,String(value));return "OK";}
    const entry=state.get(k)??null;
    if(op==="GETDEL")state.delete(k);
    return entry;
  });
});
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});

it("fails closed by default, in production and on foreign origin or supplied selectors",async()=>{
  vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_WEBAPP",undefined);
  expect((await POST(req("POST",{initData:proof()}))).status).toBe(404);
  vi.stubEnv("CLEAN_PAY_V1_TELEGRAM_WEBAPP","true");
  expect((await POST(req("POST",{initData:proof()},"","https://bad.test"))).status).toBe(403);
  expect((await POST(req("POST",{initData:proof(),id:17}))).status).toBe(400);
  expect((await GET(req("GET",undefined,"","https://app.test","?id=17"))).status).toBe(400);
  vi.stubEnv("NODE_ENV","production");
  expect((await DELETE(req("DELETE"))).status).toBe(404);
  expect(redisCommand).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(isPublicPath("/auth/v1/telegram/webapp")).toBe(true);
  expect(isPublicPath("/auth/v1/telegram/webapp/extra")).toBe(false);
});

it("accepts stock Telegram-only binding, stores only opaque scoped cookies and verifies logout",async()=>{
  const cookie=await created();
  const [,verifyInit]=fetchMock.mock.calls[0];
  expect(verifyInit).toMatchObject({method:"POST",cache:"no-store"});
  expect(verifyInit.headers).toEqual({"content-type":"application/json"});
  expect(String(fetchMock.mock.calls[0][0])).toBe("https://upstream.test/api/v1/auth/telegram");
  expect(String(fetchMock.mock.calls[1][0])).toBe("https://upstream.test/api/v1/users/me");
  expect(await loadNativeSession(fixtureOrigin,cookie.split("=")[1])).toBeNull();
  fetchMock.mockResolvedValueOnce(Response.json(fixtureActor));
  const found=await GET(req("GET",undefined,cookie));
  expect(found.status).toBe(200);
  expect(await found.json()).toEqual({authenticated:true,method:"telegram"});
  expect(found.headers.get("cache-control")).toBe("private, no-store");
  fetchMock.mockResolvedValueOnce(new Response(null,{status:204}));
  expect((await DELETE(req("DELETE",undefined,cookie))).status).toBe(204);
  expect(String(fetchMock.mock.calls[3][0])).toBe("https://upstream.test/api/v1/auth/logout");
  expect((await GET(req("GET",undefined,cookie))).status).toBe(401);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(assertRateLimit).toHaveBeenCalledTimes(1);
});

it("does not forward an old or repeated proof, including reordered fields",async()=>{
  const payload=proof();
  await created(payload);
  expect((await POST(req("POST",{initData:payload.split("&").reverse().join("&")}))).status).toBe(401);
  expect((await POST(req("POST",{initData:proof("b",clock()-601)}))).status).toBe(401);
  expect((await POST(req("POST",{initData:proof("c")+"&hash="+"c".repeat(64)}))).status).toBe(401);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("closes native credentials when the exact Telegram actor is not established",async()=>{
  fetchMock.mockResolvedValueOnce(wire()).mockResolvedValueOnce(Response.json({...fixtureActor,telegram_id:0}))
    .mockResolvedValueOnce(new Response(null,{status:204}));
  const res=await POST(req("POST",{initData:proof()}));
  expect(res.status).toBe(502);
  expect(res.headers.getSetCookie()).toEqual([]);
  expect(String(fetchMock.mock.calls[2][0])).toBe("https://upstream.test/api/v1/auth/logout");
  expect([...state.keys()].some(k=>k.includes("telegram-session:"))).toBe(false);
});

it("rejects account drift and an in-flight read after logout",async()=>{
  const cookie=await created();
  fetchMock.mockResolvedValueOnce(Response.json({...fixtureActor,id:18}));
  expect((await GET(req("GET",undefined,cookie))).status).toBe(401);
  fetchMock.mockImplementationOnce(async()=>{
    fetchMock.mockResolvedValueOnce(new Response(null,{status:204}));
    expect((await DELETE(req("DELETE",undefined,cookie))).status).toBe(204);
    return Response.json(fixtureActor);
  });
  const denied=await GET(req("GET",undefined,cookie));
  expect(denied.status).toBe(401);
  expect(await denied.text()).toBe("");
});
