// LINK AI — Cloudflare Worker backend
// Bindings needed (set in Cloudflare dashboard):
//   KV namespace  -> variable name: LINKS
//   Secret        -> ADMIN_TOKEN  (this is your dashboard password)

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

// Builds the final redirect target depending on link type.
function buildRedirectUrl(record) {
  const dest = record.destination;
  switch (record.link_type) {
    case "google":
      return "https://translate.google.com/translate?sl=auto&tl=en&u=" + encodeURIComponent(dest);
    case "microsoft":
      return "https://www.bing.com/translator?from=&to=en&text=" + encodeURIComponent(dest);
    case "yandex":
      return "https://translate.yandex.com/translate?url=" + encodeURIComponent(dest) + "&lang=en";
    default:
      return dest;
  }
}

function randomCode(len = 6) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < len; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

// Guarantees the short code is unique before it's ever handed out.
async function uniqueCode(env, preferred) {
  if (preferred) {
    const exists = await env.LINKS.get("link:" + preferred);
    if (exists) throw new Error("That custom alias is already taken.");
    return preferred;
  }
  for (let i = 0; i < 8; i++) {
    const code = randomCode();
    const exists = await env.LINKS.get("link:" + code);
    if (!exists) return code;
  }
  throw new Error("Could not generate a unique code, please try again.");
}

function checkAuth(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.replace("Bearer ", "").trim();
  return Boolean(token) && Boolean(env.ADMIN_TOKEN) && token === env.ADMIN_TOKEN;
}

// Runs in the background via ctx.waitUntil — if this fails, the redirect
// above has ALREADY been sent to the visitor, so counting can never break a link.
async function incrementClicks(env, code) {
  const key = "link:" + code;
  const raw = await env.LINKS.get(key);
  if (!raw) return;
  const record = JSON.parse(raw);
  record.clicks = (record.clicks || 0) + 1;
  await env.LINKS.put(key, JSON.stringify(record));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // ---------- PUBLIC: short link redirect, e.g. GET /DH7643N ----------
    if (request.method === "GET" && path !== "/" && !path.startsWith("/api/")) {
      const code = path.slice(1).split("/")[0];
      const raw = await env.LINKS.get("link:" + code);
      if (!raw) return new Response("Link not found", { status: 404 });

      const record = JSON.parse(raw);
      const dest = buildRedirectUrl(record);

      // Fire-and-forget click counting. Wrapped so a KV hiccup here
      // can NEVER delay or break the redirect itself.
      ctx.waitUntil(incrementClicks(env, code).catch(() => {}));

      return Response.redirect(dest, 302);
    }

    // ---------- ADMIN API: everything under /api/links ----------
    if (path.startsWith("/api/links")) {
      if (!checkAuth(request, env)) {
        return json({ error: "Unauthorized. Check your Admin Token in Settings." }, 401);
      }

      // List all links
      if (request.method === "GET" && path === "/api/links") {
        const list = await env.LINKS.list({ prefix: "link:" });
        const items = [];
        for (const k of list.keys) {
          const raw = await env.LINKS.get(k.name);
          if (raw) items.push(JSON.parse(raw));
        }
        items.sort((a, b) => (b.created || 0) - (a.created || 0));
        return json(items);
      }

      // Create a link
      if (request.method === "POST" && path === "/api/links") {
        let body;
        try { body = await request.json(); } catch { return json({ error: "Invalid request body." }, 400); }

        const destination = (body.destination || "").trim();
        const alias = (body.alias || "").trim();
        const link_type = ["simple", "google", "microsoft", "yandex"].includes(body.link_type)
          ? body.link_type
          : "simple";

        if (!destination) return json({ error: "Destination URL is required." }, 400);

        let code;
        try {
          code = await uniqueCode(env, alias || null);
        } catch (e) {
          return json({ error: e.message }, 400);
        }

        const record = { code, destination, link_type, clicks: 0, created: Date.now() };
        await env.LINKS.put("link:" + code, JSON.stringify(record));
        return json(record);
      }

      // Edit a link — same code, new destination (this is the "edit URL, link stays same" feature)
      const codeMatch = path.match(/^\/api\/links\/([^/]+)$/);
      if (request.method === "PATCH" && codeMatch) {
        const code = decodeURIComponent(codeMatch[1]);
        const raw = await env.LINKS.get("link:" + code);
        if (!raw) return json({ error: "Link not found." }, 404);

        const record = JSON.parse(raw);
        let body;
        try { body = await request.json(); } catch { return json({ error: "Invalid request body." }, 400); }

        if (body.destination !== undefined) record.destination = body.destination.trim();
        if (body.link_type !== undefined) record.link_type = body.link_type;

        await env.LINKS.put("link:" + code, JSON.stringify(record));
        return json(record);
      }

      // Delete a link
      if (request.method === "DELETE" && codeMatch) {
        const code = decodeURIComponent(codeMatch[1]);
        await env.LINKS.delete("link:" + code);
        return json({ success: true });
      }

      return json({ error: "Not found." }, 404);
    }

    return new Response("LINK AI backend is running.", { status: 200 });
  },
};
