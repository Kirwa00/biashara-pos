import { toCents, type TaxCode } from "@kpos/shared";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, ApiError } from "../api";
import { Card, Note } from "./ui";

const KINDS = ["Shop / duka", "Supermarket", "Wholesale", "Hardware", "Pharmacy", "Services"] as const;
const TAXES: { code: TaxCode; label: string }[] = [{ code: "B", label: "VAT 16%" }, { code: "A", label: "Exempt" }, { code: "C", label: "Zero-rated" }, { code: "D", label: "Non-VAT" }];
/** Most medicines are VAT-exempt; everything else a new shop sells is standard-rated. Only a default: step 2 lets the owner change it. */
const defaultTax = (kind: string): TaxCode => (kind === "Pharmacy" ? "A" : "B");

type Row = { name: string; price: string; stock: string; barcode: string; productId?: string; stockDone?: boolean; error?: string };
const blank = (): Row => ({ name: "", price: "", stock: "", barcode: "" });
const filled = (r: Row) => r.name.trim() !== "";

/** SKU is required by the API but means nothing to a new owner, so derive one from the name. */
const makeSku = (name: string) => `${name.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "ITEM"}-${String(Math.floor(Math.random() * 10000)).padStart(4, "0")}`;

export function SetupPage() {
  const nav = useNavigate();
  const [step, setStep] = useState(1);
  const [kind, setKind] = useState<string>(KINDS[0]);
  const [tax, setTax] = useState<TaxCode>("B");
  const [rows, setRows] = useState<Row[]>([blank(), blank(), blank()]);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const pick = (k: string) => { setKind(k); setTax(defaultTax(k)); };
  const edit = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  async function save() {
    const work = rows.filter(filled);
    if (!work.length) return setStep(3);
    setBusy(true);
    setMsg("");
    const next = rows.map((r) => ({ ...r }));
    // Rows keep their productId once created, so a retry after a partial failure never duplicates a product.
    for (const r of next) {
      if (!filled(r) || r.productId) continue;
      const price = Number(r.price);
      if (!(price >= 0) || r.price.trim() === "") { r.error = "Enter a price"; continue; }
      try {
        const p = await api<{ id: string }>("/products", { method: "POST", body: JSON.stringify({
          sku: makeSku(r.name), name: r.name.trim(), barcode: r.barcode.trim() || undefined, retailPriceCents: toCents(price), taxCode: tax, trackStock: true,
        }) });
        r.productId = p.id;
        r.error = undefined;
      } catch (e) { r.error = (e as Error).message; }
    }
    const lines = next.filter((r) => r.productId && !r.stockDone && Number(r.stock) > 0).map((r) => ({ productId: r.productId!, quantity: Number(r.stock), unitCostCents: 0 }));
    if (lines.length) {
      try {
        await api("/stock/opening", { method: "POST", body: JSON.stringify({ lines }) });
        for (const r of next) if (r.productId && Number(r.stock) > 0) r.stockDone = true;
      } catch (e) {
        for (const r of next) if (r.productId && !r.stockDone && Number(r.stock) > 0) r.error = `Saved, but stock failed: ${(e as Error).message}`;
      }
    }
    setBusy(false);
    setRows(next);
    const bad = next.filter((r) => filled(r) && r.error).length;
    if (bad) setMsg(`${work.length - bad} of ${work.length} saved. Fix the rows marked below and save again, or skip for now.`);
    else setStep(3);
  }

  async function openTill() {
    setBusy(true);
    setMsg("");
    try {
      await api("/shifts/open", { method: "POST", body: JSON.stringify({ openingFloatCents: 0 }) });
    } catch (e) {
      // An already-open shift is exactly what we want.
      if (!(e instanceof ApiError && e.status === 409)) { setMsg((e as Error).message); setBusy(false); return; }
    }
    nav("/till");
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold">Set up your shop</h1>
        <p className="text-sm text-muted">Step {step} of 3</p>
      </div>
      <Note msg={msg} />

      {step === 1 && (
        <Card title="What do you sell?">
          <div className="grid gap-3 sm:grid-cols-3">
            {KINDS.map((k) => (
              <button key={k} type="button" onClick={() => pick(k)} aria-pressed={kind === k}
                className={`rounded-xl border p-4 text-left font-semibold ${kind === k ? "border-primary bg-surface" : "border-line hover:bg-surface"}`}>{k}</button>
            ))}
          </div>
          <div className="mt-5 flex items-center gap-4">
            <button className="btn-primary" onClick={() => setStep(2)}>Next</button>
            <button className="text-sm text-muted underline" onClick={() => setStep(3)}>Skip for now</button>
          </div>
        </Card>
      )}

      {step === 2 && (
        <Card title="Add your first products">
          <label className="mb-4 flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted">Default tax</span>
            <select className="input w-auto" value={tax} onChange={(e) => setTax(e.target.value as TaxCode)}>
              {TAXES.map((t) => <option key={t.code} value={t.code}>{t.label}</option>)}
            </select>
          </label>
          <div className="space-y-3">
            {rows.map((r, i) => (
              <div key={i} className={`rounded-lg border p-3 ${r.error ? "border-red-400" : "border-line"} ${r.productId && !r.error ? "bg-surface" : ""}`}>
                <div className="grid gap-2 sm:grid-cols-[2fr_1fr_1fr_1.2fr]">
                  <input className="input" placeholder="Name" aria-label="Name" value={r.name} disabled={!!r.productId} onChange={(e) => edit(i, { name: e.target.value })} />
                  <input className="input" placeholder="Price (KSh)" aria-label="Price (KSh)" inputMode="decimal" value={r.price} disabled={!!r.productId} onChange={(e) => edit(i, { price: e.target.value })} />
                  <input className="input" placeholder="Opening stock" aria-label="Opening stock" inputMode="decimal" value={r.stock} disabled={r.stockDone} onChange={(e) => edit(i, { stock: e.target.value })} />
                  <input className="input" placeholder="Barcode (optional)" aria-label="Barcode (optional)" value={r.barcode} disabled={!!r.productId} onChange={(e) => edit(i, { barcode: e.target.value })} />
                </div>
                {r.error && <p className="mt-2 text-sm text-red-600">{r.error}</p>}
                {r.productId && !r.error && <p className="mt-2 text-sm text-muted">Saved</p>}
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-4 text-sm">
            <button type="button" className="text-primary" onClick={() => setRows((rs) => [...rs, blank()])}>+ add row</button>
            <Link to="/products" className="text-primary">Have a long list? Import a CSV on Products</Link>
          </div>
          <div className="mt-5 flex items-center gap-4">
            <button className="btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button>
            <button className="text-sm text-muted underline" disabled={busy} onClick={() => setStep(3)}>Skip for now</button>
          </div>
        </Card>
      )}

      {step === 3 && (
        <Card title="You're ready">
          <p className="mb-4 text-sm text-muted">Open the till to start selling. You can change anything later.</p>
          <button className="btn-primary" disabled={busy} onClick={openTill}>{busy ? "Opening…" : "Open the till"}</button>
          <ul className="mt-5 space-y-2 text-sm">
            <li><Link to="/team" className="text-primary">Add till logins for your team</Link></li>
            <li><Link to="/settings/payments" className="text-primary">Connect M-Pesa (PayHero)</Link></li>
            <li><Link to="/etims" className="text-primary">Set up eTIMS</Link></li>
          </ul>
        </Card>
      )}
    </div>
  );
}
