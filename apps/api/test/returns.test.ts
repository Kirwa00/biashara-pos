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

async function shop(tag: string) {
  const t = (await json(post("/v1/auth/register", { businessName: tag, ownerName: "Owner", email: `${tag}-${run}@ret.ke`, phone: "0712345678", password: "correct-horse-1" }, ""))).accessToken as string;
  expect((await post("/v1/shifts/open", { openingFloatCents: 0 }, t)).status).toBe(201);
  const p = await json(post("/v1/products", { sku: "OIL", name: "Oil 1L", retailPriceCents: 30000, trackStock: true }, t));
  await post("/v1/stock/opening", { lines: [{ productId: p.id, quantity: 10, unitCostCents: 20000 }] }, t);
  const sale = await json(post("/v1/documents", { type: "SALE", lines: [{ productId: p.id, quantity: 3 }], payments: [{ method: "CASH", amountCents: 90000 }] }, t));
  const onHand = async () => Number((await json<{ product_id: string; on_hand: string }[]>(call("/v1/stock", { token: t }))).find((r) => r.product_id === p.id)!.on_hand);
  return { t, p, sale, onHand };
}

describe("returns", () => {
  it("returns part of a sale by M-Pesa without restocking, then the rest in cash with restocking", async () => {
    const { t, p, sale, onHand } = await shop("partial");
    expect(await onHand()).toBe(7);

    // A non-cash refund needs its transaction code.
    expect((await post(`/v1/documents/${sale.id}/return`, { reason: "Damaged", method: "MPESA", lines: [{ productId: p.id, quantity: 1 }] }, t)).status).toBe(400);

    const damaged = await post(`/v1/documents/${sale.id}/return`, { reason: "Damaged", method: "MPESA", reference: "TBD829X10Q", restock: false, lines: [{ productId: p.id, quantity: 1 }] }, t);
    expect(damaged.status).toBe(201);
    const cn1 = await json(damaged);
    expect(cn1.total_cents).toBe("30000");
    expect(await onHand()).toBe(7); // not restocked

    const detail = await json(call(`/v1/documents/${cn1.id}`, { token: t }));
    expect(detail.payments[0]).toMatchObject({ method: "MPESA", reference: "TBD829X10Q", direction: -1 });
    expect(detail.lines[0].unit_cost_cents).toBe("0"); // its cost stays a loss

    expect((await json(call(`/v1/documents/${sale.id}`, { token: t }))).lines[0].returned).toBe("1.000");
    expect((await post(`/v1/documents/${sale.id}/return`, { reason: "Too many", lines: [{ productId: p.id, quantity: 3 }] }, t)).status).toBe(409);

    const rest = await post(`/v1/documents/${sale.id}/return`, { reason: "Changed mind", lines: [{ productId: p.id, quantity: 2 }] }, t);
    expect(rest.status).toBe(201);
    expect(await onHand()).toBe(9);
  });

  it("gross profit keeps the cost of goods that were not restocked", async () => {
    const { t, p, sale } = await shop("gp");
    const before = Number((await json(call("/v1/reports/summary", { token: t }))).gross_profit_cents);
    expect(before).toBeGreaterThan(0);
    await post(`/v1/documents/${sale.id}/return`, { reason: "Expired", restock: false, lines: [{ productId: p.id, quantity: 1 }] }, t);
    const after = Number((await json(call("/v1/reports/summary", { token: t }))).gross_profit_cents);
    // The refund removes one item's net revenue; with no cost given back, profit falls by the whole net price.
    const shift = await json(call(`/v1/documents/${sale.id}`, { token: t }));
    const netPerItem = Number(shift.lines[0].net_cents) / 3;
    expect(before - after).toBeCloseTo(netPerItem, -1);
  });
});
