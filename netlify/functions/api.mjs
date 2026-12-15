import { getStore } from "@netlify/blobs";
import { createHash } from "node:crypto";

// Casual access code, stored as a salted hash. Keeps casual visitors out.
const CODE_HASH = "87a0366cc3b4b1e054f4c86575885fb1643c4562c548e502abd21e35ee24cce6";
const MAX_TRIES = 10;
const LOCK_MS = 24 * 60 * 60 * 1000;

const sha = (s) => createHash("sha256").update(s).digest("hex");
const json = (o, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const mkey = (v) => str(v, 40).replace(/[^a-zA-Z0-9_-]/g, "") || "general";
const str = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n);

function cleanPlayer(p) {
  p = p || {};
  return { name: str(p.name, 40), hand: p.hand === "L" ? "L" : "R" };
}
function cleanMatch(m) {
  const id = str(m.id, 40).replace(/[^a-zA-Z0-9_-]/g, "");
  if (!id) return null;
  const out = {
    id,
    left: cleanPlayer(m.left),
    right: cleanPlayer(m.right),
    text: String(m.text == null ? (Array.isArray(m.notes) ? m.notes.join("\n") : "") : m.text).replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, 1500),
    court: null,
    updatedAt: Date.now(),
  };
  if (m.court && typeof m.court === "object") {
    const s = JSON.stringify(m.court);
    if (s.length <= 6000) out.court = JSON.parse(s);
  }
  return out;
}

export function makeHandler(getStoreFn) {
  return async (req) => {
    if (req.method !== "POST") return json({ ok: false, error: "post only" }, 405);
    let body;
    try { body = await req.json(); } catch (e) { return json({ ok: false, error: "bad request" }, 400); }
    const store = getStoreFn();
    const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
    const tkey = "tries/" + sha(ip).slice(0, 24);
    const now = Date.now();
    let t = (await store.get(tkey, { type: "json" })) || { n: 0, until: 0 };
    if (t.until && t.until <= now) t = { n: 0, until: 0 };
    if (t.until > now) {
      return json({ ok: false, locked: true, left: 0, minutes: Math.ceil((t.until - now) / 60000) });
    }
    const code = str(body.code, 12);
    if (sha("pbcards:" + code) !== CODE_HASH) {
      t.n += 1;
      if (t.n >= MAX_TRIES) t.until = now + LOCK_MS;
      await store.setJSON(tkey, t);
      return json({ ok: false, left: Math.max(0, MAX_TRIES - t.n), locked: t.n >= MAX_TRIES, minutes: t.n >= MAX_TRIES ? 1440 : 0 });
    }
    if (t.n) await store.setJSON(tkey, { n: 0, until: 0 });

    const op = body.op;
    if (op === "check") return json({ ok: true });
    if (op === "list") {
      const { blobs } = await store.list({ prefix: "m/" });
      const items = (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean);
      items.sort((a, b) => (a.createdAt || a.updatedAt) - (b.createdAt || b.updatedAt));
      return json({ ok: true, matches: items });
    }
    if (op === "save") {
      const m = cleanMatch(body.match || {});
      if (!m) return json({ ok: false, error: "bad match" }, 400);
      const old = await store.get("m/" + m.id, { type: "json" });
      m.createdAt = (old && old.createdAt) || now;
      await store.setJSON("m/" + m.id, m);
      return json({ ok: true, match: m });
    }
    if (op === "getnotes") {
      const n = await store.get("notes", { type: "json" });
      return json({ ok: true, text: (n && n.text) || "" });
    }
    if (op === "setnotes") {
      const text = String(body.text == null ? "" : body.text).replace(/\r/g, "").replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").trim().slice(0, 2000);
      await store.setJSON("notes", { text, updatedAt: now });
      return json({ ok: true });
    }
    if (op === "delete") {
      const id = str(body.id, 40).replace(/[^a-zA-Z0-9_-]/g, "");
      if (id) {
        await store.delete("m/" + id);
        const { blobs } = await store.list({ prefix: "c/" + id + "/" });
        await Promise.all(blobs.map((b) => store.delete(b.key)));
      }
      return json({ ok: true });
    }
    if (op === "listcards") {
      const mk = mkey(body.match);
      const { blobs } = await store.list({ prefix: "c/" + mk + "/" });
      const items = (await Promise.all(blobs.map((b) => store.get(b.key, { type: "json" })))).filter(Boolean);
      items.sort((x, y) => (x.ts || 0) - (y.ts || 0));
      return json({ ok: true, cards: items });
    }
    if (op === "savecard") {
      const c = body.card || {};
      const id = str(c.id, 40).replace(/[^a-zA-Z0-9_-]/g, "");
      const img = String(c.img || "");
      if (!id || !/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(img) || img.length > 200000) return json({ ok: false, error: "bad card" }, 400);
      const type = ["serve","return","kitchen","third","attack"].includes(c.type) ? c.type : "serve";
      const mk = mkey(c.match);
      const card = { id, match: mk === "general" ? "" : mk, type, name: str(c.name, 60) || "Card", img, ts: now };
      await store.setJSON("c/" + mk + "/" + id, card);
      return json({ ok: true, card });
    }
    if (op === "deletecard") {
      const id = str(body.id, 40).replace(/[^a-zA-Z0-9_-]/g, "");
      if (id) await store.delete("c/" + mkey(body.match) + "/" + id);
      return json({ ok: true });
    }
    return json({ ok: false, error: "unknown op" }, 400);
  };
}

const handler = makeHandler(() => getStore({ name: "pb-matches", consistency: "strong" }));
export default async (req, ctx) => handler(req, ctx);
