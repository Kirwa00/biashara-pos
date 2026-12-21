import { formatKes, toCents } from "@kpos/shared";
import { useEffect, useState } from "react";
import { api } from "../api";

type Product = { id: string; sku: string; barcode: string | null; name: string; category_name: string | null; base_unit: string; tax_code: string; retail_price_cents: string; wholesale_price_cents: string | null; reorder_level: string;
  // Not shown in the form, but PUT replaces every field, so they must be echoed back unchanged.
  category_id: string | null; cost_cents?: string; price_includes_tax: boolean; track_stock: boolean; wholesale_min_qty: string | null;
  units: { unit: string; factor: number | string; priceCents: number | string; barcode: string | null }[];
};
type Category = { id: string; name: string };

export function ProductsPage() {
  const [items, setItems] = useState<Product[]>([]);
  const [cats, setCats] = useState<Category[]>([]);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [editing, setEditing] = useState<Product | null>(null);
  const [catId, setCatId] = useState("");
  const [newCat, setNewCat] = useState<string | null>(null);
  const load = (query = q) => {
    api<Product[]>(`/products?limit=200${query ? `&q=${encodeURIComponent(query)}` : ""}`).then(setItems).catch((e: Error) => setMsg(e.message));
    api<Category[]>("/categories").then(setCats).catch(() => {});
  };
  useEffect(() => load(""), []);

  const money = (cents?: string | null) => (cents ? String(Number(cents) / 100) : "");
  function startEdit(p: Product) {
    setEditing(p);
    setCatId(p.category_id ?? "");
    setMsg("");
  }
  function cancelEdit() {
    setEditing(null);
    setCatId("");
  }

  async function addCategory() {
    const name = (newCat ?? "").trim();
    if (!name) return;
    try {
      const cat = await api<Category>("/categories", { method: "POST", body: JSON.stringify({ name }) });
      setCats((c) => [...c, cat]);
      setCatId(cat.id);
      setNewCat(null);
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  async function archive(p: Product) {
    if (!window.confirm(`Archive "${p.name}"? It will no longer appear in the till or this list.`)) return;
    try {
      await api(`/products/${p.id}`, { method: "DELETE" });
      if (editing?.id === p.id) cancelEdit();
      setMsg("Product archived");
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    const costCents = f.cost ? toCents(f.cost) : 0;
    const fields = {
      sku: f.sku, name: f.name, barcode: f.barcode || undefined, categoryId: f.categoryId || undefined, taxCode: f.taxCode,
      retailPriceCents: toCents(f.retail || "0"), wholesalePriceCents: f.wholesale ? toCents(f.wholesale) : undefined,
      costCents, reorderLevel: Number(f.reorder || 0),
    };
    try {
      if (editing) {
        await api(`/products/${editing.id}`, {
          method: "PUT",
          body: JSON.stringify({
            ...fields,
            baseUnit: editing.base_unit, priceIncludesTax: editing.price_includes_tax, trackStock: editing.track_stock,
            wholesaleMinQty: editing.wholesale_min_qty ? Number(editing.wholesale_min_qty) : undefined,
            units: editing.units.map((u) => ({ unit: u.unit, factor: Number(u.factor), priceCents: Number(u.priceCents), barcode: u.barcode ?? undefined })),
          }),
        });
        cancelEdit();
        setMsg("Product updated");
      } else {
        const created = await api<{ id: string }>("/products", { method: "POST", body: JSON.stringify(fields) });
        const qty = Number(f.opening || 0);
        form.reset();
        setCatId("");
        setMsg("Product added");
        if (qty > 0) {
          // The product already exists at this point, so a stock failure must not read as "nothing saved".
          try {
            await api("/stock/opening", { method: "POST", body: JSON.stringify({ lines: [{ productId: created.id, quantity: qty, unitCostCents: costCents }] }) });
          } catch (err) {
            setMsg(`Product added, but stock wasn't recorded: ${(err as Error).message}`);
          }
        }
      }
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  async function importCsv(file: File) {
    try {
      const res = await fetch("/v1/products/import", { method: "POST", headers: { "content-type": "text/csv", authorization: `Bearer ${JSON.parse(localStorage.getItem("kpos.session") ?? "{}").accessToken}` }, body: await file.text() });
      const out = (await res.json()) as { imported: number; errors?: { row: number; error: string }[]; error?: string };
      setMsg(out.errors?.length ? `Nothing imported. Fix: ${out.errors.slice(0, 5).map((x) => `row ${x.row}: ${x.error}`).join(" | ")}` : out.error ?? `Imported ${out.imported} products`);
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  }

  return (
    <div className="grid gap-6 xl:grid-cols-3">
      <section className="rounded-xl border border-line bg-card p-5 xl:col-span-2">
        <div className="mb-4 flex flex-wrap items-center gap-3">
          <h2 className="font-display text-lg font-bold">Products</h2>
          <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && load()} placeholder="Search name, SKU or scan barcode" className="input max-w-xs" />
          <label className="btn-primary cursor-pointer">Import CSV<input type="file" accept=".csv,text/csv" hidden onChange={(e) => e.target.files?.[0] && importCsv(e.target.files[0])} /></label>
        </div>
        {msg && <p className="mb-3 rounded-lg bg-surface p-3 text-sm">{msg}</p>}
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-muted"><tr><th className="py-2">Name</th><th>SKU</th><th>Category</th><th>Tax</th><th className="text-right">Retail</th><th className="text-right">Wholesale</th><th className="text-right">Actions</th></tr></thead>
            <tbody>{items.map((p) => (
              <tr key={p.id} className="border-t border-line">
                <td className="py-3 font-medium">{p.name}</td><td className="text-muted">{p.sku}</td><td>{p.category_name ?? "—"}</td><td>{p.tax_code}</td>
                <td className="num text-right">{formatKes(Number(p.retail_price_cents))}</td>
                <td className="num text-right">{p.wholesale_price_cents ? formatKes(Number(p.wholesale_price_cents)) : "—"}</td>
                <td className="space-x-3 whitespace-nowrap text-right">
                  <button onClick={() => startEdit(p)} className="text-xs font-semibold text-primary hover:underline">Edit</button>
                  <button onClick={() => archive(p)} className="text-xs font-semibold text-critical hover:underline">Archive</button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <p className="mt-4 text-xs text-muted">CSV columns: sku, name, category, barcode, unit, tax_code (A exempt, B 16%, C zero-rated, D non-VAT, E 8%), retail_price, wholesale_price, wholesale_min_qty, cost, reorder_level. Prices in KES.</p>
      </section>
      <form key={editing?.id ?? "new"} onSubmit={save} className="space-y-3 rounded-xl border border-line bg-card p-5">
        <h2 className="font-display text-lg font-bold">{editing ? "Edit product" : "Add product"}</h2>
        <input name="name" placeholder="Name" required defaultValue={editing?.name} className="input" />
        <div className="grid grid-cols-2 gap-3"><input name="sku" placeholder="SKU" required defaultValue={editing?.sku} className="input" /><input name="barcode" placeholder="Barcode" defaultValue={editing?.barcode ?? ""} className="input" /></div>
        <select name="categoryId" value={catId} onChange={(e) => setCatId(e.target.value)} className="input"><option value="">No category</option>{cats.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        {newCat === null ? (
          <button type="button" onClick={() => setNewCat("")} className="text-xs font-semibold text-primary hover:underline">+ New category</button>
        ) : (
          <div className="flex gap-2">
            <input value={newCat} onChange={(e) => setNewCat(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void addCategory(); } }} placeholder="Category name" autoFocus className="input" />
            <button type="button" onClick={() => void addCategory()} className="btn-primary px-4">Add</button>
            <button type="button" onClick={() => setNewCat(null)} className="text-xs text-muted hover:underline">Cancel</button>
          </div>
        )}
        <select name="taxCode" className="input" defaultValue={editing?.tax_code ?? "B"}><option value="B">VAT 16%</option><option value="A">Exempt</option><option value="C">Zero-rated</option><option value="E">VAT 8%</option><option value="D">Non-VAT</option></select>
        <div className="grid grid-cols-2 gap-3"><input name="retail" placeholder="Retail KES" required inputMode="decimal" defaultValue={money(editing?.retail_price_cents)} className="input" /><input name="wholesale" placeholder="Wholesale KES" inputMode="decimal" defaultValue={money(editing?.wholesale_price_cents)} className="input" /></div>
        <div className="grid grid-cols-2 gap-3"><input name="cost" placeholder="Cost KES" inputMode="decimal" defaultValue={money(editing?.cost_cents)} className="input" /><input name="reorder" placeholder="Reorder level" inputMode="numeric" defaultValue={editing ? editing.reorder_level : ""} className="input" /></div>
        {!editing && <input name="opening" placeholder="Opening stock (optional)" inputMode="decimal" className="input" />}
        <button className="btn-primary w-full">{editing ? "Update product" : "Save product"}</button>
        {editing && <button type="button" onClick={cancelEdit} className="w-full rounded-lg border border-line px-4 py-2 text-sm font-semibold hover:bg-surface">Cancel</button>}
      </form>
    </div>
  );
}
