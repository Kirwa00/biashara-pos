import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";

const run = Date.now();
const env = {
  DATABASE_URL: process.env.DATABASE_URL ?? "postgres://kpos_app:app@localhost:5432/kenya_pos",
  JWT_SECRET: "test-secret-test-secret-test-secret",
  APP_ORIGIN: "http://localhost:5173",
  ENCRYPTION_KEY: "test-encryption-key",
  PAYHERO_BASE_URL: "https://payhero.test",
};
afterEach(() => vi.unstubAllGlobals());
const call = (path: string, init: RequestInit & { token?: string } = {}) =>
  app.request(`http://api.test${path}`, { ...init, headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) } }, env);
const send = (method: string, path: string, body: unknown, token: string) => call(path, { method, body: JSON.stringify(body), token });
const post = (path: string, body: unknown, token: string) => send("POST", path, body, token);
const json = async <T = Record<string, any>>(r: Response | Promise<Response>) => (await (await r).json()) as T;

async function shop(tag: string) {
  const owner = (await json(post("/v1/auth/register", { businessName: tag, ownerName: "Owner", email: `${tag}-${run}@disc.ke`, phone: "0712345678", password: "correct-horse-1" }, ""))).accessToken as string;
  expect((await post("/v1/shifts/open", { openingFloatCents: 0 }, owner)).status).toBe(201);
  // KSh 116 VAT-inclusive: KSh 100 net + KSh 16 VAT.
  const p = await json(post("/v1/products", { sku: "SOAP", name: "Soap", retailPriceCents: 11600, taxCode: "B", trackStock: false }, owner));
  return { owner, p };
}

describe("discounts", () => {
  it("a manager-level discount lowers the total and the VAT, and is kept on the line", async () => {
    const { owner, p } = await shop("disc");
    // 2 × 116 = 232, less 32 = 200 inclusive: 172.41 net + 27.59 VAT.
    const sale = await json(post("/v1/documents", { type: "SALE", expectedTotalCents: 20000, lines: [{ productId: p.id, quantity: 2, discountCents: 3200 }], payments: [{ method: "CASH", amountCents: 20000 }] }, owner));
    expect(sale).toMatchObject({ total_cents: "20000", tax_cents: "2759", net_cents: "17241", status: "PAID" });
    const d = await json(call(`/v1/documents/${sale.id}`, { token: owner }));
    expect(d.lines[0]).toMatchObject({ discount_cents: "3200", total_cents: "20000" });

    expect((await post("/v1/documents", { type: "SALE", lines: [{ productId: p.id, quantity: 1, discountCents: 11601 }], payments: [{ method: "CASH", amountCents: 1 }] }, owner)).status).toBe(422);
    // A discount the till didn't show is caught by the total check.
    expect((await post("/v1/documents", { type: "SALE", expectedTotalCents: 23200, lines: [{ productId: p.id, quantity: 2, discountCents: 100 }], payments: [{ method: "CASH", amountCents: 23100 }] }, owner)).status).toBe(409);
  });

  it("cashiers can't give discounts, on a sale or an M-Pesa prompt", async () => {
    const { owner, p } = await shop("nodisc");
    await post("/v1/users/till", { name: "Teller", username: "teller", pin: "4827" }, owner);
    const code = (await json(call("/v1/me", { token: owner }))).business.shop_code as string;
    const teller = (await json(post("/v1/auth/till", { shopCode: code, username: "teller", pin: "4827" }, ""))).accessToken as string;
    expect((await post("/v1/shifts/open", { openingFloatCents: 0 }, teller)).status).toBe(201);
    const r = await post("/v1/documents", { type: "SALE", lines: [{ productId: p.id, quantity: 1, discountCents: 1000 }], payments: [{ method: "CASH", amountCents: 10600 }] }, teller);
    expect(r.status).toBe(403);
    expect((await json(r)).error).toContain("manager or the owner");
    expect((await post("/v1/payments/till-prompts", { idempotencyKey: crypto.randomUUID(), phone: "0712345678", expectedTotalCents: 10600, lines: [{ productId: p.id, quantity: 1, discountCents: 1000 }] }, teller)).status).toBe(403);
    expect((await post("/v1/documents", { type: "SALE", lines: [{ productId: p.id, quantity: 1 }], payments: [{ method: "CASH", amountCents: 11600 }] }, teller)).status).toBe(201);
  });

  it("an M-Pesa prompt sale keeps its discount when the money arrives", async () => {
    const { owner, p } = await shop("discstk");
    expect((await send("PUT", "/v1/settings/payments", { username: "ph-user", password: "ph-secret", channelId: 123 }, owner)).status).toBe(200);
    const { callbackUrl } = await json(call("/v1/settings/payments", { token: owner }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(String(url).includes("transaction-status")
      ? { status: "SUCCESS", provider_reference: `DSC${run}`.slice(0, 12), amount: 100, reference: `PH-D${run}` } : { success: true, reference: `PH-D${run}` }), { status: 201 })));
    const { promptId } = await json(post("/v1/payments/till-prompts", { idempotencyKey: crypto.randomUUID(), phone: "0712345678", expectedTotalCents: 10000, lines: [{ productId: p.id, quantity: 1, discountCents: 1600 }] }, owner));
    await call(new URL(callbackUrl).pathname, { method: "POST", body: JSON.stringify({ response: { ExternalReference: promptId } }) });
    const done = await json(call(`/v1/payments/till-prompts/${promptId}`, { token: owner }));
    expect(done).toMatchObject({ status: "CONFIRMED", total_cents: "10000" });
    expect((await json(call(`/v1/documents/${done.document_id}`, { token: owner }))).lines[0].discount_cents).toBe("1600");
  });
});
