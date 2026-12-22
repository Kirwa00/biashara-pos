import { formatKes, toCents } from "@kpos/shared";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Card, Note, formData, useLoad, type Product } from "./ui";

type Supplier = {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  kra_pin: string | null;
  /** Omitted for roles without reports.view. */
  balance_cents?: string;
};

type Purchase = {
  id: string;
  number: number;
  supplier_name: string;
  supplier_ref: string | null;
  total_cents: string;
  created_at: string;
};

/** cost_cents and barcode are only present for roles that may see them. */
type FoundProduct = Product & { barcode?: string | null; cost_cents?: string | null };
type Line = { productId: string; sku: string; name: string; qty: string; cost: string };

const QTY_RE = /^\d+(\.\d{1,3})?$/;
const COST_RE = /^\d+(\.\d{1,2})?$/;
const lineQty = (l: Line) => (QTY_RE.test(l.qty.trim()) && Number(l.qty) > 0 ? Number(l.qty) : 0);
const lineCostCents = (l: Line) => (COST_RE.test(l.cost.trim()) ? toCents(l.cost) : null);
// Qty has at most 3 decimals, so round to whole cents rather than let float noise through.
const lineTotalCents = (l: Line) => Math.round(lineQty(l) * (lineCostCents(l) ?? 0));

export function SuppliersPage() {
  const suppliers = useLoad<Supplier[]>("/suppliers", []);
  const purchases = useLoad<Purchase[]>("/purchases", []);

  // Form State
  const [supplierId, setSupplierId] = useState("");
  const [supplierRef, setSupplierRef] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [scan, setScan] = useState("");
  const [matches, setMatches] = useState<FoundProduct[]>([]);
  const [scanMsg, setScanMsg] = useState("");

  const [newSupName, setNewSupName] = useState("");
  const [newSupPhone, setNewSupPhone] = useState("");
  const [newSupEmail, setNewSupEmail] = useState("");
  const [newSupKraPin, setNewSupKraPin] = useState("");

  const [msg, setMsg] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Suggestions while typing; the cancelled flag drops answers that arrive after a newer keystroke.
  useEffect(() => {
    const q = scan.trim();
    if (!q) { setMatches([]); return; }
    let cancelled = false;
    const t = setTimeout(() => {
      api<FoundProduct[]>(`/products?limit=20&q=${encodeURIComponent(q)}`)
        .then((r) => { if (!cancelled) setMatches(r.slice(0, 8)); })
        .catch(() => { if (!cancelled) setMatches([]); });
    }, 200);
    return () => { cancelled = true; clearTimeout(t); };
  }, [scan]);

  function addProduct(p: FoundProduct) {
    setLines((cur) => {
      const i = cur.findIndex((l) => l.productId === p.id);
      if (i >= 0) return cur.map((l, j) => (j === i ? { ...l, qty: String(Math.round((Number(l.qty || 0) + 1) * 1000) / 1000) } : l));
      const cost = p.cost_cents != null && Number(p.cost_cents) > 0 ? (Number(p.cost_cents) / 100).toFixed(2) : "";
      return [...cur, { productId: p.id, sku: p.sku, name: p.name, qty: "1", cost }];
    });
    setScan("");
    setMatches([]);
    setScanMsg("");
  }

  async function handleScanEnter(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    e.preventDefault(); // Enter must not submit the whole delivery
    const q = scan.trim();
    if (!q) return;
    setScanMsg("");
    try {
      const found = await api<FoundProduct[]>(`/products?limit=20&q=${encodeURIComponent(q)}`);
      const lc = q.toLowerCase();
      const exact = found.find((p) => p.sku.toLowerCase() === lc || (p.barcode ?? "").toLowerCase() === lc);
      const hit = exact ?? (found.length === 1 ? found[0] : undefined);
      if (hit) addProduct(hit);
      else setScanMsg("No product matches");
    } catch (err) {
      setScanMsg((err as Error).message);
    }
  }

  const patchLine = (id: string, patch: Partial<Line>) =>
    setLines((cur) => cur.map((l) => (l.productId === id ? { ...l, ...patch } : l)));

  const deliveryTotalCents = lines.reduce((sum, l) => sum + lineTotalCents(l), 0);
  const canSave = !!supplierId && lines.length > 0 && lines.every((l) => lineQty(l) > 0 && lineCostCents(l) !== null);

  async function handleReceiveStock(e: React.FormEvent) {
    e.preventDefault();
    if (!canSave) {
      setMsg("Pick a supplier and give every line a quantity and a unit cost.");
      return;
    }

    setIsSubmitting(true);
    setMsg("");
    try {
      const res = await api<{ number: number; total_cents: string }>("/purchases", {
        method: "POST",
        body: JSON.stringify({
          supplierId,
          supplierRef: supplierRef.trim() || undefined,
          lines: lines.map((l) => ({ productId: l.productId, quantity: lineQty(l), unitCostCents: lineCostCents(l) })),
        }),
      });

      setMsg(`GRN #${res.number} received: ${lines.length} item${lines.length === 1 ? "" : "s"}, ${formatKes(Number(res.total_cents))}. Stock ledger and average cost updated.`);
      setLines([]);
      setScan("");
      setMatches([]);
      setScanMsg("");
      setSupplierRef("");
      purchases.reload();
      suppliers.reload();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handlePaySupplier(e: React.FormEvent<HTMLFormElement>) {
    const form = e.currentTarget;
    const f = formData(e);
    try {
      await api(`/suppliers/${f.supplierId}/payments`, {
        method: "POST",
        body: JSON.stringify({ amountCents: toCents(f.amount ?? "0"), method: f.method, reference: f.reference || undefined }),
      });
      setMsg("Supplier payment recorded.");
      form.reset();
      suppliers.reload();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  async function handleAddSupplier(e: React.FormEvent) {
    e.preventDefault();
    if (!newSupName.trim()) return;

    setIsSubmitting(true);
    setMsg("");
    try {
      await api("/suppliers", {
        method: "POST",
        body: JSON.stringify({
          name: newSupName.trim(),
          phone: newSupPhone.trim() || undefined,
          email: newSupEmail.trim() || undefined,
          kraPin: newSupKraPin.trim().toUpperCase() || undefined,
        }),
      });

      setMsg(`Supplier "${newSupName}" registered.`);
      setNewSupName("");
      setNewSupPhone("");
      setNewSupEmail("");
      setNewSupKraPin("");
      suppliers.reload();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setIsSubmitting(false);
    }
  }

  const totalProcurementCents = purchases.data.reduce(
    (sum, p) => sum + Number(p.total_cents),
    0
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold">Suppliers & Goods Receiving (GRN)</h1>
          <p className="text-sm text-muted">
            Vendor accounts, purchase intake, cost of goods receiving, and stock movement posting
          </p>
        </div>
        <div className="rounded-xl border border-line bg-card px-4 py-2 text-right">
          <span className="text-xs uppercase text-muted font-medium">Total Procurement Intake</span>
          <p className="num font-display text-xl font-bold text-primary">{formatKes(totalProcurementCents)}</p>
        </div>
      </div>

      <Note msg={msg || purchases.msg || suppliers.msg} />

      {/* Receive Stock Form: a whole delivery in one GRN */}
      <Card title="Receive Stock (Intake)">
        <form onSubmit={handleReceiveStock} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">Supplier</label>
              <select required value={supplierId} onChange={(e) => setSupplierId(e.target.value)} className="input">
                <option value="">Select Vendor…</option>
                {suppliers.data.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">
                Supplier Delivery / Invoice Ref #
              </label>
              <input
                placeholder="e.g. INV-99214"
                value={supplierRef}
                onChange={(e) => setSupplierRef(e.target.value)}
                className="input font-mono"
              />
            </div>
          </div>

          <div className="relative">
            <label className="mb-1 block text-xs font-semibold uppercase text-muted">Scan or search to add</label>
            <input
              value={scan}
              onChange={(e) => { setScan(e.target.value); setScanMsg(""); }}
              onKeyDown={handleScanEnter}
              placeholder="Scan barcode, or type SKU / name, then Enter"
              className="input"
              autoComplete="off"
            />
            {scanMsg && <p className="mt-1 text-xs font-semibold text-red-600">{scanMsg}</p>}
            {matches.length > 0 && (
              <div className="mt-1 flex flex-col gap-1">
                {matches.map((p) => (
                  <button
                    type="button"
                    key={p.id}
                    onClick={() => addProduct(p)}
                    className="rounded-lg border border-line bg-surface px-3 py-2 text-left text-sm hover:bg-line transition"
                  >
                    <span className="font-mono text-xs text-muted">{p.sku}</span> — {p.name}
                  </button>
                ))}
              </div>
            )}
          </div>

          {lines.length > 0 && (
            <div className="space-y-2">
              {/* Column headers only where lines render as table rows (sm and up); below that each line is a card. */}
              <div className="hidden sm:grid sm:grid-cols-[1fr_7rem_9rem_8rem_2.5rem] gap-3 border-b border-line pb-2 text-xs font-semibold uppercase text-muted">
                <span>Product</span><span>Qty</span><span>Unit cost (KES)</span><span className="text-right">Line total</span><span />
              </div>
              {lines.map((l) => (
                <div
                  key={l.productId}
                  className="space-y-2 rounded-lg border border-line p-3 sm:grid sm:grid-cols-[1fr_7rem_9rem_8rem_2.5rem] sm:items-center sm:gap-3 sm:space-y-0 sm:rounded-none sm:border-0 sm:border-b sm:p-0 sm:pb-2"
                >
                  <div className="min-w-0 text-sm">
                    <p className="truncate font-medium">{l.name}</p>
                    <p className="font-mono text-xs text-muted">{l.sku}</p>
                  </div>
                  <label className="block">
                    <span className="mb-1 block text-xs font-semibold uppercase text-muted sm:hidden">Qty</span>
                    <input
                      inputMode="decimal"
                      aria-label={`Quantity for ${l.name}`}
                      value={l.qty}
                      onChange={(e) => patchLine(l.productId, { qty: e.target.value })}
                      className={`input font-bold ${l.qty && !lineQty(l) ? "border-red-500" : ""}`}
                    />
                  </label>
                  <label className="block">
                    <span className="mb-1 block text-xs font-semibold uppercase text-muted sm:hidden">Unit cost (KES)</span>
                    <input
                      inputMode="decimal"
                      aria-label={`Unit cost for ${l.name}`}
                      placeholder="0.00"
                      value={l.cost}
                      onChange={(e) => patchLine(l.productId, { cost: e.target.value })}
                      className={`input font-bold ${lineCostCents(l) === null ? "border-red-500" : ""}`}
                    />
                  </label>
                  <div className="flex items-center justify-between sm:block sm:text-right">
                    <span className="text-xs font-semibold uppercase text-muted sm:hidden">Line total</span>
                    <span className="num font-bold">{formatKes(lineTotalCents(l))}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setLines((cur) => cur.filter((x) => x.productId !== l.productId))}
                    aria-label={`Remove ${l.name}`}
                    className="w-full rounded-lg border border-line py-2 text-sm font-bold text-muted hover:bg-line transition sm:w-auto sm:border-0 sm:py-0"
                  >
                    ✕
                  </button>
                </div>
              ))}
              <div className="flex items-center justify-between pt-1">
                <span className="text-xs font-semibold uppercase text-muted">Delivery total</span>
                <span className="num font-display text-xl font-bold text-primary">{formatKes(deliveryTotalCents)}</span>
              </div>
            </div>
          )}

          <p className="text-[11px] text-muted">
            Rule: Inventory increases and weighted average cost re-calculates automatically upon GRN intake.
          </p>

          <button type="submit" disabled={isSubmitting || !canSave} className="btn-primary w-full sm:w-auto sm:px-8">
            {isSubmitting ? "Posting to Ledger…" : "Save delivery"}
          </button>
        </form>
      </Card>

      <div className="grid gap-6 xl:grid-cols-3">
        {/* GRN History Table (2 Cols) */}
        <Card title="Goods Received Notes (GRN Ledger)" className="xl:col-span-2">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-muted">
                <tr>
                  <th className="py-2.5">GRN #</th>
                  <th>Supplier</th>
                  <th>Invoice Ref</th>
                  <th>Received Date</th>
                  <th className="text-right">Total Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {purchases.data.map((p) => (
                  <tr key={p.id} className="hover:bg-surface/50">
                    <td className="py-3 font-semibold text-ink">
                      GRN-{String(p.number).padStart(4, "0")}
                    </td>
                    <td className="font-medium">{p.supplier_name}</td>
                    <td className="font-mono text-xs">{p.supplier_ref ?? "—"}</td>
                    <td className="text-xs text-muted">{p.created_at.slice(0, 10)}</td>
                    <td className="num text-right font-bold">{formatKes(Number(p.total_cents))}</td>
                  </tr>
                ))}
                {purchases.data.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-muted">
                      No purchase intake records found. Receive stock using the form above.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>

        {/* Action Panels */}
        <div className="space-y-6">
          {suppliers.data.some((s) => s.balance_cents !== undefined) && <Card title="What you owe suppliers">
            {suppliers.data.filter((s) => Number(s.balance_cents) !== 0).map((s) => (
              <div key={s.id} className="flex justify-between border-t border-line py-2 text-sm"><span>{s.name}</span><span className="num font-semibold">{formatKes(Number(s.balance_cents))}</span></div>
            ))}
            {!suppliers.data.some((s) => Number(s.balance_cents) !== 0) && <p className="text-sm text-muted">Nothing owed.</p>}
            <form onSubmit={handlePaySupplier} className="mt-4 space-y-2">
              <select name="supplierId" required className="input">
                <option value="">Pay supplier…</option>
                {suppliers.data.filter((s) => Number(s.balance_cents) > 0).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <div className="grid grid-cols-2 gap-2">
                <input name="amount" required inputMode="decimal" placeholder="Amount (KES)" className="input" />
                <select name="method" className="input">{["BANK", "MPESA", "CASH", "CARD"].map((m) => <option key={m}>{m}</option>)}</select>
              </div>
              <input name="reference" placeholder="Reference (optional)" className="input" />
              <button className="btn-primary w-full">Record payment</button>
            </form>
          </Card>}

          {/* Add Supplier Form */}
          <Card title="Register New Supplier">
            <form onSubmit={handleAddSupplier} className="space-y-3">
              <div>
                <label className="mb-1 block text-xs font-semibold uppercase text-muted">Company / Vendor Name</label>
                <input
                  required
                  placeholder="e.g. Unga Farm Care Ltd"
                  value={newSupName}
                  onChange={(e) => setNewSupName(e.target.value)}
                  className="input"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase text-muted">Phone</label>
                  <input
                    placeholder="07..."
                    value={newSupPhone}
                    onChange={(e) => setNewSupPhone(e.target.value)}
                    className="input"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold uppercase text-muted">KRA PIN</label>
                  <input
                    placeholder="P05..."
                    value={newSupKraPin}
                    onChange={(e) => setNewSupKraPin(e.target.value)}
                    className="input uppercase font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold uppercase text-muted">Email (Optional)</label>
                <input
                  type="email"
                  placeholder="sales@vendor.co.ke"
                  value={newSupEmail}
                  onChange={(e) => setNewSupEmail(e.target.value)}
                  className="input"
                />
              </div>

              <button
                type="submit"
                disabled={isSubmitting || !newSupName.trim()}
                className="rounded-lg border border-line bg-surface py-2.5 text-xs font-bold text-ink hover:bg-line transition w-full"
              >
                Save Supplier Account
              </button>
            </form>
          </Card>
        </div>
      </div>
    </div>
  );
}
