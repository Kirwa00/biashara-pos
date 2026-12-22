import { can, computeLine, formatKes, toCents, unitPrice, type Role, type TaxCode } from "@kpos/shared";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { cacheKey, cashierCacheKey, discardQueued, flushOutbox, isOffline, queueSale, readOutbox } from "../offline";
import { Note, useLoad, type Customer, type Product } from "./ui";

type Shift = {
  id: string;
  opened_at: string;
  expected_cash_cents: number;
  by_method: { method: string; amount_cents: string }[];
};

type CartLine = {
  product: Product;
  quantity: number;
};

/** KES typed by the cashier as cents; 0 for empty or invalid input. */
const kesToCents = (v: string) => { try { return v.trim() ? Math.max(toCents(v.trim()), 0) : 0; } catch { return 0; } };

type TenderMode = "CASH" | "MPESA_STK" | "MPESA_CODE" | "CARD" | "CREDIT" | "SPLIT";
type SplitRow = { method: "CASH" | "MPESA" | "CARD"; amount: string; reference: string };
const NEW_SPLIT: SplitRow[] = [{ method: "CASH", amount: "", reference: "" }, { method: "MPESA", amount: "", reference: "" }];
/** Shillings typed by the cashier, as cents; NaN when it is not a valid amount. */
const typedCents = (v: string) => { try { return v.trim() ? toCents(v.trim()) : 0; } catch { return NaN; } };

// Typing may pass through empty or partial values; the line only changes on a valid positive number, and blur falls back to the real quantity.
function QtyInput({ value, onSet }: { value: number; onSet: (q: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input
      inputMode="decimal"
      value={draft ?? String(value)}
      onChange={(e) => {
        const t = e.target.value;
        if (!/^\d*\.?\d{0,3}$/.test(t)) return;
        setDraft(t);
        const n = Number(t);
        if (t !== "" && n > 0) onSet(n);
      }}
      onFocus={(e) => e.target.select()}
      onBlur={() => setDraft(null)}
      className="num w-[3.5rem] bg-transparent px-1 text-center text-xs font-bold outline-none"
    />
  );
}

export function TillPage() {
  const [search, setSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("ALL");
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [cart, setCart] = useState<CartLine[]>([]);
  
  // Tenders
  const [tenderMode, setTenderMode] = useState<TenderMode>("CASH");
  const [cashTendered, setCashTendered] = useState<string>("");
  const [splits, setSplits] = useState<SplitRow[]>(NEW_SPLIT);
  const [mpesaCode, setMpesaCode] = useState<string>("");
  const [mpesaPhone, setMpesaPhone] = useState<string>("");
  const [cardRef, setCardRef] = useState<string>("");
  
  // Status & Confirmation
  const [msg, setMsg] = useState("");
  const [isCharging, setIsCharging] = useState(false);
  const [lastSale, setLastSale] = useState<{ id: string; number: number; total_cents: string; change_cents: number } | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Customer picker
  const [customerQuery, setCustomerQuery] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [newName, setNewName] = useState("");
  const [newPhone, setNewPhone] = useState("");
  const [savingCustomer, setSavingCustomer] = useState(false);

  // Data
  // Discounts are for managers and the owner; the server refuses them from anyone else too.
  const me = useLoad<{ user: { role: Role } } | null>("/me", null, cacheKey("me"));
  const canDiscount = !!me.data && can(me.data.user.role, "sales.discount.override");
  const [lineDiscounts, setLineDiscounts] = useState<Record<string, string>>({});
  const [openDiscount, setOpenDiscount] = useState<string | null>(null);
  const [saleDiscount, setSaleDiscount] = useState("");
  const products = useLoad<Product[]>(`/products?limit=500${search ? `&q=${encodeURIComponent(search)}` : ""}`, [], search ? undefined : cacheKey("products"));
  const customers = useLoad<(Customer & { phone?: string | null })[]>("/customers", [], cacheKey("customers"));
  const cq = customerQuery.trim().toLowerCase();
  const customerMatches = customers.data
    .filter((c) => !cq || c.name.toLowerCase().includes(cq) || (c.phone ?? "").toLowerCase().includes(cq))
    .slice(0, 8);
  async function saveCustomer() {
    setSavingCustomer(true);
    try {
      const phone = newPhone.trim();
      const c = await api<Customer>("/customers", { method: "POST", body: JSON.stringify({ name: newName.trim(), phone: phone || undefined }) });
      setSelectedCustomer(c);
      customers.reload();
      setShowAdd(false);
      setCustomerQuery("");
      setNewName("");
      setNewPhone("");
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setSavingCustomer(false);
    }
  }
  const shift = useLoad<Shift | null>("/shifts/current", null, cashierCacheKey("shift"));
  // A warning only: the count can be out of date, especially offline, so the server stays the one that refuses.
  const stock = useLoad<{ enforced: boolean; items: { product_id: string; on_hand: string }[] } | null>("/till/stock", null, cashierCacheKey("stock"));
  const onHand = new Map(stock.data?.items.map((i) => [i.product_id, Number(i.on_hand)]));
  const shortOf = (l: CartLine) => { const have = onHand.get(l.product.id); return have !== undefined && l.quantity > have ? have : null; };

  // Offline outbox: retry on mount, when the browser comes back online, and every 20s.
  const [outbox, setOutbox] = useState(readOutbox);
  const [syncNote, setSyncNote] = useState("");
  const sync = () =>
    flushOutbox().then((r) => {
      setOutbox(readOutbox());
      setSyncNote(r === "no-shift" ? "Open a shift to sync these sales." : r === "offline" ? "Still offline; will retry." : r === "lapsed" ? "These will sync once the subscription is paid." : "");
    });
  useEffect(() => {
    sync();
    window.addEventListener("online", sync);
    const t = setInterval(sync, 20_000);
    return () => { window.removeEventListener("online", sync); clearInterval(t); };
  }, []);

  // The sale is recorded by the server once PayHero confirms the money, so the cart stays until then (~2 min).
  const pollStk = async (promptId: string, phone: string) => {
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const p = await api<{ status: string; reference: string | null; error: string | null; document_id: string | null; number: number | null; total_cents: string | null }>(`/payments/till-prompts/${promptId}`).catch(() => null);
      if (p?.status === "CONFIRMED") {
        setMsg(`M-Pesa payment received from ${phone} (${p.reference}).`);
        setLastSale({ id: p.document_id!, number: p.number!, total_cents: p.total_cents!, change_cents: 0 });
        setCart([]);
      setLineDiscounts({});
      setSaleDiscount("");
        setLineDiscounts({});
        setSaleDiscount("");
        shift.reload();
        stock.reload();
        return;
      }
      if (p?.status === "FAILED") { setMsg(`M-Pesa prompt to ${phone} failed or was cancelled. No money was taken and no sale was recorded: try again or take another payment method.`); return; }
      if (p?.status === "REVIEW") { setMsg(`The customer paid${p.reference ? ` (${p.reference})` : ""}, but the sale couldn't be recorded: ${p.error}. Keep this code and call the owner.`); return; }
    }
    setMsg(`No M-Pesa confirmation from ${phone} after 2 minutes. If they paid, the sale will appear in Sales & Invoices on its own. Check there before sending another prompt.`);
  };

  // Auto-focus search input on mount
  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  // Add product to cart
  const addToCart = (product: Product) => {
    setCart((current) => {
      const idx = current.findIndex((item) => item.product.id === product.id);
      if (idx >= 0) {
        return current.map((item, i) =>
          i === idx ? { ...item, quantity: item.quantity + 1 } : item
        );
      }
      return [...current, { product, quantity: 1 }];
    });
  };

  // Adjust quantity
  const updateQuantity = (productId: string, delta: number) => {
    setCart((current) =>
      current
        .map((item) =>
          item.product.id === productId
            ? { ...item, quantity: Math.max(0, item.quantity + delta) }
            : item
        )
        .filter((item) => item.quantity > 0)
    );
  };

  // Typed quantity (up to 3 decimals, e.g. 1.5 kg); rounding keeps float noise out of the totals.
  const setQuantity = (productId: string, qty: number) => {
    const q = Math.round(qty * 1000) / 1000;
    if (!(q > 0)) return;
    setCart((current) => current.map((item) => (item.product.id === productId ? { ...item, quantity: q } : item)));
  };

  const removeLine = (productId: string) => {
    setCart((current) => current.filter((item) => item.product.id !== productId));
  };

  // Barcode / Enter key handling
  const handleSearchKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const text = search.trim();
    if (!text) return;
    const needle = text.toLowerCase();
    // Ask the server for exactly what was typed: the grid's list may still belong to an earlier keystroke.
    let found: Product[];
    try {
      found = await api<Product[]>(`/products?limit=20&q=${encodeURIComponent(text)}`);
    } catch {
      // Offline: use the cached list; the exact-or-single-match rule below still applies to it.
      found = products.data;
    }
    const code = (p: Product) => [p.sku, (p as { barcode?: string | null }).barcode];
    const match =
      found.find((p) => code(p).some((c) => c && c.toLowerCase() === needle)) ||
      (() => {
        const partial = found.filter((p) => p.name.toLowerCase().includes(needle) || p.sku.toLowerCase().includes(needle));
        return partial.length === 1 ? partial[0] : undefined;
      })();
    if (match) {
      addToCart(match);
      setMsg("");
      setSearch("");
      searchInputRef.current?.focus();
    } else {
      setMsg(`No product matches “${text}”`);
    }
  };

  // Price calculation
  const getLinePriceCents = (p: Product, qty: number) => {
    return unitPrice(
      {
        retailPriceCents: Number(p.retail_price_cents),
        wholesalePriceCents: p.wholesale_price_cents == null ? null : Number(p.wholesale_price_cents),
        wholesaleMinQty: p.wholesale_min_qty == null ? null : Number(p.wholesale_min_qty),
      },
      qty,
      selectedCustomer?.price_tier
    );
  };

  const grossOf = (l: CartLine) => Math.round(getLinePriceCents(l.product, l.quantity) * l.quantity);
  // Each line's own discount, then a whole-sale discount shared across lines by what is left of each,
  // the last line taking the rounding so the shares add up exactly. Never more than a line's price.
  const discountByLine = (() => {
    const own = cart.map((l) => (canDiscount ? Math.min(kesToCents(lineDiscounts[l.product.id] ?? ""), grossOf(l)) : 0));
    const base = cart.map((l, i) => grossOf(l) - own[i]!);
    const pool = Math.min(canDiscount ? kesToCents(saleDiscount) : 0, base.reduce((t, b) => t + b, 0));
    const totalBase = base.reduce((t, b) => t + b, 0);
    let given = 0;
    const out = new Map<string, number>();
    cart.forEach((l, i) => {
      const share = i === cart.length - 1 ? pool - given : totalBase ? Math.min(Math.round((pool * base[i]!) / totalBase), base[i]!) : 0;
      given += share;
      out.set(l.product.id, own[i]! + share);
    });
    return out;
  })();
  const cartDiscountCents = [...discountByLine.values()].reduce((t, d) => t + d, 0);

  const getLineTotals = (line: CartLine) => {
    const { product: p, quantity } = line;
    return computeLine({
      quantity,
      taxCode: p.tax_code as TaxCode,
      priceIncludesTax: p.price_includes_tax,
      unitPriceCents: getLinePriceCents(p, quantity),
      discountCents: discountByLine.get(p.id) ?? 0,
    });
  };
  const linePayload = () => cart.map((l) => {
    const d = discountByLine.get(l.product.id) ?? 0;
    return { productId: l.product.id, quantity: l.quantity, ...(d > 0 ? { discountCents: d } : {}) };
  });

  const cartTotalCents = cart.reduce((sum, line) => sum + getLineTotals(line).totalCents, 0);
  const cartTaxCents = cart.reduce((sum, line) => sum + getLineTotals(line).taxCents, 0);
  const cartNetCents = cartTotalCents - cartTaxCents;

  // Cash change calculation
  const cashGivenCents = cashTendered ? toCents(cashTendered) : 0;
  // Split: every row is its own payment; together they must equal the total exactly (the API takes up to 5).
  const splitPaidCents = splits.reduce((t, r) => t + typedCents(r.amount), 0);
  const splitLeftCents = cartTotalCents - splitPaidCents;
  const setSplit = (i: number, patch: Partial<SplitRow>) => setSplits((rows) => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const changeDueCents = tenderMode === "CASH" && cashGivenCents > cartTotalCents
    ? cashGivenCents - cartTotalCents
    : 0;

  // Process Checkout
  async function handleCheckout() {
    if (!cart.length) return;
    if (!shift.data) {
      setMsg("Cannot complete sale: no open till shift. Please open a shift first.");
      return;
    }

    setIsCharging(true);
    setMsg("");

    try {
      // Nothing is recorded until the customer has paid: no sale, stock movement or KRA submission for a cancelled prompt.
      if (tenderMode === "MPESA_STK") {
        const phone = mpesaPhone.trim();
        if (!phone) throw new Error("Please enter phone number for M-Pesa STK Push");
        const { promptId } = await api<{ promptId: string }>("/payments/till-prompts", {
          method: "POST",
          body: JSON.stringify({ idempotencyKey: crypto.randomUUID(), phone, expectedTotalCents: cartTotalCents, customerId: selectedCustomer?.id || undefined,
            lines: linePayload() }),
        });
        setMsg(`M-Pesa prompt sent to ${phone}. Waiting for the customer to enter their PIN…`);
        await pollStk(promptId, phone);
        return;
      }

      let payments: { method: string; amountCents: number; reference?: string }[] = [];

      if (tenderMode === "CASH") {
        payments = [{ method: "CASH", amountCents: cartTotalCents }];
      } else if (tenderMode === "MPESA_CODE") {
        if (!mpesaCode.trim()) throw new Error("Please enter the M-Pesa transaction code");
        payments = [{ method: "MPESA", amountCents: cartTotalCents, reference: mpesaCode.trim().toUpperCase() }];
      } else if (tenderMode === "CARD") {
        payments = [{ method: "CARD", amountCents: cartTotalCents, reference: cardRef.trim() || undefined }];
      } else if (tenderMode === "CREDIT") {
        if (!selectedCustomer) throw new Error("Please select a registered customer for credit sales");
        payments = []; // Unpaid invoice / credit sale
      } else if (tenderMode === "SPLIT") {
        const rows = splits.filter((r) => r.amount.trim());
        if (rows.some((r) => !(typedCents(r.amount) > 0))) throw new Error("Each split amount must be a positive number of shillings");
        if (rows.some((r) => r.method === "MPESA" && !r.reference.trim())) throw new Error("Enter the M-Pesa code for each M-Pesa part");
        if (Number.isNaN(splitLeftCents) || splitLeftCents !== 0) throw new Error(`The parts must add up to ${formatKes(cartTotalCents)} (${splitLeftCents > 0 ? `${formatKes(splitLeftCents)} still to pay` : `${formatKes(-splitLeftCents)} too much`})`);
        payments = rows.map((r) => ({ method: r.method, amountCents: typedCents(r.amount), reference: r.method === "MPESA" ? r.reference.trim().toUpperCase() : r.reference.trim() || undefined }));
      }

      const body = {
        type: tenderMode === "CREDIT" ? "INVOICE" : "SALE",
        idempotencyKey: crypto.randomUUID(),
        // The server must agree with what the till showed (same customer price tier); a repriced sale is refused, not altered.
        expectedTotalCents: cartTotalCents,
        customerId: selectedCustomer?.id || undefined,
        lines: linePayload(),
        payments,
      };
      let doc: { id: string; number: number; total_cents: string };
      try {
        doc = await api<typeof doc>("/documents", { method: "POST", body: JSON.stringify(body) });
      } catch (err) {
        // Cash and card sales can be taken offline; M-Pesa and credit need the server to verify.
        // Cash and card parts can be checked later; an M-Pesa code must be verified online.
        const offlineOk = tenderMode === "CASH" || tenderMode === "CARD" || (tenderMode === "SPLIT" && payments.every((p) => p.method !== "MPESA"));
        if (!isOffline(err) || !offlineOk) throw err;
        queueSale({ ...body, expectedTotalCents: cartTotalCents });
        setOutbox(readOutbox());
        setLastSale(null);
        setCart([]);
      setLineDiscounts({});
      setSaleDiscount("");
        setLineDiscounts({});
        setSaleDiscount("");
        setCashTendered("");
        setCardRef("");
        setMsg(`Offline: sale saved on this device and will sync automatically.${changeDueCents > 0 ? ` Change due ${formatKes(changeDueCents)}.` : ""}`);
        return;
      }

      setLastSale({
        id: doc.id,
        number: doc.number,
        total_cents: doc.total_cents,
        change_cents: changeDueCents,
      });

      // Clear Cart & Tenders
      setCart([]);
      setLineDiscounts({});
      setSaleDiscount("");
      setCashTendered("");
      setMpesaCode("");
      setCardRef("");
      setSplits(NEW_SPLIT);
      shift.reload();
      stock.reload();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setIsCharging(false);
    }
  }

  return (
    <div className="flex flex-col gap-6 pb-16 md:pb-0 xl:flex-row min-h-[calc(100vh-8rem)]">
      {/* LEFT CANVAS: Products Catalog & Fast Scanner (60%) */}
      <div className="flex flex-1 flex-col space-y-4 min-w-0">
        {/* Active Shift Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-card p-3 shadow-xs">
          {shift.data ? (
            <>
              <div className="flex items-center gap-2 text-sm">
                <span className="h-2.5 w-2.5 rounded-full bg-primary animate-pulse" />
                <span className="font-medium text-ink">
                  Shift Open · Cash Expected: <strong className="num text-primary font-bold">{formatKes(shift.data.expected_cash_cents)}</strong>
                </span>
              </div>
              <Link to="/shifts" className="text-xs font-semibold text-primary hover:underline">
                Manage Shift / Z-Reading →
              </Link>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2 text-sm text-warning font-medium">
                <span>⚠️ No till shift open. Open a shift to record cash takings.</span>
              </div>
              <Link to="/shifts" className="btn-primary text-xs h-8 px-3">
                Open Shift Now
              </Link>
            </>
          )}
        </div>

        {outbox.length > 0 && (
          <div className="rounded-xl border border-warning/40 bg-warning/10 p-3 text-sm">
            <div className="flex items-center justify-between gap-3">
              <span className="font-medium text-ink">
                {outbox.filter((q) => !q.error).length} offline sale(s) waiting to sync {syncNote && <span className="text-muted">· {syncNote}</span>}
              </span>
              <button type="button" className="text-xs font-semibold text-primary hover:underline" onClick={sync}>
                Sync now
              </button>
            </div>
            {outbox.filter((q) => q.error).map((q) => (
              <div key={q.key} className="mt-2 flex items-center justify-between gap-3 text-xs text-critical">
                <span>Sale saved {new Date(q.queuedAt).toLocaleString()} was rejected: {q.error}</span>
                <button type="button" className="font-semibold hover:underline" onClick={() => { discardQueued(q.key); setOutbox(readOutbox()); }}>
                  Discard
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Search & Barcode Scan Bar */}
        <div className="relative">
          <input
            ref={searchInputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Scan barcode or type product name / SKU (Press Enter)..."
            className="input pr-10 text-base font-medium shadow-xs"
          />
          {search && (
            <button
              onClick={() => {
                setSearch("");
                searchInputRef.current?.focus();
              }}
              className="absolute right-3 top-3 text-muted hover:text-ink text-sm"
            >
              ✕
            </button>
          )}
        </div>

        {/* Product Grid */}
        <div className="flex-1 overflow-y-auto">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {products.data.map((p) => {
              const inCart = cart.find((item) => item.product.id === p.id);
              const price = Number(p.retail_price_cents);
              const have = onHand.get(p.id);
              return (
                <button
                  key={p.id}
                  onClick={() => addToCart(p)}
                  className={`relative flex flex-col justify-between rounded-xl border p-3.5 text-left transition hover:border-primary hover:shadow-sm ${
                    inCart ? "border-primary bg-primary/5 ring-1 ring-primary" : "border-line bg-card"
                  }`}
                >
                  {inCart && (
                    <span className="absolute -top-2 -right-2 flex h-6 w-6 items-center justify-center rounded-full bg-primary text-xs font-bold text-white shadow-xs">
                      {inCart.quantity}
                    </span>
                  )}
                  <div>
                    <span className="font-mono text-[11px] uppercase tracking-wider text-muted">{p.sku}</span>
                    <h3 className="line-clamp-2 mt-0.5 text-sm font-semibold text-ink leading-tight">
                      {p.name}
                    </h3>
                    {have !== undefined && have <= 0 && <span className="mt-1 inline-block rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-bold text-critical">Out of stock</span>}
                  </div>
                  <div className="mt-3 flex items-baseline justify-between">
                    <span className="num font-display text-base font-bold text-ink">
                      {formatKes(price)}
                    </span>
                    <span className="rounded bg-surface px-1.5 py-0.5 text-[10px] font-bold text-muted">
                      VAT [{p.tax_code}]
                    </span>
                  </div>
                </button>
              );
            })}
            {products.data.length === 0 && (
              <div className="col-span-full py-12 text-center text-muted">
                No matching products found. Scan a valid barcode or add items in Products.
              </div>
            )}
          </div>
        </div>
      </div>

      {/* On phones the cart sits under the product list: keep the total and a way down to it in reach. */}
      {cart.length > 0 && (
        <a href="#till-checkout" className="fixed inset-x-4 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-20 flex items-center justify-between rounded-xl bg-primary px-4 py-3 text-sm font-bold text-white shadow-lg print:hidden md:hidden">
          <span>{cart.length} item{cart.length === 1 ? "" : "s"} · <span className="num">{formatKes(cartTotalCents)}</span></span>
          <span>Checkout ↓</span>
        </a>
      )}

      {/* RIGHT PANEL: Fixed Cart Slip & Checkout Dock (40% - min 380px) */}
      <div id="till-checkout" className="scroll-mt-20 w-full xl:w-[420px] shrink-0 flex flex-col rounded-2xl border border-line bg-card shadow-sm overflow-hidden">
        {/* Customer Selector Header */}
        <div className="border-b border-line bg-surface/50 p-4">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-xs font-bold uppercase tracking-wider text-muted">Customer Account</span>
            {selectedCustomer && (
              <button
                onClick={() => setSelectedCustomer(null)}
                className="text-xs text-muted hover:text-ink"
              >
                Reset to Walk-in
              </button>
            )}
          </div>
          {selectedCustomer ? (
            <div className="input flex h-10 items-center text-sm font-medium text-ink">
              {selectedCustomer.name}{selectedCustomer.price_tier === "WHOLESALE" ? " (Wholesale)" : ""}
            </div>
          ) : (
            <div className="space-y-1.5">
              <input
                value={customerQuery}
                onChange={(e) => { setCustomerQuery(e.target.value); setNewName(e.target.value); }}
                onFocus={() => setPickerOpen(true)}
                onBlur={() => setPickerOpen(false)}
                placeholder="Walk-in Customer · search name or phone"
                className="input h-10 text-sm"
              />
              {showAdd ? (
                <div className="space-y-1.5 rounded-lg border border-line bg-card p-2">
                  <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Customer name" className="input h-9 text-sm" />
                  <input value={newPhone} onChange={(e) => setNewPhone(e.target.value)} placeholder="Phone (optional) 07… / +254…" className="input h-9 text-sm" />
                  <div className="flex gap-2">
                    <button type="button" onClick={saveCustomer} disabled={!newName.trim() || savingCustomer} className="btn-primary h-8 px-3 text-xs">
                      {savingCustomer ? "Saving…" : "Save"}
                    </button>
                    <button type="button" onClick={() => setShowAdd(false)} className="text-xs text-muted hover:text-ink">Cancel</button>
                  </div>
                </div>
              ) : (pickerOpen || customerQuery.trim()) && (
                // mousedown would blur the input and close the list before the click lands.
                <div onMouseDown={(e) => e.preventDefault()} className="overflow-hidden rounded-lg border border-line bg-card text-sm">
                  {customerMatches.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => { setSelectedCustomer(c); setCustomerQuery(""); }}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-surface"
                    >
                      <span className="truncate font-medium text-ink">{c.name}{c.price_tier === "WHOLESALE" ? " (Wholesale)" : ""}</span>
                      {c.phone && <span className="num text-xs text-muted">{c.phone}</span>}
                    </button>
                  ))}
                  {customerQuery.trim() && (
                    <button type="button" onClick={() => { setNewName(customerQuery.trim()); setShowAdd(true); }} className="w-full px-3 py-2 text-left text-xs font-semibold text-primary hover:bg-surface">
                      + Add “{customerQuery.trim()}” as a new customer
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Cart Itemized Lines */}
        <div className="flex-1 overflow-y-auto p-4 divide-y divide-line">
          {cart.map((line) => {
            const totals = getLineTotals(line);
            return (
              <div key={line.product.id} className="py-3 first:pt-0 last:pb-0">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-ink">{line.product.name}</p>
                    <p className="num text-xs text-muted">
                      {formatKes(getLinePriceCents(line.product, line.quantity))} × {line.quantity}
                    </p>
                  </div>
                  <span className="num font-semibold text-sm text-ink">{formatKes(totals.totalCents)}</span>
                </div>
                {(discountByLine.get(line.product.id) ?? 0) > 0 && (
                  <p className="num text-xs font-semibold text-primary">Discount −{formatKes(discountByLine.get(line.product.id)!)}</p>
                )}
                {canDiscount && openDiscount === line.product.id && (
                  <input
                    autoFocus
                    inputMode="decimal"
                    value={lineDiscounts[line.product.id] ?? ""}
                    onChange={(e) => setLineDiscounts((d) => ({ ...d, [line.product.id]: e.target.value }))}
                    onBlur={() => setOpenDiscount(null)}
                    placeholder="KES off this line"
                    aria-label={`Discount on ${line.product.name}`}
                    className="input mt-1 h-8 text-sm"
                  />
                )}
                {shortOf(line) !== null && (
                  <p className="mt-1 text-xs font-semibold text-critical">
                    {shortOf(line)! <= 0 ? "Out of stock" : `Only ${shortOf(line)} in stock`}{stock.data?.enforced ? ": this sale will be refused. Remove it or add stock first." : "."}
                  </p>
                )}

                <div className="mt-2 flex items-center justify-between">
                  <div className="flex items-center rounded-lg border border-line bg-surface">
                    <button
                      onClick={() => updateQuantity(line.product.id, -1)}
                      className="px-2.5 py-1 text-sm font-bold text-muted hover:text-ink"
                    >
                      -
                    </button>
                    <QtyInput value={line.quantity} onSet={(q) => setQuantity(line.product.id, q)} />
                    <button
                      onClick={() => updateQuantity(line.product.id, 1)}
                      className="px-2.5 py-1 text-sm font-bold text-muted hover:text-ink"
                    >
                      +
                    </button>
                  </div>
                  <div className="flex items-center gap-3">
                    {canDiscount && (
                      <button onClick={() => setOpenDiscount(line.product.id)} className="text-xs font-semibold text-primary hover:underline">
                        Discount
                      </button>
                    )}
                    <button
                      onClick={() => removeLine(line.product.id)}
                      className="text-xs text-critical hover:underline"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              </div>
            );
          })}

          {cart.length === 0 && (
            <div className="py-16 text-center text-muted">
              <p className="text-sm font-medium">Cart is empty</p>
              <p className="text-xs mt-1">Scan an item or click a product tile to begin checkout</p>
            </div>
          )}
        </div>

        {/* Cart Totals & Checkout Tenders */}
        <div className="border-t border-line bg-surface/30 p-4 space-y-4">
          {/* Last Sale Confirmation Banner */}
          {lastSale && (
            <div className="rounded-xl border border-primary/30 bg-primary/10 p-3 text-sm">
              <div className="flex items-center justify-between">
                <span className="font-bold text-primary">Sale #{lastSale.number} Completed!</span>
                <a
                  href={`/receipt/${lastSale.id}`}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded bg-primary px-2.5 py-1 text-xs font-bold text-white hover:bg-primary-active"
                >
                  Print Receipt
                </a>
              </div>
              {lastSale.change_cents > 0 && (
                <p className="mt-1 font-semibold text-ink">
                  Change Due: <span className="num font-bold text-primary">{formatKes(lastSale.change_cents)}</span>
                </p>
              )}
            </div>
          )}

          {/* Totals Breakdown */}
          <div className="space-y-1.5 text-xs text-muted">
            {canDiscount && cart.length > 0 && (
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="sale-discount">Discount on whole sale</label>
                <input id="sale-discount" inputMode="decimal" value={saleDiscount} onChange={(e) => setSaleDiscount(e.target.value)} placeholder="KES" className="input h-8 w-28 text-right text-sm" />
              </div>
            )}
            {cartDiscountCents > 0 && (
              <div className="flex justify-between font-semibold text-primary">
                <span>Discounts</span>
                <span className="num">−{formatKes(cartDiscountCents)}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span>Taxable Net</span>
              <span className="num">{formatKes(cartNetCents)}</span>
            </div>
            <div className="flex justify-between">
              <span>VAT</span>
              <span className="num">{formatKes(cartTaxCents)}</span>
            </div>
            <div className="flex justify-between pt-1 text-base font-bold text-ink border-t border-line">
              <span>Grand Total</span>
              <span className="num text-xl font-display text-primary">{formatKes(cartTotalCents)}</span>
            </div>
          </div>

          {/* Tender Mode Selector */}
          <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-line bg-card p-1 text-xs font-semibold sm:grid-cols-6">
            <button
              onClick={() => setTenderMode("CASH")}
              className={`rounded py-1.5 transition ${tenderMode === "CASH" ? "bg-navy text-white shadow-xs" : "text-muted hover:text-ink"}`}
            >
              Cash
            </button>
            <button
              onClick={() => setTenderMode("MPESA_CODE")}
              className={`rounded py-1.5 transition ${tenderMode === "MPESA_CODE" ? "bg-navy text-white shadow-xs" : "text-muted hover:text-ink"}`}
            >
              M-Pesa
            </button>
            <button
              onClick={() => setTenderMode("MPESA_STK")}
              className={`rounded py-1.5 transition ${tenderMode === "MPESA_STK" ? "bg-navy text-white shadow-xs" : "text-muted hover:text-ink"}`}
            >
              STK Push
            </button>
            <button
              onClick={() => setTenderMode("CARD")}
              className={`rounded py-1.5 transition ${tenderMode === "CARD" ? "bg-navy text-white shadow-xs" : "text-muted hover:text-ink"}`}
            >
              Card
            </button>
            <button
              onClick={() => setTenderMode("CREDIT")}
              className={`rounded py-1.5 transition ${tenderMode === "CREDIT" ? "bg-navy text-white shadow-xs" : "text-muted hover:text-ink"}`}
            >
              Credit
            </button>
            <button
              onClick={() => setTenderMode("SPLIT")}
              className={`rounded py-1.5 transition ${tenderMode === "SPLIT" ? "bg-navy text-white shadow-xs" : "text-muted hover:text-ink"}`}
            >
              Split
            </button>
          </div>

          {/* Tender-Specific Inputs */}
          {tenderMode === "CASH" && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="text-muted font-medium">Cash Given:</span>
                {changeDueCents > 0 && (
                  <span className="font-bold text-primary">Change: {formatKes(changeDueCents)}</span>
                )}
              </div>
              <input
                type="number"
                step="1"
                placeholder={`e.g. ${Math.ceil(cartTotalCents / 100) || 500}`}
                value={cashTendered}
                onChange={(e) => setCashTendered(e.target.value)}
                className="input font-display text-lg"
              />
              {/* Quick Cash Buttons */}
              <div className="grid grid-cols-4 gap-1.5 text-xs font-semibold">
                {[100, 500, 1000, 2000].map((note) => (
                  <button
                    key={note}
                    onClick={() => setCashTendered(String(note))}
                    className="rounded border border-line bg-surface py-1 hover:bg-line"
                  >
                    KES {note}
                  </button>
                ))}
              </div>
            </div>
          )}

          {tenderMode === "MPESA_CODE" && (
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">M-Pesa Transaction Code</label>
              <input
                value={mpesaCode}
                onChange={(e) => setMpesaCode(e.target.value.toUpperCase())}
                placeholder="e.g. TBD829X10Q"
                className="input font-mono uppercase text-base"
              />
              <p className="mt-1 text-[11px] text-muted">Verified directly against PayHero API on checkout</p>
            </div>
          )}

          {tenderMode === "CARD" && (
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">Card slip / reference (optional)</label>
              <input
                value={cardRef}
                onChange={(e) => setCardRef(e.target.value)}
                placeholder="e.g. approval code"
                className="input font-mono text-base"
              />
              <p className="mt-1 text-[11px] text-muted">Take the payment on the card machine first, then charge here</p>
            </div>
          )}

          {tenderMode === "MPESA_STK" && (
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">Customer M-Pesa Phone</label>
              <input
                value={mpesaPhone}
                onChange={(e) => setMpesaPhone(e.target.value)}
                placeholder="0712345678"
                className="input text-base"
              />
              <p className="mt-1 text-[11px] text-muted">Customer receives PIN prompt on their phone</p>
            </div>
          )}

          {tenderMode === "CREDIT" && (
            <div className="rounded-lg bg-surface p-2.5 text-xs text-muted">
              {selectedCustomer ? (
                <p>
                  Charging to <strong className="text-ink">{selectedCustomer.name}</strong> account. An unpaid tax invoice will be generated.
                </p>
              ) : (
                <p className="text-critical font-medium">Please select a customer from the dropdown above to allow credit sale.</p>
              )}
            </div>
          )}

          {tenderMode === "SPLIT" && (
            <div className="space-y-2">
              {splits.map((r, i) => (
                <div key={i} className="space-y-1.5 rounded-lg border border-line p-2">
                  <div className="flex gap-1.5">
                    <select value={r.method} onChange={(e) => setSplit(i, { method: e.target.value as SplitRow["method"] })} className="input h-9 w-28 shrink-0 text-sm" aria-label={`Part ${i + 1} method`}>
                      <option value="CASH">Cash</option>
                      <option value="MPESA">M-Pesa</option>
                      <option value="CARD">Card</option>
                    </select>
                    <input value={r.amount} onChange={(e) => setSplit(i, { amount: e.target.value })} inputMode="decimal" placeholder="KES" aria-label={`Part ${i + 1} amount`} className="input h-9 min-w-0 flex-1 text-right text-sm" />
                    {splitLeftCents > 0 && !r.amount.trim() && (
                      <button type="button" onClick={() => setSplit(i, { amount: String(splitLeftCents / 100) })} className="shrink-0 text-xs font-semibold text-primary hover:underline">Rest</button>
                    )}
                    {splits.length > 2 && (
                      <button type="button" onClick={() => setSplits((rows) => rows.filter((_, j) => j !== i))} aria-label={`Remove part ${i + 1}`} className="shrink-0 px-1 text-xs text-critical">✕</button>
                    )}
                  </div>
                  {r.method !== "CASH" && (
                    <input value={r.reference} onChange={(e) => setSplit(i, { reference: r.method === "MPESA" ? e.target.value.toUpperCase() : e.target.value })}
                      placeholder={r.method === "MPESA" ? "M-Pesa code, e.g. TBD829X10Q" : "Card slip / reference (optional)"} className="input h-9 font-mono text-sm uppercase" />
                  )}
                </div>
              ))}
              <div className="flex items-center justify-between text-xs">
                {splits.length < 5 ? (
                  <button type="button" onClick={() => setSplits((rows) => [...rows, { method: "CASH", amount: "", reference: "" }])} className="font-semibold text-primary hover:underline">+ Add a part</button>
                ) : <span />}
                <span className={`num font-bold ${Number.isNaN(splitLeftCents) ? "text-critical" : splitLeftCents === 0 ? "text-primary" : "text-ink"}`}>
                  {Number.isNaN(splitLeftCents) ? "Check the amounts" : splitLeftCents === 0 ? "Fully covered" : splitLeftCents > 0 ? `${formatKes(splitLeftCents)} left` : `${formatKes(-splitLeftCents)} too much`}
                </span>
              </div>
              <p className="text-[11px] text-muted">Each M-Pesa code is checked with PayHero on charge. Take card parts on the card machine first.</p>
            </div>
          )}

          {/* Beside the button: on a phone anything higher up is off-screen when Charge is tapped. */}
          <div role="status" aria-live="polite"><Note msg={msg} /></div>
          {stock.data?.enforced && cart.some((l) => shortOf(l) !== null) && (
            <p className="rounded-lg bg-red-50 p-3 text-sm font-semibold text-critical">
              Not enough stock for: {cart.filter((l) => shortOf(l) !== null).map((l) => l.product.name).join(", ")}. Remove it or add stock under Stock &amp; Movements, or this sale will be refused.
            </p>
          )}

          {/* Complete Charge Button */}
          <button
            onClick={handleCheckout}
            disabled={!cart.length || isCharging || (tenderMode === "CREDIT" && !selectedCustomer) || (tenderMode === "SPLIT" && splitLeftCents !== 0)}
            className="btn-primary w-full py-3.5 text-base font-bold shadow-md"
          >
            {isCharging ? (tenderMode === "MPESA_STK" ? "Waiting for M-Pesa…" : "Processing Sale…") : `Charge ${formatKes(cartTotalCents)}`}
          </button>
        </div>
      </div>
    </div>
  );
}
