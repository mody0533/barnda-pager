// Digital pager demo API (Netlify Functions v2 + Netlify Blobs).
// Routes: GET /api/ping · GET/POST /api/orders · GET/POST /api/order?t=TOKEN · GET /api/find?n=NUMBER
//         GET/POST /api/settings · POST /api/reset
import { getStore } from "@netlify/blobs";

const STATUSES = ["preparing", "ready", "collected", "cancelled"];
const TONES = ["chime", "bell", "beep"];
const MAX_ORDERS = 60;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    // x-server-now lets each device correct for its own clock being off.
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-server-now": String(Date.now()) },
  });

const cleanSettings = (s = {}) => ({
  name: String(s.name || "كافيه نخلة").slice(0, 40),
  tone: TONES.includes(s.tone) ? s.tone : "chime",
  phrase: String(s.phrase || "").slice(0, 80),
  color: /^#[0-9a-f]{6}$/i.test(s.color || "") ? s.color : "#f0c568",
  // Small PNG/JPEG/WebP data URL made by the staff page; anything else is dropped.
  logo: /^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(s.logo || "") && s.logo.length < 90000 ? s.logo : "",
});

const FIND_WINDOW = 12 * 60 * 60 * 1000; // an invoice number only matches orders from the last 12 hours

// Invoice numbers: Arabic-Indic digits to 0-9, letters/digits only, max 12.
const cleanNumber = (n) =>
  String(n ?? "")
    .replace(/[\u0660-\u0669]/g, (d) => d.charCodeAt(0) - 0x0660)
    .replace(/[\u06f0-\u06f9]/g, (d) => d.charCodeAt(0) - 0x06f0)
    .replace(/[^0-9a-z]/gi, "")
    .slice(0, 12)
    .toUpperCase();

const cleanToken = (t) => String(t || "").replace(/[^a-z0-9]/gi, "").slice(0, 32);

export default async (req) => {
  const store = getStore({ name: "pager-demo", consistency: "strong" });
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/?/, "").replace(/\/$/, "");

  if (route === "ping") return json({ ok: true });

  const readIndex = async () => (await store.get("index", { type: "json" })) || { seq: 0, tokens: [] };

  if (route === "orders" && req.method === "GET") {
    const index = await readIndex();
    const orders = (await Promise.all(index.tokens.map((t) => store.get("o/" + t, { type: "json" })))).filter(Boolean);
    return json({ orders });
  }

  if (route === "orders" && req.method === "POST") {
    const body = await req.json().catch(() => ({}));
    const index = await readIndex();
    // The cashier can type the invoice number from their own POS; otherwise we number the order.
    let number = cleanNumber(body.number);
    if (!number) {
      index.seq = (index.seq % 999) + 1;
      number = String(index.seq);
    }
    const t = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    const order = { t, number, status: "preparing", createdAt: Date.now(), settings: cleanSettings(body.settings) };
    await store.setJSON("o/" + t, order);
    index.tokens = [t, ...index.tokens];
    const dropped = index.tokens.splice(MAX_ORDERS);
    await store.setJSON("index", index);
    await Promise.all(dropped.map((d) => store.delete("o/" + d)));
    return json(order, 201);
  }

  if (route === "order") {
    const t = cleanToken(url.searchParams.get("t"));
    if (!t) return json({ error: "missing t" }, 400);
    const order = await store.get("o/" + t, { type: "json" });
    if (!order) return json({ error: "not found" }, 404);
    if (req.method === "GET") return json(order);
    if (req.method === "POST") {
      const { status } = await req.json().catch(() => ({}));
      if (!STATUSES.includes(status)) return json({ error: "bad status" }, 400);
      order.status = status;
      order[status + "At"] = Date.now();
      await store.setJSON("o/" + t, order);
      return json(order);
    }
  }

  // Fixed counter QR: the customer types the number on their invoice and we find today's open order with it.
  if (route === "find" && req.method === "GET") {
    const n = cleanNumber(url.searchParams.get("n"));
    if (!n) return json({ error: "missing n" }, 400);
    const index = await readIndex();
    for (const t of index.tokens) {
      const o = await store.get("o/" + t, { type: "json" });
      if (!o || String(o.number) !== n) continue;
      if (Date.now() - o.createdAt > FIND_WINDOW) break; // tokens are newest first
      if (o.status === "preparing" || o.status === "ready") return json({ t: o.t, number: o.number });
    }
    return json({ error: "not found" }, 404);
  }

  // Café branding for the fixed-QR page (it has no order yet to read it from).
  if (route === "settings") {
    if (req.method === "GET") return json((await store.get("settings", { type: "json" })) || cleanSettings());
    if (req.method === "POST") {
      const s = cleanSettings(await req.json().catch(() => ({})));
      await store.setJSON("settings", s);
      return json(s);
    }
  }

  if (route === "reset" && req.method === "POST") {
    const { blobs } = await store.list();
    await Promise.all(blobs.filter((b) => b.key !== "settings").map((b) => store.delete(b.key)));
    return json({ ok: true });
  }

  return json({ error: "not found" }, 404);
};

export const config = { path: "/api/*" };
