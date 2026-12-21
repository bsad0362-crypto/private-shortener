const RESERVED = new Set(["api", "favicon.ico", "index.html", "worker.js", "wrangler.toml", "schema.sql"]);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}

function isValidUrl(value) {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !["localhost", "127.0.0.1", "::1"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

function makeCode(length = 7) {
  const chars = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, b => chars[b % chars.length]).join("");
}

function authorized(request, env) {
  const token = request.headers.get("Authorization") || "";
  return !!env.ADMIN_TOKEN &&
    token === `Bearer ${env.ADMIN_TOKEN}`;
}

async function handleApi(request, env) {
  if (!authorized(request, env)) {
    return json({ error: "Unauthorized" }, 401);
  }

  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const code = parts[2];

  if (request.method === "GET" && parts.length === 2) {
    const result = await env.DB.prepare(
      "SELECT code, destination, link_type, clicks, created_at, updated_at FROM links ORDER BY created_at DESC"
    ).all();
    return json(result.results || []);
  }

  if (request.method === "POST" && parts.length === 2) {
    const body = await request.json();
    const destination = String(body.destination || "").trim();
    const linkType = String(body.link_type || "simple");
    const allowedTypes = ["simple", "google", "microsoft", "yandex"];

    if (!isValidUrl(destination)) {
      return json({ error: "Please enter a valid HTTP or HTTPS URL." }, 400);
    }
    if (!allowedTypes.includes(linkType)) {
      return json({ error: "Invalid link type." }, 400);
    }

    let newCode = String(body.alias || "").trim();
    if (newCode) {
      if (!/^[a-zA-Z0-9_-]{3,30}$/.test(newCode) ||
          RESERVED.has(newCode.toLowerCase())) {
        return json({ error: "Alias must be 3-30 letters, numbers, _ or -." }, 400);
      }
    } else {
      newCode = makeCode();
    }

    try {
      await env.DB.prepare(
        "INSERT INTO links (code, destination, link_type, clicks, created_at, updated_at) VALUES (?, ?, ?, 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
      ).bind(newCode, destination, linkType).run();
    } catch {
      return json({ error: "This alias may already be in use. Try another." }, 409);
    }

    return json({ code: newCode, destination, link_type: linkType }, 201);
  }

  if (parts.length === 3 && code) {
    if (request.method === "PATCH") {
      const body = await request.json();
      const destination = String(body.destination || "").trim();

      if (!isValidUrl(destination)) {
        return json({ error: "Please enter a valid HTTP or HTTPS URL." }, 400);
      }

      const result = await env.DB.prepare(
        "UPDATE links SET destination = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?"
      ).bind(destination, code).run();

      if (!result.meta.changes) return json({ error: "Link not found." }, 404);
      return json({ success: true, code, destination });
    }

    if (request.method === "DELETE") {
      const result = await env.DB.prepare(
        "DELETE FROM links WHERE code = ?"
      ).bind(code).run();

      if (!result.meta.changes) return json({ error: "Link not found." }, 404);
      return json({ success: true });
    }
  }

  return json({ error: "Not found." }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    try {
      if (url.pathname.startsWith("/api/")) {
        return await handleApi(request, env);
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405 });
      }

      // Root page ya index.html: admin panel dikhao
      if (url.pathname === "/" || url.pathname === "/index.html") {
        return await env.ASSETS.fetch(request);
      }

      const code = decodeURIComponent(url.pathname.slice(1));

      if (!code || code.includes("/") || RESERVED.has(code.toLowerCase())) {
        return new Response("Not found", { status: 404 });
      }

      const link = await env.DB.prepare(
        "SELECT destination FROM links WHERE code = ?"
      ).bind(code).first();

      if (!link) return new Response("Short link not found", { status: 404 });

      // Count clicks separately so analytics failure doesn't block redirect.
      ctx.waitUntil(
        env.DB.prepare(
          "UPDATE links SET clicks = clicks + 1 WHERE code = ?"
        ).bind(code).run().catch(() => {})
      );

      return Response.redirect(link.destination, 302);
    } catch {
      return new Response("Service temporarily unavailable", { status: 503 });
    }
  }
};
