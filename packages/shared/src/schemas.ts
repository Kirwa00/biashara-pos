import { z } from "zod";

export const kenyanPhone = z.string().regex(/^(?:\+?254|0)(7|1)\d{8}$/, "Enter a valid Kenyan phone number");
export const kraPin = z.string().regex(/^[AP]\d{9}[A-Z]$/, "KRA PIN format: A123456789B");

export const registerSchema = z.object({
  businessName: z.string().min(2).max(120),
  ownerName: z.string().min(2).max(120),
  email: z.string().email(),
  phone: kenyanPhone,
  password: z.string().min(10, "Use at least 10 characters"),
  kraPin: kraPin.optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

/** Owners change a team member's role or switch them off; switching off ends their sessions. */
/** Four digits, and not one of the PINs anyone would try first. */
const WEAK_PINS = new Set(["0123", "1234", "2345", "3456", "4567", "5678", "6789", "9876", "8765", "7654", "6543", "5432", "4321", "3210"]);
export const tillPin = z.string().regex(/^\d{4}$/, "The PIN must be 4 digits")
  .refine((p) => !WEAK_PINS.has(p) && !/^(\d)\1{3}$/.test(p), "That PIN is too easy to guess. Choose a less obvious one");
export const tillUsername = z.string().trim().regex(/^[A-Za-z0-9._-]{3,30}$/, "Use 3 to 30 letters or numbers, with no spaces").transform((u) => u.toLowerCase());
export const createTillLoginSchema = z.object({ name: z.string().trim().min(2).max(120), username: tillUsername, pin: tillPin, branchId: z.string().uuid().optional() });
export const tillSignInSchema = z.object({ shopCode: z.string().trim().min(4).max(12), username: tillUsername, pin: z.string().regex(/^\d{4}$/) });

export const updateUserSchema = z.object({
  role: z.enum(["MANAGER", "ACCOUNTANT", "CASHIER"]).optional(),
  isActive: z.boolean().optional(),
  /** The owner sets a new password for staff who forget theirs. */
  password: z.string().min(10, "Use at least 10 characters").optional(),
  pin: tillPin.optional(),
}).refine((v) => v.role !== undefined || v.isActive !== undefined || v.password !== undefined || v.pin !== undefined, "Nothing to change");

export const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });
export type LoginInput = z.infer<typeof loginSchema>;

export const createUserSchema = z.object({
  name: z.string().min(2),
  email: z.string().email(),
  role: z.enum(["MANAGER", "ACCOUNTANT", "CASHIER"]),
  password: z.string().min(10),
  pin: z.string().regex(/^\d{4}$/).optional(),
  branchId: z.string().uuid().optional(),
});

export const createBranchSchema = z.object({ name: z.string().min(2), code: z.string().min(2).max(12) });

const cents = z.number().int().nonnegative();
const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const optionalBarcode = z.preprocess(blankToUndefined, z.string().trim().min(4).max(40).optional());
const optionalUnitBarcode = z.preprocess(blankToUndefined, z.string().trim().optional());
const qty = z.number().positive();
export const TAX_CODE_VALUES = ["A", "B", "C", "D", "E"] as const;

export const productSchema = z.object({
  sku: z.string().trim().min(1).max(40),
  barcode: optionalBarcode,
  name: z.string().trim().min(2).max(160),
  categoryId: z.string().uuid().optional(),
  baseUnit: z.string().trim().min(1).max(12).default("pc"),
  taxCode: z.enum(TAX_CODE_VALUES).default("B"),
  priceIncludesTax: z.boolean().default(true),
  costCents: cents.default(0),
  retailPriceCents: cents,
  wholesalePriceCents: cents.optional(),
  wholesaleMinQty: qty.optional(),
  reorderLevel: z.number().nonnegative().default(0),
  trackStock: z.boolean().default(true),
  units: z.array(z.object({ unit: z.string().trim().min(1).max(12), factor: qty, priceCents: cents, barcode: optionalUnitBarcode })).default([]),
});
export type ProductInput = z.infer<typeof productSchema>;

export const customerSchema = z.object({
  name: z.string().trim().min(2).max(160),
  phone: kenyanPhone.optional(),
  email: z.string().email().optional(),
  kraPin: kraPin.optional(),
  address: z.string().max(300).optional(),
  priceTier: z.enum(["RETAIL", "WHOLESALE"]).default("RETAIL"),
  creditLimitCents: cents.default(0),
  paymentTermsDays: z.number().int().min(0).max(365).default(0),
});
export type CustomerInput = z.infer<typeof customerSchema>;

const stockQty = z.number().finite().refine((n) => Math.abs(n) <= 1e9 && Math.round(n * 1000) === n * 1000, "Max 3 decimals");
export const openingStockSchema = z.object({
  branchId: z.string().uuid().optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n > 0, "Must be positive"), unitCostCents: cents })).min(1).max(5000),
});
export const stockAdjustmentSchema = z.object({
  branchId: z.string().uuid().optional(),
  productId: z.string().uuid(),
  quantity: stockQty.refine((n) => n !== 0, "Cannot be zero"),
  reason: z.string().trim().min(3).max(200),
});
export const stockCountSchema = z.object({
  branchId: z.string().uuid().optional(),
  note: z.string().trim().max(200).optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), counted: stockQty.refine((n) => n >= 0, "Cannot be negative") })).min(1).max(5000),
});

/** discountCents: money off this line (tax-inclusive when the price is); only roles with sales.discount.override may send it. */
const docLine = z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n > 0, "Must be positive"), discountCents: z.number().int().nonnegative().optional() });
export const PAYMENT_METHODS = ["CASH", "MPESA", "CARD", "BANK"] as const;
export const paymentInputSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  amountCents: z.number().int().positive(),
  reference: z.string().trim().min(3).max(40).optional(),
  // A card slip number is often not to hand; M-Pesa and bank payments must name theirs.
}).refine((p) => p.method === "CASH" || p.method === "CARD" || !!p.reference, { message: "Enter the transaction code", path: ["reference"] });
export const documentSchema = z.object({
  type: z.enum(["QUOTE", "INVOICE", "SALE"]),
  branchId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  dueDays: z.number().int().min(0).max(365).optional(),
  idempotencyKey: z.string().min(8).max(64).optional(),
  /** Total the till charged (offline replays): reject instead of re-pricing if prices changed since. */
  expectedTotalCents: z.number().int().nonnegative().optional(),
  lines: z.array(docLine).min(1).max(500),
  payments: z.array(paymentInputSchema).max(5).default([]),
});
export const supplierSchema = z.object({
  name: z.string().trim().min(2).max(160),
  phone: z.string().trim().max(20).optional(),
  email: z.string().trim().email().optional(),
  kraPin: z.string().trim().toUpperCase().regex(/^[AP]\d{9}[A-Z]$/, "Invalid KRA PIN").optional(),
});
export const purchaseSchema = z.object({
  supplierId: z.string().uuid(),
  branchId: z.string().uuid().optional(),
  supplierRef: z.string().trim().max(60).optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n > 0, "Must be positive"), unitCostCents: cents })).min(1).max(500),
});
/** PayHero dashboard > API Keys > Basic Authorization token; a pasted "Basic " prefix is dropped. */
const payheroToken = z.string().trim().transform((t) => t.replace(/^basic\s+/i, "").trim())
  .pipe(z.string().min(8, "That token looks too short").max(500).regex(/^[A-Za-z0-9+/_=-]+$/, "Paste only the Basic Authorization token from PayHero's API Keys page"));
export const paymentSettingsSchema = z.union([
  z.object({ token: payheroToken, channelId: z.number().int().positive() }),
  z.object({ username: z.string().trim().min(3).max(120), password: z.string().min(3).max(200), channelId: z.number().int().positive() }),
]);
/** An M-Pesa prompt from the till, before any sale exists. */
export const tillPromptSchema = z.object({
  idempotencyKey: z.string().min(8).max(64),
  branchId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  phone: z.string().trim().regex(/^(?:\+?254|0)[17]\d{8}$/, "Invalid phone"),
  expectedTotalCents: z.number().int().positive(),
  lines: z.array(docLine).min(1).max(500),
});
export const stkPushSchema = z.object({
  documentId: z.string().uuid(),
  phone: z.string().trim().regex(/^(?:\+?254|0)[17]\d{8}$/, "Invalid phone"),
  amountCents: z.number().int().positive().refine((n) => n % 100 === 0, "M-Pesa takes whole shillings"),
});

export const openShiftSchema = z.object({ branchId: z.string().uuid().optional(), openingFloatCents: cents });
export const closeShiftSchema = z.object({ countedCashCents: cents, note: z.string().trim().max(200).optional() });
export const returnSchema = z.object({
  lines: z.array(docLine).min(1).max(500).optional(),
  method: z.enum(PAYMENT_METHODS).default("CASH"),
  reference: z.string().trim().min(3).max(40).optional(),
  reason: z.string().trim().min(3).max(200),
  /** False for damaged or expired goods: they don't go back into sellable stock. */
  restock: z.boolean().default(true),
}).refine((r) => r.method === "CASH" || !!r.reference, { message: "Enter the refund's transaction code", path: ["reference"] });

/** A real calendar date in YYYY-MM-DD (rejects e.g. 2026-02-30). */
export const isIsoDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s;
export const supplierPaymentSchema = z.object({
  amountCents: z.number().int().positive(),
  method: z.enum(PAYMENT_METHODS).default("BANK"),
  reference: z.string().trim().max(60).optional(),
  note: z.string().trim().max(200).optional(),
});
export const EXPENSE_CATEGORIES = ["RENT", "SALARIES", "UTILITIES", "TRANSPORT", "SUPPLIES", "MARKETING", "OTHER"] as const;
export const expenseSchema = z.object({
  category: z.enum(EXPENSE_CATEGORIES),
  description: z.string().trim().max(200).optional(),
  amountCents: z.number().int().positive(),
  method: z.enum(PAYMENT_METHODS).default("CASH"),
  expenseDate: z.string().refine(isIsoDate, "Invalid date").optional(),
  branchId: z.string().uuid().optional(),
});

export const REMINDER_CHANNELS = ["WHATSAPP", "SMS", "CALL"] as const;
export const reminderSchema = z.object({ channel: z.enum(REMINDER_CHANNELS) });

export const purchaseOrderSchema = z.object({
  supplierId: z.string().uuid(),
  branchId: z.string().uuid().optional(),
  note: z.string().trim().max(200).optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n > 0, "Must be positive"), unitCostCents: cents })).min(1).max(200)
    .refine((ls) => new Set(ls.map((l) => l.productId)).size === ls.length, "Each product once per order"),
});
export const receiveOrderSchema = z.object({
  supplierRef: z.string().trim().max(60).optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n > 0, "Must be positive") })).min(1).max(200)
    .refine((ls) => new Set(ls.map((l) => l.productId)).size === ls.length, "Each product once per receipt"),
});

/** OSCU device registration from KRA onboarding; the communication key is stored encrypted. */
export const etimsSettingsSchema = z.object({
  environment: z.enum(["SANDBOX", "PRODUCTION"]).default("SANDBOX"),
  tin: kraPin,
  bhfId: z.string().regex(/^\d{2}$/, "Branch ID is two digits, e.g. 00").default("00"),
  deviceSerial: z.string().min(3).max(60),
  cmcKey: z.string().min(8).max(200),
  enabled: z.boolean().default(false),
});
export type EtimsSettingsInput = z.infer<typeof etimsSettingsSchema>;

/** KRA codes for a product: registered item code, item classification, quantity and packaging units. */
export const kraCodesSchema = z.object({
  itemCode: z.string().min(1).max(20),
  itemClassCode: z.string().regex(/^\d{4,10}$/, "Item class codes are digits"),
  unitCode: z.string().min(1).max(5).default("U"),
  pkgUnitCode: z.string().min(1).max(5).default("NT"),
});
export type KraCodesInput = z.infer<typeof kraCodesSchema>;

/** Move stock from one branch to another; nothing changes until it is sent. */
export const transferSchema = z.object({
  fromBranchId: z.string().uuid(),
  toBranchId: z.string().uuid(),
  note: z.string().trim().max(200).optional(),
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n > 0, "Must be positive") })).min(1).max(500)
    .refine((ls) => new Set(ls.map((l) => l.productId)).size === ls.length, "Each product once per transfer"),
}).refine((t) => t.fromBranchId !== t.toBranchId, "Pick two different branches");

/** Quantities that actually arrived; omit to accept everything that was sent. */
export const transferReceiveSchema = z.object({
  lines: z.array(z.object({ productId: z.string().uuid(), quantity: stockQty.refine((n) => n >= 0, "Cannot be negative") })).max(500)
    .refine((ls) => new Set(ls.map((l) => l.productId)).size === ls.length, "Each product once").optional(),
});
