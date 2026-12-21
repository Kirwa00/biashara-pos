import { useEffect, useState } from "react";
import { ROLE_LABELS, type Role } from "@kpos/shared";
import { api } from "../api";

type User = { id: string; name: string; email: string | null; username: string | null; role: string; is_active: boolean };
type Branch = { id: string; name: string; code: string };

export function TeamPage() {
  const [users, setUsers] = useState<User[]>([]);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [error, setError] = useState("");
  // Separate messages so each result shows beside the form or action it belongs to.
  const [tillMsg, setTillMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [teamMsg, setTeamMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [branchMsg, setBranchMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [shopCode, setShopCode] = useState("");
  const load = () => {
    api<User[]>("/users").then(setUsers).catch((e: Error) => setError(e.message));
    api<Branch[]>("/branches").then(setBranches).catch(() => {});
    api<{ business: { shop_code: string } }>("/me").then((m) => setShopCode(m.business.shop_code)).catch(() => {});
  };
  useEffect(load, []);

  async function update(u: User, change: { role?: string; isActive?: boolean }) {
    try {
      await api(`/users/${u.id}`, { method: "PATCH", body: JSON.stringify(change) });
      setError("");
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function resetPin(u: User) {
    const pin = prompt(`New 4-digit PIN for ${u.name}. They will be signed out of the till.`);
    if (!pin) return;
    try {
      await api(`/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ pin }) });
      setTeamMsg({ ok: true, text: `PIN changed for ${u.name}. Give it to them directly.` });
    } catch (err) {
      setTeamMsg({ ok: false, text: (err as Error).message });
    }
  }

  async function addTillLogin(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const { branchId, ...rest } = Object.fromEntries(new FormData(form)) as Record<string, string>;
    try {
      await api("/users/till", { method: "POST", body: JSON.stringify({ ...rest, ...(branchId ? { branchId } : {}) }) });
      setTillMsg({ ok: true, text: `Till login created. ${rest.name} signs in at /till-login with shop code ${shopCode}, username ${rest.username!.toLowerCase()} and the PIN you chose.` });
      form.reset();
      load();
    } catch (err) {
      setTillMsg({ ok: false, text: (err as Error).message });
    }
  }

  async function addBranch(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = Object.fromEntries(new FormData(form)) as Record<string, string>;
    try {
      await api("/branches", { method: "POST", body: JSON.stringify({ name: f.name, code: f.code }) });
      form.reset();
      setBranchMsg({ ok: true, text: `Branch ${f.name} added.` });
      load();
    } catch (err) {
      setBranchMsg({ ok: false, text: (err as Error).message });
    }
  }

  async function resetPassword(u: User) {
    const password = prompt(`New password for ${u.name} (10+ characters). They will be signed out of any open session.`);
    if (!password) return;
    try {
      await api(`/users/${u.id}`, { method: "PATCH", body: JSON.stringify({ password }) });
      setTeamMsg({ ok: true, text: `Password changed for ${u.name}. Give it to them directly.` });
    } catch (err) {
      setTeamMsg({ ok: false, text: (err as Error).message });
    }
  }

  async function addUser(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    try {
      await api("/users", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      form.reset();
      setError("");
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <section className="rounded-xl border border-line bg-card p-5 lg:col-span-2">
        <h2 className="mb-4 font-display text-lg font-bold">Team</h2>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead className="text-muted"><tr><th className="py-2">Name</th><th>Signs in with</th><th>Role</th><th className="text-right">Access</th></tr></thead>
          <tbody>{users.map((u) => (
            <tr key={u.id} className={`border-t border-line ${u.is_active ? "" : "opacity-50"}`}>
              <td className="py-3">{u.name}</td><td>{u.username ? <span>Till: <strong>{u.username}</strong></span> : u.email}</td>
              <td>{u.role === "OWNER" || u.username ? ROLE_LABELS[u.role as Role] : (
                <select value={u.role} onChange={(e) => update(u, { role: e.target.value })} className="rounded border border-line bg-white px-2 py-1 text-xs">
                  {(["MANAGER", "ACCOUNTANT", "CASHIER"] as Role[]).map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                </select>
              )}</td>
              <td className="space-x-3 whitespace-nowrap text-right">{u.role !== "OWNER" && <button onClick={() => (u.username ? resetPin(u) : resetPassword(u))} className="text-xs font-semibold text-primary hover:underline">{u.username ? "Reset PIN" : "Reset password"}</button>}{u.role !== "OWNER" && (
                <button onClick={() => update(u, { isActive: !u.is_active })} className={`text-xs font-semibold ${u.is_active ? "text-critical" : "text-primary"} hover:underline`}>
                  {u.is_active ? "Switch off" : "Switch on"}
                </button>
              )}</td>
            </tr>
          ))}</tbody>
        </table></div>
        {teamMsg && <p className={`mt-3 text-sm ${teamMsg.ok ? "text-primary" : "text-critical"}`}>{teamMsg.text}</p>}
        <h3 className="mb-2 mt-6 font-display font-bold">Branches</h3>
        <ul className="text-sm">{branches.map((b) => <li key={b.id}>{b.name} <span className="text-muted">({b.code})</span></li>)}</ul>
        <form onSubmit={addBranch} className="mt-3 flex flex-wrap gap-2">
          <input name="name" placeholder="Branch name" required minLength={2} className="input max-w-[12rem]" />
          <input name="code" placeholder="Code, e.g. WST" required minLength={2} maxLength={12} className="input max-w-[8rem] uppercase" />
          <button className="btn-primary px-4">Add branch</button>
        </form>
        {branchMsg && <p className={`mt-2 text-sm ${branchMsg.ok ? "text-primary" : "text-critical"}`}>{branchMsg.text}</p>}
      </section>
      <div className="space-y-6">
      <form onSubmit={addTillLogin} className="space-y-3 rounded-xl border border-line bg-card p-5">
        <h2 className="font-display text-lg font-bold">Add till login</h2>
        <p className="text-xs text-muted">For tellers: they can sell, make quotations and invoices, and nothing else. They sign in at <strong>/till-login</strong>{shopCode ? <> with your shop code <strong className="num">{shopCode}</strong></> : ""}.</p>
        <input name="name" placeholder="Full name" required className="input" />
        <input name="username" placeholder="Username, e.g. mary" required autoCapitalize="none" autoComplete="off" pattern="[A-Za-z0-9._\-]{3,30}" title="3 to 30 letters or numbers, with no spaces" className="input" />
        <input name="pin" type="password" placeholder="4-digit PIN" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} title="4 digits" required autoComplete="new-password" className="input" />
        {branches.length > 1 && <select name="branchId" className="input"><option value="">Any branch</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>}
        {tillMsg && <p className={`text-sm ${tillMsg.ok ? "text-primary" : "text-critical"}`}>{tillMsg.text}</p>}
        <button className="btn-primary w-full">Create till login</button>
      </form>
      <form onSubmit={addUser} className="space-y-3 rounded-xl border border-line bg-card p-5">
        <h2 className="font-display text-lg font-bold">Add staff</h2>
        <input name="name" placeholder="Full name" required className="input" />
        <input name="email" type="email" placeholder="Email (they sign in with this)" required className="input" />
        <select name="role" className="input"><option value="MANAGER">{ROLE_LABELS.MANAGER}</option><option value="ACCOUNTANT">{ROLE_LABELS.ACCOUNTANT}</option></select>
        <p className="text-xs text-muted"><strong>Accountant:</strong> invoices, payments and reports. <strong>Manager:</strong> also stock, products and approvals. Only the owner manages staff, settings and billing.</p>
        <input name="password" type="password" placeholder="Temporary password (10+ chars)" required className="input" />
        {error && <p className="text-sm text-critical">{error}</p>}
        <button className="btn-primary w-full">Add</button>
      </form>
      </div>
    </div>
  );
}
