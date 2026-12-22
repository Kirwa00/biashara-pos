import { paymentSettingsSchema, stkPushSchema, tillPromptSchema } from "@kpos/shared";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { requireAuth, requirePermission } from "../auth";
import { sellerBusinessId } from "../access";
import { settleSubscriptionPrompt } from "../billing";
import { encryptSecret, randomToken } from "../crypto";
import { audit, withTenant } from "../db";
import type { AppEnv, Env } from "../env";
import type postgres from "postgres";
import { checkPayHero, checkSavedPayHero, key, promptOutcome, stkPush, toPhone254 } from "../payhero";
import { settleTillPrompt, startTillPrompt, tillPromptStatus } from "../till-prompts";
import { applyPayment, assertCanDiscount } from "./documents";
import { currentShiftId } from "./shifts";

/** A prompt waiting longer than this is re-checked with PayHero before a new prompt may claim its amount. */
const STK_WAIT = "3 minutes";

/**
 * Settles one pending prompt from PayHero's own status (callback or re-check): SUCCESS is applied, FAILED released, anything else left pending.
 * PayHero is asked outside any transaction so a slow reply never holds payment or invoice row locks.
 */
async function settlePrompt(env: Env, sql: postgres.Sql, bid: string, paymentId: string) {
  const found = await withTenant(sql, bid, async (tx) => {
    const [pay] = await tx`SELECT * FROM payments WHERE id = ${paymentId} AND status = 'PENDING'`;
    const [s] = await tx`SELECT * FROM payment_settings`;
    return pay?.provider_ref && s ? { pay, s } : null;
  });
  if (!found) return;
  const { pay, s } = found;
  const outcome = await promptOutcome(env, s, { id: pay.id as string, provider_ref: pay.provider_ref as string });
  if (!outcome) return;
  const { st, amount } = outcome;
  await withTenant(sql, bid, async (tx) => {
    const [still] = await tx`SELECT id FROM payments WHERE id = ${pay.id} AND status = 'PENDING' FOR UPDATE`;
    if (!still) return; // a concurrent callback already settled it
    if (st.status === "SUCCESS") {
      if (amount === undefined || Math.round(amount * 100) !== Number(pay.amount_cents)) return;
      const [doc] = await tx`SELECT * FROM documents WHERE id = ${pay.document_id} FOR UPDATE`;
      if (Number(pay.amount_cents) > Number(doc!.total_cents) - Number(doc!.paid_cents)) {
        // The customer paid, but the invoice was settled another way meanwhile: keep it pending and flag it for a refund instead of failing.
        await audit(tx, { businessId: bid, action: "payment.mpesa.unapplied", entity: "payment", entityId: pay.id, after: st });
        return;
      }
      await applyPayment(tx, doc!, Number(pay.amount_cents));
      // Shift is assigned at confirmation so a closed shift's Z totals never change; late confirmations land on the cashier's next open shift.
      await tx`UPDATE payments SET status = 'CONFIRMED', reference = ${st.provider_reference!.toUpperCase()}, shift_id = ${currentShiftId(tx, pay.created_by)} WHERE id = ${pay.id}`;
      await audit(tx, { businessId: bid, action: "payment.mpesa.confirmed", entity: "payment", entityId: pay.id, after: st });
    } else if (st.status === "FAILED") {
      await tx`UPDATE payments SET status = 'FAILED' WHERE id = ${pay.id}`;
    }
  });
}

/** Pending prompts keep their amount reserved until settled; ones waiting past STK_WAIT are re-checked in case their callback was lost. */
async function settleStalePrompts(env: Env, sql: postgres.Sql, bid: string, documentId: string) {
  const stale = await withTenant(sql, bid, (tx) => tx`SELECT id FROM payments WHERE document_id = ${documentId} AND status = 'PENDING'
    AND provider_ref IS NOT NULL AND created_at <= now() - ${STK_WAIT}::interval`);
  for (const p of stale) await settlePrompt(env, sql, bid, p.id as string);
}

/** Business-scoped PayHero settings and STK push. */
export const paymentRoutes = new Hono<AppEnv>()
  .use(requireAuth)
  .get("/settings/payments", requirePermission("settings.payments"), async (c) => {
    const [s] = await withTenant(c.get("sql"), c.get("auth").bid, (tx) => tx`SELECT payhero_username, channel_id, callback_token, updated_at FROM payment_settings`);
    const origin = new URL(c.req.url).origin;
    return c.json(s ? { configured: true, username: s.payhero_username || null, channelId: s.channel_id, callbackUrl: `${origin}/v1/webhooks/payhero/${s.callback_token}`, updatedAt: s.updated_at } : { configured: false });
  })
  .put("/settings/payments", requirePermission("settings.payments"), zValidator("json", paymentSettingsSchema), async (c) => {
    const { sub, bid } = c.get("auth");
    const b = c.req.valid("json");
    // A pasted token is proven before it replaces working settings. The username/password form is kept only for existing callers.
    const usesToken = "token" in b;
    const check = usesToken ? await checkPayHero(c.env, `Basic ${b.token}`, b.channelId) : null;
    if (check && !check.ok) throw new HTTPException(check.reason === "UNREACHABLE" ? 503 : 422, { message: check.message });
    const enc = await encryptSecret(key(c.env), usesToken ? b.token : b.password);
    const username = usesToken ? "" : b.username;
    await withTenant(c.get("sql"), bid, async (tx) => {
      await tx`INSERT INTO payment_settings (business_id, payhero_username, payhero_password_enc, channel_id, callback_token)
        VALUES (${bid}, ${username}, ${enc}, ${b.channelId}, ${randomToken(24)})
        ON CONFLICT (business_id) DO UPDATE SET payhero_username = EXCLUDED.payhero_username, payhero_password_enc = EXCLUDED.payhero_password_enc,
          channel_id = EXCLUDED.channel_id, updated_at = now()`;
      await audit(tx, { businessId: bid, userId: sub, action: "settings.payments.update", entity: "payment_settings", after: { auth: usesToken ? "token" : "username", channelId: b.channelId } });
    });
    return c.json(check?.ok ? { configured: true, verified: true, channel: check.channel, walletBalanceCents: check.walletBalanceCents } : { configured: true, verified: false });
  })
  /** Test connection: read-only, sends no payment. */
  .post("/settings/payments/test", requirePermission("settings.payments"), async (c) => {
    const [s] = await withTenant(c.get("sql"), c.get("auth").bid, (tx) => tx`SELECT * FROM payment_settings`);
    if (!s) throw new HTTPException(409, { message: "PayHero is not set up for this business" });
    return c.json(await checkSavedPayHero(c.env, s));
  })
  .post("/payments/stk", requirePermission("payments.record"), zValidator("json", stkPushSchema), async (c) => {
    const { sub, bid } = c.get("auth");
    const b = c.req.valid("json");
    const sql = c.get("sql");
    await settleStalePrompts(c.env, sql, bid, b.documentId);
    const { pay, s } = await withTenant(sql, bid, async (tx) => {
      const [s] = await tx`SELECT * FROM payment_settings`;
      if (!s) throw new HTTPException(409, { message: "PayHero is not set up for this business" });
      // Row lock serialises prompts for one invoice so two can't both claim the same balance.
      const [doc] = await tx`SELECT * FROM documents WHERE id = ${b.documentId} AND type <> 'QUOTE' FOR UPDATE`;
      if (!doc) throw new HTTPException(404, { message: "Invoice not found" });
      const [w] = await tx`SELECT coalesce(sum(amount_cents), 0) AS cents FROM payments
        WHERE document_id = ${doc.id} AND status = 'PENDING' AND (provider_ref IS NOT NULL OR created_at > now() - ${STK_WAIT}::interval)`;
      if (b.amountCents > Number(doc.total_cents) - Number(doc.paid_cents) - Number(w!.cents))
        throw new HTTPException(422, { message: Number(w!.cents) ? "Amount exceeds balance: an M-Pesa prompt for this invoice is still waiting" : "Amount exceeds balance" });
      const [pay] = await tx`INSERT INTO payments (business_id, document_id, method, amount_cents, status, phone, created_by)
        VALUES (${bid}, ${doc.id}, 'MPESA', ${b.amountCents}, 'PENDING', ${toPhone254(b.phone)}, ${sub}) RETURNING id`;
      return { pay: pay!, s };
    });
    const data = await stkPush(c.env, s, { amountCents: b.amountCents, phone: b.phone, reference: pay.id as string, origin: new URL(c.req.url).origin });
    await withTenant(sql, bid, (tx) => data
      ? tx`UPDATE payments SET provider_ref = ${data.reference ?? data.CheckoutRequestID ?? null} WHERE id = ${pay.id}`
      : tx`UPDATE payments SET status = 'FAILED' WHERE id = ${pay.id}`);
    if (!data) throw new HTTPException(502, { message: "PayHero did not accept the request" });
    return c.json({ paymentId: pay.id, status: "PENDING" }, 202);
  })
  /** From the till: the sale is recorded only once the money is confirmed. */
  .post("/payments/till-prompts", requirePermission("sales.create"), requirePermission("payments.record"), zValidator("json", tillPromptSchema), async (c) => {
    const { sub, bid, role } = c.get("auth");
    assertCanDiscount(role, c.req.valid("json").lines);
    return c.json(await startTillPrompt(c.env, c.get("sql"), { bid, sub }, c.req.valid("json"), new URL(c.req.url).origin), 202);
  })
  .get("/payments/till-prompts/:id", async (c) => {
    if (!/^[0-9a-f-]{36}$/i.test(c.req.param("id"))) throw new HTTPException(404, { message: "Prompt not found" });
    return c.json(await tillPromptStatus(c.env, c.get("sql"), c.get("auth").bid, c.req.param("id")));
  })
  .get("/payments/:id", async (c) => {
    const [p] = await withTenant(c.get("sql"), c.get("auth").bid, (tx) => tx`SELECT id, document_id, method, amount_cents, reference, status, created_at FROM payments WHERE id = ${c.req.param("id")}`);
    if (!p) throw new HTTPException(404, { message: "Payment not found" });
    return c.json(p);
  });

/** Public PayHero callback. The body is untrusted: we only use it to find the payment, then confirm with PayHero. */
export const webhookRoutes = new Hono<AppEnv>().post("/payhero/:token", async (c) => {
  const sql = c.get("sql");
  const [row] = await sql`SELECT payhero_token_lookup(${c.req.param("token")}) AS bid`;
  if (!row?.bid) return c.json({ error: "Not found" }, 404);
  const body = (await c.req.json().catch(() => ({}))) as { response?: { ExternalReference?: string } };
  const ref = body.response?.ExternalReference;
  if (!ref || !/^[0-9a-f-]{36}$/i.test(ref)) return c.json({ ok: true });
  const bid = row.bid as string;
  await settlePrompt(c.env, sql, bid, ref);
  await settleTillPrompt(c.env, sql, bid, ref);
  // The same account collects BiasharaPOS subscriptions; the id can only match one of the two.
  if ((await sellerBusinessId(c.env, sql)) === bid) await settleSubscriptionPrompt(c.env, sql, bid, ref);
  return c.json({ ok: true });
});
