import { formatKes } from "@kpos/shared";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { api } from "../api";
import { Card, useLoad } from "./ui";

type Summary = { sales: { count: number; total_cents: string }; returns: { total_cents: string }; gross_profit_cents: string; expenses_cents: string; net_profit_cents: string;
  received: { method: string; amount_cents: string }[]; receivable_cents: string; overdue_cents: string; low_stock: number };

const nairobiDay = (offsetDays = 0) => new Date(Date.now() + 3 * 3600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
/** The same figures the Reports page shows: sales net of returns, every payment method, profit after expenses. */
const figures = (s: Summary | null) => s && {
  sales: Number(s.sales.total_cents) - Number(s.returns.total_cents),
  received: s.received.reduce((t, m) => t + Number(m.amount_cents), 0),
  expenses: Number(s.expenses_cents),
  profit: Number(s.net_profit_cents),
};
type Alerts = { low_stock: { id: string; sku: string; name: string; on_hand: string; reorder_level: string }[];
  overdue: { id: string; number: number; due_date: string; balance_cents: string; customer_name: string | null; customer_phone: string | null }[];
  pending_adjustments: number; open_shifts: number };

const DISMISS_KEY = "kpos.setupChecklist.dismissed";
const readDismissed = () => { try { return localStorage.getItem(DISMISS_KEY) === "1"; } catch { return false; } };
/** A failed call just means "not done": the checklist is a nudge and must never show errors. */
const check = (path: string, done: (d: any) => boolean) => api<unknown>(path).then(done, () => false);

const ITEMS = [
  { label: "Add products", to: "/products", done: () => check("/products?limit=1", (d) => Array.isArray(d) && d.length > 0) },
  { label: "Add stock", to: "/inventory", done: () => check("/stock", (d) => Array.isArray(d) && d.some((r) => Number(r.on_hand) > 0)) },
  { label: "Add a till login or staff", to: "/team", done: () => check("/users", (d) => Array.isArray(d) && d.length > 1) },
  { label: "Connect M-Pesa", to: "/settings/payments", done: () => check("/settings/payments", (d) => d?.configured === true) },
  { label: "Set up eTIMS", to: "/etims", done: () => check("/settings/etims", (d) => d?.configured === true) },
];

function SetupChecklist() {
  const [dismissed, setDismissed] = useState(readDismissed);
  const [done, setDone] = useState<boolean[] | null>(null);
  useEffect(() => {
    if (dismissed) return;
    let live = true;
    // Only the owner can call these endpoints, so other roles make no requests and see nothing.
    api<{ user?: { role?: string } }>("/me").then((me) => me.user?.role === "OWNER" ? Promise.all(ITEMS.map((i) => i.done())) : null, () => null).then((r) => { if (live) setDone(r); });
    return () => { live = false; };
  }, [dismissed]);
  if (dismissed || !done || done.every(Boolean)) return null;
  const dismiss = () => { try { localStorage.setItem(DISMISS_KEY, "1"); } catch { /* it will show again next visit */ } setDismissed(true); };
  return (
    <Card title="Get set up">
      <ul className="space-y-2">
        {ITEMS.map((i, n) => (
          <li key={i.to}>
            <Link to={i.to} className="flex items-center gap-3 text-sm hover:underline">
              <span aria-hidden className={`flex h-5 w-5 items-center justify-center rounded-full border text-xs ${done[n] ? "border-primary bg-primary text-white" : "border-line"}`}>{done[n] ? "✓" : ""}</span>
              <span className={done[n] ? "text-muted line-through" : ""}>{i.label}</span>
              <span className="sr-only">{done[n] ? "(done)" : "(not done)"}</span>
            </Link>
          </li>
        ))}
      </ul>
      <div className="mt-4 flex gap-4 text-sm">
        <Link to="/setup" className="text-primary">Run setup again</Link>
        <button className="text-muted underline" onClick={dismiss}>Dismiss</button>
      </div>
    </Card>
  );
}

export function Dashboard() {
  const s = useLoad<Summary | null>("/reports/summary", null).data;
  const week = nairobiDay(7);
  const prev = useLoad<Summary | null>(`/reports/summary?from=${week}&to=${week}`, null).data;
  const a = useLoad<Alerts | null>("/reports/alerts", null);
  const kes = (v?: string | number) => (v === undefined ? "—" : formatKes(Number(v)));
  const now = figures(s), then = figures(prev);
  const weekday = new Date(`${week}T12:00:00Z`).toLocaleDateString("en-KE", { weekday: "long" });
  // Against the same weekday last week, which a shop's trade follows more closely than yesterday.
  const change = (k: "sales" | "received" | "expenses" | "profit") => {
    if (!now || !then) return "";
    if (!then[k]) return now[k] ? `vs nothing last ${weekday}` : "";
    const pct = Math.round(((now[k] - then[k]) / Math.abs(then[k])) * 100);
    return `${pct > 0 ? "+" : ""}${pct}% vs last ${weekday}`;
  };
  const tiles = [
    { hint: "Sold today", label: "Sales, less returns. Includes credit sales.", value: kes(now?.sales), note: change("sales"), to: "/sales" },
    { hint: "Money in today", label: "Cash, M-Pesa, card and bank received", value: kes(now?.received), note: change("received"), to: "/reports" },
    { hint: "Spent today", label: "Expenses recorded", value: kes(now?.expenses), note: change("expenses"), to: "/reports" },
    { hint: "Profit today", label: "Gross profit less expenses", value: kes(now?.profit), note: change("profit"), to: "/reports" },
    { hint: "Owed to you", label: s && Number(s.overdue_cents) ? `${kes(s.overdue_cents)} of it overdue` : "Unpaid invoices", value: kes(s?.receivable_cents), note: "", to: "/reminders" },
    { hint: "Low stock", label: "Products at or below reorder level", value: s ? String(s.low_stock) : "—", note: "", to: "/inventory" },
  ];
  return (
    <div className="space-y-6">
      <h1 className="font-display text-2xl font-bold">Overview</h1>
      <SetupChecklist />
      {a.msg && <p className="text-sm text-muted">{a.msg}</p>}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {tiles.map((q) => (
          <Link key={q.hint} to={q.to} className="rounded-xl border border-line bg-card p-5 hover:bg-surface">
            <p className="text-xs uppercase tracking-wide text-muted">{q.hint}</p>
            <p className="num mt-2 font-display text-2xl font-bold">{q.value}</p>
            {q.note && <p className="num mt-1 text-xs font-semibold text-muted">{q.note}</p>}
            <p className="mt-2 text-sm text-muted">{q.label}</p>
          </Link>
        ))}
      </div>
      {a.data && (
        <div className="grid gap-6 xl:grid-cols-2">
          <Card title={`Reorder now (${a.data.low_stock.length})`}>
            {a.data.low_stock.length ? a.data.low_stock.map((p) => (
              <div key={p.id} className="flex justify-between border-t border-line py-2 text-sm"><span>{p.sku} — {p.name}</span><span className="num">{Number(p.on_hand)} / {Number(p.reorder_level)}</span></div>
            )) : <p className="text-sm text-muted">Nothing below its reorder level.</p>}
          </Card>
          <Card title={`Overdue invoices (${a.data.overdue.length})`}>
            {a.data.overdue.length ? a.data.overdue.map((d) => (
              <div key={d.id} className="flex justify-between gap-3 border-t border-line py-2 text-sm">
                <span>INV-{String(d.number).padStart(4, "0")} · {d.customer_name ?? "—"}{d.customer_phone ? ` · ${d.customer_phone}` : ""} · due {d.due_date.slice(0, 10)}</span>
                <span className="num">{kes(d.balance_cents)}</span>
              </div>
            )) : <p className="text-sm text-muted">No overdue invoices.</p>}
          </Card>
          {(a.data.pending_adjustments > 0 || a.data.open_shifts > 0) && (
            <p className="text-sm text-muted xl:col-span-2">
              {a.data.pending_adjustments > 0 && <Link to="/inventory" className="text-primary">{a.data.pending_adjustments} stock adjustment(s) awaiting approval. </Link>}
              {a.data.open_shifts > 0 && <span>{a.data.open_shifts} till shift(s) open.</span>}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
