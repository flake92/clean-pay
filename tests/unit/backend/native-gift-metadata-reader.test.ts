import { afterEach, expect, it, vi } from "vitest";
const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/backend/database/prisma", () => ({ prisma: { $queryRaw: query } }));
import { readNativeGiftMetadata } from "@/backend/integrations/remnashop/native-gift-metadata-reader";

afterEach(() => vi.clearAllMocks());

it("queries the dedicated metadata relation with bound origin and owner parameters only", async () => {
  query.mockResolvedValue([]);
  await expect(readNativeGiftMetadata({ origin: "https://native.fixture.invalid", ownerId: 3 })).resolves.toEqual([]);
  const [parts,origin,owner]=query.mock.calls[0];
  expect(origin).toBe("https://native.fixture.invalid");
  expect(owner).toBe(3);
  const statement=Array.from(parts).join("?");
  expect(statement).toContain("FROM cleanpay_gift_sidecar.owner_metadata");
  expect(statement).toContain("WHERE provider_origin = ? AND owner_id = ?");
  expect(statement).toContain("LIMIT 51");
  expect(statement).toContain("state = 'AVAILABLE' AND expires_at <= CURRENT_TIMESTAMP THEN 'EXPIRED'");
  expect(statement).not.toMatch(/SELECT \*|UPDATE |INSERT |code|payment/i);
});

it("refuses a URL with credentials/path or nonpositive ID before any SQL", () => {
  for(const scope of [{origin:"https://x@y.example",ownerId:3},{origin:"https://x.example/api",ownerId:3},
    {origin:"http://x.example",ownerId:3},{origin:"https://x.example",ownerId:0}]){
    expect(() => readNativeGiftMetadata(scope)).toThrow();
  }
  expect(query).not.toHaveBeenCalled();
});
