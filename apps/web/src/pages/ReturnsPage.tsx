import { formatKes } from "@kpos/shared";
import { useEffect, useState } from "react";
import { api } from "../api";
import { Card, Note, useLoad } from "./ui";

type Doc = {
  id: string;
  type: string;
  number: number;
  issue_date: string;
  customer_name: string | null;
  status: string;
  total_cents: string;
  paid_cents: string;
};

type Line = { id: string; product_id: string; description: string; quantity: string; returned: string; total_cents: string };
type Method = "CASH" | "MPESA" | "CARD" | "BANK";

const METHODS: { value: Method; label: string }[] = [
  { value: "CASH", label: "Cash from the till" },
  { value: "MPESA", label: "M-Pesa" },
  { value: "CARD", label: "Card" },
  { value: "BANK", label: "Bank transfer" },
];
const docNo = (d: { type: string; number: number }) => `${d.type === "SALE" ? "RCT" : "INV"}-${String(d.number).padStart(4, "0")}`;
// Quantities go up to 3 decimals (1.5 kg); rounding keeps float noise out of what is sent.
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export function ReturnsPage() {
  const docs = useLoad<Doc[]>("/documents", []);
  const [selectedDocId, setSelectedDocId] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [method, setMethod] = useState<Method>("CASH");
  const [reference, setReference] = useState("");
  const [restock, setRestock] = useState(true);
  const [msg, setMsg] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const eligibleSales = docs.data.filter((d) => (d.type === "SALE" || d.type === "INVOICE") && d.status === "PAID");
  const creditNotes = docs.data.filter((d) => d.type === "CREDIT_NOTE");

  // Load the chosen sale's lines; everything still returnable is pre-filled, so a full return stays one tap.
  useEffect(() => {
    setLines([]);
    setQty({});
    if (!selectedDocId) return;
    api<{ lines: Line[] }>(`/documents/${selectedDocId}`)
      .then((d) => {
        setLines(d.lines);
        setQty(Object.fromEntries(d.lines.map((l) => [l.id, String(round3(Number(l.quantity) - Number(l.returned)))])));
      })
      .catch((e: Error) => setMsg(e.message));
  }, [selectedDocId]);

  const left = (l: Line) => round3(Number(l.quantity) - Number(l.returned));
  const chosen = lines
    .map((l) => ({ l, q: Number(qty[l.id] || 0) }))
    .filter(({ l, q }) => q > 0 && q <= left(l));
  const invalid = lines.some((l) => Number(qty[l.id] || 0) > left(l));
  // An estimate for the cashier; the server works out the exact refund line by line.
  const estimate = chosen.reduce((t, { l, q }) => t + Math.round((Number(l.total_cents) * q) / Number(l.quantity)), 0);

  async function handleCreateReturn(e: React.FormEvent) {
    e.preventDefault();
    if (!chosen.length) return setMsg("Choose at least one item to return.");
    if (method !== "CASH" && reference.trim().length < 3) return setMsg("Enter the refund's transaction code.");
    setIsSubmitting(true);
    try {
      const res = await api<{ id: string; number: number; total_cents: string }>(`/documents/${selectedDocId}/return`, {
        method: "POST",
        body: JSON.stringify({
          reason,
          method,
          reference: method === "CASH" ? undefined : reference.trim(),
          restock,
          lines: chosen.map(({ l, q }) => ({ productId: l.product_id, quantity: round3(q) })),
        }),
      });
      setMsg(`Credit note CN-${String(res.number).padStart(4, "0")} issued for ${formatKes(Number(res.total_cents))}${restock ? "" : ". The items were not restocked."}`);
      setSelectedDocId("");
      setReason("");
      setReference("");
      setRestock(true);
      docs.reload();
    } catch (err) {
      setMsg((err as Error).message);
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold">Returns & Credit Notes</h1>
        <p className="text-sm text-muted">Return all or part of a paid sale, refund it the way the customer paid, and issue a credit note</p>
      </div>

      <Note msg={msg || docs.msg} />

      <div className="grid gap-6 xl:grid-cols-3">
        <Card title="Issue Sales Return" className="xl:col-span-1">
          <form onSubmit={handleCreateReturn} className="space-y-4">
            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">Original sale or invoice</label>
              <select required value={selectedDocId} onChange={(e) => setSelectedDocId(e.target.value)} className="input">
                <option value="">Choose original receipt…</option>
                {eligibleSales.map((s) => (
                  <option key={s.id} value={s.id}>
                    {docNo(s)} · {s.customer_name ?? "Walk-in"} · {formatKes(Number(s.total_cents))}
                  </option>
                ))}
              </select>
            </div>

            {lines.length > 0 && (
              <div>
                <label className="mb-1 block text-xs font-semibold uppercase text-muted">Items to return</label>
                <div className="divide-y divide-line rounded-lg border border-line">
                  {lines.map((l) => (
                    <div key={l.id} className="flex items-center justify-between gap-3 p-2 text-sm">
                      <div className="min-w-0">
                        <p className="truncate font-medium">{l.description}</p>
                        <p className="text-xs text-muted">
                          Sold {Number(l.quantity)}{Number(l.returned) > 0 ? ` · already returned ${Number(l.returned)}` : ""}
                        </p>
                      </div>
                      {left(l) > 0 ? (
                        <input
                          inputMode="decimal"
                          value={qty[l.id] ?? ""}
                          onChange={(e) => /^\d*\.?\d{0,3}$/.test(e.target.value) && setQty((q) => ({ ...q, [l.id]: e.target.value }))}
                          aria-label={`Quantity of ${l.description} to return`}
                          className={`input h-9 w-20 text-right ${Number(qty[l.id] || 0) > left(l) ? "border-critical" : ""}`}
                        />
                      ) : (
                        <span className="text-xs text-muted">All returned</span>
                      )}
                    </div>
                  ))}
                </div>
                {invalid && <p className="mt-1 text-xs font-semibold text-critical">A quantity is more than is left to return.</p>}
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">Return reason</label>
              <select value={reason} onChange={(e) => setReason(e.target.value)} required className="input">
                <option value="">Select reason…</option>
                <option value="Customer return - Defective/Damaged item">Defective / Damaged item</option>
                <option value="Customer return - Wrong variant / size">Wrong variant / size</option>
                <option value="Customer cancellation / return">Customer changed mind</option>
                <option value="Pricing / billing error correction">Billing error correction</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-xs font-semibold uppercase text-muted">Refund by</label>
              <select value={method} onChange={(e) => setMethod(e.target.value as Method)} className="input">
                {METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
              {method === "CASH" ? (
                <p className="mt-1 text-xs text-muted">Comes out of your open till shift, so the cash-up stays right.</p>
              ) : (
                <input
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  placeholder={method === "MPESA" ? "M-Pesa code of the refund, e.g. TBD829X10Q" : "Transaction reference"}
                  className="input mt-2"
                  required
                />
              )}
            </div>

            <label className="flex items-start gap-2 pt-1 text-sm font-medium">
              <input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-line text-primary focus:ring-primary" />
              <span>
                Put the items back into sellable stock
                <span className="block text-xs font-normal text-muted">Untick for damaged or expired goods: stock stays as it is and their cost counts as a loss.</span>
              </span>
            </label>

            <button type="submit" disabled={isSubmitting || !chosen.length || invalid} className="btn-primary w-full">
              {isSubmitting ? "Processing…" : chosen.length ? `Refund about ${formatKes(estimate)}` : "Issue Credit Note & Refund"}
            </button>
          </form>
        </Card>

        <Card title="Credit Notes Issued" className="xl:col-span-2">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-line text-muted">
                <tr>
                  <th className="py-2.5">Credit Note #</th>
                  <th>Date</th>
                  <th>Customer</th>
                  <th className="text-right">Credit Amount</th>
                  <th className="text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {creditNotes.map((cn) => (
                  <tr key={cn.id} className="hover:bg-surface/50">
                    <td className="py-3 font-semibold text-critical">CN-{String(cn.number).padStart(4, "0")}</td>
                    <td>{cn.issue_date.slice(0, 10)}</td>
                    <td>{cn.customer_name ?? "Walk-in Customer"}</td>
                    <td className="num text-right font-bold text-critical">-{formatKes(Number(cn.total_cents))}</td>
                    <td className="text-right">
                      <a href={`/receipt/${cn.id}`} target="_blank" rel="noreferrer" className="font-medium text-primary hover:underline">
                        Print Credit Note
                      </a>
                    </td>
                  </tr>
                ))}
                {creditNotes.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-muted">No credit notes issued yet.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>
    </div>
  );
}
