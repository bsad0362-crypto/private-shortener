// LINK AI — all-in-one Cloudflare Worker
// Serves the dashboard AND the API AND the short-link redirects, all from one domain.
//
// Bindings needed (Cloudflare dashboard -> your Worker -> Settings -> Variables):
//   KV namespace  -> variable name: LINKS
//   Secret        -> ADMIN_TOKEN   (this is your dashboard password)
//
// Then: Settings -> Domains & Routes -> Add Custom Domain -> link-hub.online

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

// Runs AFTER the redirect response has already been sent (ctx.waitUntil).
// If KV has a hiccup here, it can NEVER delay or break the actual redirect.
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

    // ---------- Dashboard: serve it at the root of the domain ----------
    if (request.method === "GET" && path === "/") {
      return new Response(DASHBOARD_HTML, {
        headers: { "Content-Type": "text/html;charset=UTF-8" },
      });
    }

    // ---------- Admin API: everything under /api/links ----------
    if (path.startsWith("/api/links")) {
      if (!checkAuth(request, env)) {
        return json({ error: "Unauthorized. Check your password." }, 401);
      }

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

      const codeMatch = path.match(/^\/api\/links\/([^/]+)$/);

      // Edit -- same code, new destination. This is the "edit URL, link stays the same" feature.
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

      if (request.method === "DELETE" && codeMatch) {
        const code = decodeURIComponent(codeMatch[1]);
        await env.LINKS.delete("link:" + code);
        return json({ success: true });
      }

      return json({ error: "Not found." }, 404);
    }

    // ---------- Everything else: treat the path as a short code ----------
    if (request.method === "GET") {
      const code = path.slice(1).split("/")[0];
      const raw = await env.LINKS.get("link:" + code);
      if (!raw) return new Response("Link not found", { status: 404 });

      const record = JSON.parse(raw);
      const dest = buildRedirectUrl(record);

      // Fire-and-forget. Even if this fails, the redirect above has already
      // been returned to the visitor -- counting can NEVER break a link.
      ctx.waitUntil(incrementClicks(env, code).catch(() => {}));

      return Response.redirect(dest, 302);
    }

    return new Response("Not found", { status: 404 });
  },
};

// ===================================================================
// Dashboard HTML -- same design Fiaz approved, password-locked,
// talks to this same Worker (no separate Worker URL needed).
// ===================================================================
const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LINK AI | Smart Link Manager</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f6fc;color:#172554;font-family:Arial,sans-serif;padding-bottom:78px}
header{height:86px;background:linear-gradient(110deg,#0755c9,#073c99);color:white;display:flex;align-items:center;justify-content:space-between;padding:0 17px}
header button{background:none;border:0;color:white;font-size:25px}
.logo{text-align:center;font-size:27px;font-weight:900;letter-spacing:1px}
.logo small{display:block;font-size:12px;font-weight:400;letter-spacing:0;margin-top:3px}
main{max-width:620px;margin:auto;padding:13px}
.types{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:13px 0 17px}
.type{height:91px;background:#fff;border:1px solid #e1e7f5;border-radius:13px;color:#18366f;box-shadow:0 3px 10px #10285a0b;padding:9px 2px;cursor:pointer}
.type .ico{font-size:25px;height:34px}
.type b{display:block;font-size:11px;line-height:1.35}
.type.active{background:#eaf3ff;border:2px solid #1674ed;color:#0754c4}
.panel{background:#fff;border:1px solid #e3e8f3;border-radius:15px;padding:16px;margin-bottom:15px;box-shadow:0 3px 12px #142a6809}
h2{font-size:18px;margin:0 0 15px;color:#142d66}
input{width:100%;height:49px;border:1px solid #d9e1ef;border-radius:9px;padding:0 12px;font-size:14px;margin-bottom:11px;outline-color:#1269e8}
.create{width:100%;height:49px;background:#0864df;color:white;border:0;border-radius:9px;font-size:15px;font-weight:bold}
.sectionhead{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
.sectionhead h2{margin:0}
.view{border:0;background:#eaf2ff;color:#075ac7;padding:9px 11px;border-radius:20px;font-size:12px;font-weight:bold}
.link{border-bottom:1px solid #e9edf5;padding:13px 0}
.link:last-child{border:0}
.linktop{display:flex;justify-content:space-between;gap:8px;align-items:center}
.linkurl{font-size:13px;font-weight:bold;overflow-wrap:anywhere;color:#164da1}
.typebadge{font-size:10px;background:#e9f2ff;color:#0757bd;border-radius:20px;padding:5px 8px;white-space:nowrap}
.dest{font-size:11px;color:#77839b;overflow-wrap:anywhere;margin:7px 0}
.info{font-size:11px;color:#8791a4;margin-bottom:9px}
.actions{display:flex;gap:7px}
.actions button{border:0;border-radius:7px;padding:8px 13px;background:#e9f1ff;color:#1456a8;font-size:12px;font-weight:bold}
.actions .del{background:#fff0f0;color:#d52b39}
.empty{font-size:13px;color:#7b8498;padding:15px 0}
.bottom{position:fixed;bottom:0;left:0;right:0;height:68px;background:white;border-top:1px solid #e6eaf2;display:grid;grid-template-columns:repeat(4,1fr);z-index:9}
.bottom button{border:0;background:white;color:#78849a;font-size:11px}
.bottom button span{display:block;font-size:21px;margin-bottom:3px}
.bottom button.active{color:#0865df;font-weight:bold}
.hidden{display:none}
.note{font-size:11px;color:#77839a;line-height:1.5}
.stat{background:#edf4ff;border-radius:10px;padding:15px;margin:9px 0;font-size:13px}
.stat strong{display:block;font-size:24px;margin-top:7px;color:#075ac7}
#message{font-size:12px;color:#075ac7;margin-top:10px;overflow-wrap:anywhere}
@media(max-width:360px){.type b{font-size:9px}.type{height:85px}.logo{font-size:23px}}
#lock{position:fixed;inset:0;background:linear-gradient(135deg,#0755c9,#06245c);display:flex;align-items:center;justify-content:center;z-index:999;padding:20px}
#lock .box{background:#fff;border-radius:16px;padding:24px;width:100%;max-width:360px;box-shadow:0 10px 30px rgba(0,0,0,.25)}
#lock h1{font-size:20px;margin:0 0 4px;color:#0b245c;text-align:center}
#lock p.sub{font-size:12px;color:#7b8498;text-align:center;margin:0 0 18px}
#lockError{font-size:12px;color:#d52b39;margin:-6px 0 10px;display:none}
</style>
</head>
<body>

<div id="lock">
  <div class="box">
    <h1>&#128274; LINK AI</h1>
    <p class="sub" id="lockSub">Enter your password to open the dashboard</p>
    <div id="setupFields" class="hidden">
      <input id="setupPass" type="password" placeholder="Create a password">
    </div>
    <div id="loginFields" class="hidden">
      <input id="loginPass" type="password" placeholder="Enter password">
    </div>
    <div id="lockError">Wrong password. Try again.</div>
    <button class="create" id="lockBtn">Unlock</button>
  </div>
</div>

<div id="appRoot" class="hidden">
<header>
<button aria-label="Menu">&#9776;</button>
<div class="logo">&#128279; LINK AI<small>Smart Link Manager</small></div>
<button aria-label="Lock" onclick="lockApp()">&#9099;</button>
</header>

<main>
<section id="dashboard">
<div class="types">
<button class="type active" data-type="simple" onclick="choose(this)"><div class="ico">&#128279;</div><b>Simple<br>Link</b></button>
<button class="type" data-type="google" onclick="choose(this)"><div class="ico">&#127760;</div><b>Google<br>Translate</b></button>
<button class="type" data-type="microsoft" onclick="choose(this)"><div class="ico">&#9635;</div><b>Microsoft<br>Translator</b></button>
<button class="type" data-type="yandex" onclick="choose(this)"><div class="ico">&#128308;</div><b>Yandex<br>Translate</b></button>
</div>

<div class="panel">
<h2>&#10024; Create New Short Link</h2>
<input id="destination" type="url" placeholder="Paste your long URL here">
<input id="alias" placeholder="Custom Alias (optional)">
<button class="create" onclick="createLink()">&#65291; Create Short Link</button>
<div id="message"></div>
</div>

<div class="panel">
<div class="sectionhead">
<h2>&#128279; Your Links</h2>
<button class="view" onclick="loadLinks()">Refresh &#8250;</button>
</div>
<div id="links"><div class="empty">Loading&hellip;</div></div>
</div>
</section>

<section id="analytics" class="hidden">
<div class="panel">
<h2>&#128202; Analytics</h2>
<div class="stat">Total Short Links<strong id="totalLinks">0</strong></div>
<div class="stat">Total Clicks<strong id="totalClicks">0</strong></div>
</div>
</section>

<section id="security" class="hidden">
<div class="panel">
<h2>&#128737; Security</h2>
<p>Password-protected. Nobody can open this dashboard or call the API without your password.</p>
<button class="create" onclick="changePassword()">Change Password</button>
<p class="note">Changing it here only updates this browser. You must also update the ADMIN_TOKEN secret in Cloudflare, or the Worker will reject the new password.</p>
</div>
</section>

<section id="settings" class="hidden">
<div class="panel">
<h2>&#9881; Settings</h2>
<p class="note">This dashboard and your links both run from this same domain -- nothing else to configure here.</p>
</div>
</section>
</main>

<nav class="bottom">
<button class="active" onclick="page('dashboard',this)"><span>&#8962;</span>Dashboard</button>
<button onclick="page('analytics',this)"><span>&#9638;</span>Analytics</button>
<button onclick="page('security',this)"><span>&#9671;</span>Security</button>
<button onclick="page('settings',this)"><span>&#9881;</span>Settings</button>
</nav>
</div>

<script>
let selectedType="simple";
const apiBase=""; // same domain -- no separate Worker URL needed
let adminToken="";

const hasSetup = Boolean(localStorage.getItem("link_ai_pass"));
if(hasSetup){
 document.getElementById("loginFields").classList.remove("hidden");
}else{
 document.getElementById("setupFields").classList.remove("hidden");
 document.getElementById("lockSub").textContent="First time setup -- create a password";
}

document.getElementById("lockBtn").addEventListener("click", function(){
 const err=document.getElementById("lockError");
 if(hasSetup){
  const entered=document.getElementById("loginPass").value;
  const saved=localStorage.getItem("link_ai_pass");
  if(entered && entered===saved){ unlockApp(entered); }
  else{ err.style.display="block"; }
 }else{
  const pass=document.getElementById("setupPass").value;
  if(!pass){ err.textContent="Create a password first."; err.style.display="block"; return; }
  localStorage.setItem("link_ai_pass", pass);
  unlockApp(pass);
 }
});

function unlockApp(pass){
 adminToken=pass; // sent as the Bearer token -- must match ADMIN_TOKEN in Cloudflare
 document.getElementById("lock").classList.add("hidden");
 document.getElementById("appRoot").classList.remove("hidden");
 loadLinks();
}
function lockApp(){
 adminToken="";
 document.getElementById("appRoot").classList.add("hidden");
 document.getElementById("lock").classList.remove("hidden");
 document.getElementById("loginPass").value="";
}
function changePassword(){
 const np=prompt("Enter a new password (you must also update ADMIN_TOKEN in Cloudflare to match):");
 if(!np) return;
 localStorage.setItem("link_ai_pass", np);
 adminToken=np;
 alert("Password updated on this device.");
}
function choose(btn){
 selectedType=btn.dataset.type;
 document.querySelectorAll(".type").forEach(x=>x.classList.remove("active"));
 btn.classList.add("active");
}
function page(id,btn){
 document.querySelectorAll("main section").forEach(x=>x.classList.add("hidden"));
 document.getElementById(id).classList.remove("hidden");
 document.querySelectorAll(".bottom button").forEach(x=>x.classList.remove("active"));
 btn.classList.add("active");
 if(id==="analytics")loadStats();
}
async function callApi(path,options={}){
 if(!adminToken)throw Error("Please unlock first.");
 const res=await fetch(apiBase+path,{
  ...options,
  headers:{"Content-Type":"application/json","Authorization":"Bearer "+adminToken,...(options.headers||{})}
 });
 const data=await res.json();
 if(!res.ok)throw Error(data.error||"Request failed");
 return data;
}
async function createLink(){
 const msg=document.getElementById("message");
 try{
  const destination=document.getElementById("destination").value.trim();
  const alias=document.getElementById("alias").value.trim();
  const data=await callApi("/api/links",{method:"POST",body:JSON.stringify({destination,alias,link_type:selectedType})});
  msg.textContent="Created: "+location.origin+"/"+data.code;
  document.getElementById("destination").value="";
  document.getElementById("alias").value="";
  loadLinks();
 }catch(e){msg.textContent=e.message}
}
async function loadLinks(){
 const area=document.getElementById("links");
 try{
  const items=await callApi("/api/links");
  area.replaceChildren();
  if(!items.length){area.textContent="No links created yet.";return}
  items.forEach(item=>{
   const box=document.createElement("div");box.className="link";
   const top=document.createElement("div");top.className="linktop";
   const url=document.createElement("div");url.className="linkurl";url.textContent=location.origin+"/"+item.code;
   const tag=document.createElement("span");tag.className="typebadge";tag.textContent=item.link_type;
   top.append(url,tag);
   const dest=document.createElement("div");dest.className="dest";dest.textContent=item.destination;
   const info=document.createElement("div");info.className="info";info.textContent="Clicks: "+item.clicks;
   const actions=document.createElement("div");actions.className="actions";
   const copy=document.createElement("button");copy.textContent="Copy";
   copy.onclick=()=>navigator.clipboard.writeText(location.origin+"/"+item.code).then(()=>alert("Copied!")).catch(()=>alert("Copy failed"));
   const edit=document.createElement("button");edit.textContent="Edit";edit.onclick=()=>editLink(item.code,item.destination);
   const del=document.createElement("button");del.textContent="Delete";del.className="del";del.onclick=()=>deleteLink(item.code);
   actions.append(copy,edit,del);box.append(top,dest,info,actions);area.append(box);
  });
 }catch(e){area.textContent=e.message}
}
async function editLink(code,old){
 const value=prompt("Enter new destination URL (the short link itself stays the same):",old);
 if(value===null)return;
 try{await callApi("/api/links/"+encodeURIComponent(code),{method:"PATCH",body:JSON.stringify({destination:value.trim()})});alert("Updated!");loadLinks()}
 catch(e){alert(e.message)}
}
async function deleteLink(code){
 if(!confirm("Delete this link?"))return;
 try{await callApi("/api/links/"+encodeURIComponent(code),{method:"DELETE"});loadLinks()}
 catch(e){alert(e.message)}
}
async function loadStats(){
 try{
  const items=await callApi("/api/links");
  document.getElementById("totalLinks").textContent=items.length;
  document.getElementById("totalClicks").textContent=items.reduce((s,x)=>s+Number(x.clicks||0),0);
 }catch(e){document.getElementById("totalLinks").textContent="—";document.getElementById("totalClicks").textContent="—"}
}
</script>
</body>
</html>`;
