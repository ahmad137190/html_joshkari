"use strict";

/**
 * سرور کوچک Render: HTML کیت آفلاین را نشان می‌دهد و فایل JSON/HTML کارگر را
 * در پوشه تاریخ امروز ذخیره می‌کند. فایل استاتیک به‌تنهایی آپلود را نگه نمی‌دارد.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 10000);
const DROP_KEY = String(process.env.DROP_KEY || "").trim();
const ROOT = process.cwd();
const INDEX = path.join(ROOT, "index.html");
const DROP_DIR = path.resolve(process.env.DROP_DIR || path.join(ROOT, "uploads"));
const MAX_JSON = 2_000_000;
const MAX_HTML = 8_000_000;

function todayStamp() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function sanitize(value) {
  const s = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "");
  return s.slice(0, 40) || "x";
}

function cors(req, res) {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Accept,X-Drop-Key,X-Shop-Floor-Area");
  res.setHeader("Access-Control-Max-Age", "600");
}

function send(res, status, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    "Content-Type": type || "text/plain; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
  });
  res.end(buf);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), "application/json; charset=utf-8");
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("too-large"), { code: "too-large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function keyOk(req, url) {
  if (!DROP_KEY) return false;
  const header = String(req.headers["x-drop-key"] || "").trim();
  const query = String(url.searchParams.get("key") || "").trim();
  return header === DROP_KEY || query === DROP_KEY;
}

function safeJoin(day, name) {
  const folder = path.resolve(DROP_DIR, day);
  const full = path.resolve(folder, name);
  if (!full.startsWith(folder + path.sep) && full !== folder) return null;
  if (!folder.startsWith(DROP_DIR)) return null;
  return { folder, full };
}

function listDrops() {
  if (!fs.existsSync(DROP_DIR)) return [];
  const days = fs
    .readdirSync(DROP_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();
  const rows = [];
  for (const day of days) {
    const folder = path.join(DROP_DIR, day);
    for (const name of fs.readdirSync(folder)) {
      if (!/\.(json|html)$/i.test(name)) continue;
      const st = fs.statSync(path.join(folder, name));
      rows.push({ day, name, size: st.size, mtime: st.mtime.toISOString() });
    }
  }
  return rows;
}

function inboxHtml(key) {
  const rows = listDrops();
  const items = rows
    .map((r) => {
      const href =
        "/file?key=" +
        encodeURIComponent(key) +
        "&day=" +
        encodeURIComponent(r.day) +
        "&name=" +
        encodeURIComponent(r.name);
      return (
        "<tr><td>" +
        r.day +
        "</td><td><a href=\"" +
        href +
        "\">" +
        r.name +
        "</a></td><td>" +
        r.size +
        "</td></tr>"
      );
    })
    .join("");
  return (
    "<!DOCTYPE html><html lang=\"fa\" dir=\"rtl\"><head><meta charset=\"utf-8\"/>" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>" +
    "<title>فایل‌های کارگاه</title>" +
    "<style>body{font-family:Tahoma,sans-serif;margin:16px}table{border-collapse:collapse;width:100%}" +
    "td,th{border:1px solid #ccc;padding:8px;text-align:right}a{color:#0b3d2e}</style></head><body>" +
    "<h1>فایل‌های آپلودشده</h1><p>از همین صفحه فایل‌ها را بردارید.</p>" +
    "<table><thead><tr><th>تاریخ</th><th>فایل</th><th>حجم</th></tr></thead><tbody>" +
    (items || "<tr><td colspan=\"3\">فایلی نیست</td></tr>") +
    "</tbody></table></body></html>"
  );
}

async function handleDrop(req, res) {
  if (!DROP_KEY) {
    sendJson(res, 500, { message: "DROP_KEY روی سرور تنظیم نشده است." });
    return;
  }
  if (String(req.headers["x-drop-key"] || "").trim() !== DROP_KEY) {
    sendJson(res, 403, { message: "کلید آپلود نادرست است." });
    return;
  }
  let raw;
  try {
    raw = await readBody(req, MAX_HTML + 2000);
  } catch (err) {
    sendJson(res, err && err.code === "too-large" ? 413 : 400, { message: "حجم فایل بیش از حد مجاز است." });
    return;
  }
  let dto;
  try {
    dto = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { message: "بدنه درخواست JSON نیست." });
    return;
  }
  const personnel = sanitize(dto && dto.personnelCode);
  const kind = String((dto && dto.kind) || "")
    .trim()
    .toLowerCase();
  const content = String((dto && dto.content) || "");
  const area = sanitize((dto && dto.areaKey) || "shop");
  if (personnel === "x") {
    sendJson(res, 400, { message: "کد پرسنلی لازم است." });
    return;
  }
  if (kind !== "json" && kind !== "html") {
    sendJson(res, 400, { message: "نوع فایل باید json یا html باشد." });
    return;
  }
  if (!content.trim()) {
    sendJson(res, 400, { message: "محتوای فایل خالی است." });
    return;
  }
  if (kind === "json" && content.length > MAX_JSON) {
    sendJson(res, 413, { message: "حجم فایل بیش از حد مجاز است." });
    return;
  }
  if (kind === "html" && content.length > MAX_HTML) {
    sendJson(res, 413, { message: "حجم فایل بیش از حد مجاز است." });
    return;
  }
  if (kind === "json") {
    try {
      const parsed = JSON.parse(content);
      const schema = parsed && parsed.schema;
      if (schema !== "welding-offline-v1" && schema !== "welding-offline-v1.0") {
        sendJson(res, 400, { message: "فایل JSON بسته آفلاین نیست." });
        return;
      }
    } catch {
      sendJson(res, 400, { message: "فرمت JSON نامعتبر است." });
      return;
    }
  } else if (content.toLowerCase().indexOf("<html") < 0) {
    sendJson(res, 400, { message: "محتوای HTML نامعتبر است." });
    return;
  }

  const day = todayStamp();
  const fileName = area + "-" + personnel + "-" + day + "." + kind;
  const paths = safeJoin(day, fileName);
  if (!paths) {
    sendJson(res, 400, { message: "نام فایل نامعتبر است." });
    return;
  }
  fs.mkdirSync(paths.folder, { recursive: true });
  const overwritten = fs.existsSync(paths.full);
  fs.writeFileSync(paths.full, content, "utf8");
  console.log(
    "offline-drop saved area=%s personnel=%s kind=%s file=%s overwrite=%s",
    area,
    personnel,
    kind,
    fileName,
    overwritten
  );
  sendJson(res, 200, { fileName, folder: day, overwritten });
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url || "/", "http://localhost");
  try {
    if (req.method === "POST" && url.pathname === "/offline-drop") {
      await handleDrop(req, res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/inbox") {
      if (!keyOk(req, url)) {
        send(res, 403, "کلید نادرست است.");
        return;
      }
      send(res, 200, inboxHtml(String(url.searchParams.get("key") || DROP_KEY)), "text/html; charset=utf-8");
      return;
    }
    if (req.method === "GET" && url.pathname === "/file") {
      if (!keyOk(req, url)) {
        send(res, 403, "کلید نادرست است.");
        return;
      }
      const day = String(url.searchParams.get("day") || "");
      const name = path.basename(String(url.searchParams.get("name") || ""));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/\.(json|html)$/i.test(name)) {
        send(res, 400, "مسیر نامعتبر است.");
        return;
      }
      const paths = safeJoin(day, name);
      if (!paths || !fs.existsSync(paths.full)) {
        send(res, 404, "فایل پیدا نشد.");
        return;
      }
      const data = fs.readFileSync(paths.full);
      res.writeHead(200, {
        "Content-Type": name.toLowerCase().endsWith(".json")
          ? "application/json; charset=utf-8"
          : "text/html; charset=utf-8",
        "Content-Disposition": "attachment; filename=\"" + name + "\"",
        "Content-Length": data.length,
      });
      res.end(data);
      return;
    }
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      if (!fs.existsSync(INDEX)) {
        send(res, 404, "index.html کنار server.js بگذارید.");
        return;
      }
      send(res, 200, fs.readFileSync(INDEX), "text/html; charset=utf-8");
      return;
    }
    send(res, 404, "not found");
  } catch (err) {
    console.error("offline-drop server error", err);
    sendJson(res, 500, { message: "خطای سرور." });
  }
});

fs.mkdirSync(DROP_DIR, { recursive: true });
server.listen(PORT, () => {
  console.log("shop-floor-offline-render listening on", PORT, "dropDir=", DROP_DIR);
});
