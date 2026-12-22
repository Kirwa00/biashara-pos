import { describe, expect, it } from "vitest";
import { app } from "../src/app";

const run = Date.now();
const env = {
  DATABASE_URL: process.env.DATABASE_URL ?? "postgres://kpos_app:app@localhost:5432/kenya_pos",
  JWT_SECRET: "test-secret-test-secret-test-secret",
  APP_ORIGIN: "http://localhost:5173",
};
const call = (path: string, init: RequestInit & { token?: string } = {}) =>
  app.request(`http://api.test${path}`, { ...init, headers: { "content-type": "application/json", ...(init.token ? { authorization: `Bearer ${init.token}` } : {}) } }, env);
const post = (path: string, body: unknown, token: string) => call(path, { method: "POST", body: JSON.stringify(body), token });
const json = async <T = Record<string, any>>(r: Response | Promise<Response>) => (await (await r).json()) as T;

describe("split payment at the till", () => {
  it("records each part, lands every part on the shift, and refuses parts that don't add up", async () => {
    const t = (await json(post("/v1/auth/register", { businessName: "split", ownerName: "Owner", email: `split-${run}@sp.ke`, phone: "0712345678", password: "correct-horse-1" }, ""))).accessToken as string;
    expect((await post("/v1/shifts/open", { openingFloatCents: 0 }, t)).status).toBe(201);
    const p = await json(post("/v1/products", { sku: "RICE", name: "Rice 2kg", retailPriceCents: 50000, trackStock: false }, t));
    const lines = [{ productId: p.id, quantity: 2 }];

    // A walk-in sale must be paid in full, and parts may not exceed the total.
    expect((await post("/v1/documents", { type: "SALE", lines, payments: [{ method: "CASH", amountCents: 40000 }, { method: "CARD", amountCents: 50000 }] }, t)).status).toBe(422);
    // A card part needs no slip reference.
    expect((await post("/v1/documents", { type: "SALE", lines: [{ productId: p.id, quantity: 1 }], payments: [{ method: "CARD", amountCents: 50000 }] }, t)).status).toBe(201);
    expect((await post("/v1/documents", { type: "SALE", lines, payments: [{ method: "CASH", amountCents: 60000 }, { method: "CARD", amountCents: 50000 }] }, t)).status).toBe(422);

    const sale = await json(post("/v1/documents", { type: "SALE", lines, payments: [{ method: "CASH", amountCents: 60000 }, { method: "CARD", amountCents: 40000, reference: "APPR-77" }] }, t));
    expect(sale).toMatchObject({ status: "PAID", total_cents: "100000", paid_cents: "100000" });
    const detail = await json(call(`/v1/documents/${sale.id}`, { token: t }));
    // Both parts are saved in one transaction, so their order is not fixed.
    expect(detail.payments.map((x: any) => [x.method, x.amount_cents]).sort()).toEqual([["CARD", "40000"], ["CASH", "60000"]]);

    const shift = await json(call("/v1/shifts/current", { token: t }));
    // Card: the 500 single-card sale above plus this 400 part.
    expect(shift.by_method.map((m: any) => [m.method, Number(m.amount_cents)])).toEqual([["CARD", 90000], ["CASH", 60000]]);
    expect(shift.expected_cash_cents).toBe(60000);
  });
});
