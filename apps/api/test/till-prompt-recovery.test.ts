import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { createSql, withTenant } from "../src/db";
import { recoverTillPrompts } from "../src/till-prompts";

const run = Date.now();
const env = {
  DATABASE_URL: process.env.DATABASE_URL ?? "postgres://kpos_app:app@localhost:5432/kenya_pos",
  JWT_SECRET: "test-secret-test-secret-test-secret",
  APP_ORIGIN: "http://localhost:5173",
  ENCRYPTION_KEY: "test-encryption-key",
  PAYHERO_BASE_URL: "https://payhero.test",
} as any;
const sql = createSql(env);
afterAll(() => sql.end({ timeout: 5 }));
afterEach(() => vi.unstubAllGlobals());
const call = (path: string, init: RequestInit & { token?: string } = {}) =>
  app.request(`http://api.test${path}`, { ...init, headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) } }, env);
const send = (method: string, path: string, body: unknown, token: string) => call(path, { method, body: JSON.stringify(body), token });
const json = async <T = Record<string, any>>(r: Response | Promise<Response>) => (await (await r).json()) as T;
const payhero = (status: Record<string, unknown>) => vi.stubGlobal("fetch", vi.fn(async (url: string) =>
  new Response(JSON.stringify(String(url).includes("transaction-status") ? status : { success: true, reference: `PH-R${run}` }), { status: 201 })));

describe("recovering paid till prompts nobody heard about", () => {
  it("records the sale for a paid prompt whose callback never arrived, and leaves recent or unpaid ones waiting", async () => {
    const token = (await json(send("POST", "/v1/auth/register", { businessName: "recover", ownerName: "Owner", email: `recover-${run}@stk.ke`, phone: "0712345678", password: "correct-horse-1" }, ""))).accessToken as string;
    expect((await send("PUT", "/v1/settings/payments", { username: "ph-user", password: "ph-secret", channelId: 123 }, token)).status).toBe(200);
    expect((await send("POST", "/v1/shifts/open", { openingFloatCents: 0 }, token)).status).toBe(201);
    const bid = (await json(call("/v1/me", { token }))).business.id as string;
    const product = await json(send("POST", "/v1/products", { sku: "SALT", name: "Salt", retailPriceCents: 5000, trackStock: false }, token));
    payhero({ status: "QUEUED" });
    const start = async () => (await json(send("POST", "/v1/payments/till-prompts", { idempotencyKey: crypto.randomUUID(), phone: "0712345678", expectedTotalCents: 5000, lines: [{ productId: product.id, quantity: 1 }] }, token))).promptId as string;
    const old = await start();
    const fresh = await start();
    await withTenant(sql, bid, (tx) => tx`UPDATE till_prompts SET created_at = now() - interval '10 minutes' WHERE id = ${old}`);

    payhero({ status: "SUCCESS", provider_reference: `RCV${run}`.slice(0, 12), amount: 50, reference: `PH-R${run}` });
    await recoverTillPrompts(env, sql);
    const status = (id: string) => json(call(`/v1/payments/till-prompts/${id}`, { token }));
    expect(await status(old)).toMatchObject({ status: "CONFIRMED", total_cents: "5000" });
    // Under 2 minutes old: the till may still be waiting on it, so the job leaves it alone.
    expect((await withTenant(sql, bid, (tx) => tx`SELECT status FROM till_prompts WHERE id = ${fresh}`))[0]!.status).toBe("PENDING");
  });
});
