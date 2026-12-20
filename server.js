"use strict";

/**
 * سرور جدا برای کیت HTML کارگاه: آپلود کارگر در uploads/{تاریخ}
 * و صفحه ادمین با یوزر admin برای دیدن/دانلود/حذف فایل و ZIP هر روز.
 * به سرور اصلی شرکت وصل نمی‌شود.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 10000);
const DROP_KEY = String(process.env.DROP_KEY || "").trim();
const ADMIN_USER = "admin";
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || "").trim();
const ROOT = process.cwd();
const INDEX = path.join(ROOT, "index.html");
const ADMIN_HTML = path.join(ROOT, "admin.html");
const DROP_DIR = path.resolve(process.env.DROP_DIR || path.join(ROOT, "uploads"));
const MAX_JSON = 2_000_000;
const MAX_HTML = 8_000_000;
const SESSION_MS = 12 * 60 * 60 * 1000;
const sessions = new Map();

function todayStamp() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/** تاریخ شمسی نام فایل؛ پوشه روز همچنان میلادی می‌ماند */
function jalaliFileStamp(isoDay) {
  const source = isoDay ? new Date(String(isoDay) + "T12:00:00+03:30") : new Date();
  const parts = new Intl.DateTimeFormat("en-u-ca-persian", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(source);
  const map = {};
  for (const part of parts) map[part.type] = part.value;
  return String(map.year) + "-" + String(map.month) + "-" + String(map.day);
}

function sanitize(value) {
  const s = String(value || "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "");
  return s.slice(0, 40) || "x";
}

/** کارگران داخل کاتالوگ index.html */
function catalogWorkers() {
  if (!fs.existsSync(INDEX)) return [];
  const html = fs.readFileSync(INDEX, "utf8");
  const marker = "window.__WELDING_OFFLINE_CATALOG__";
  const at = html.indexOf(marker);
  if (at < 0) return [];
  const eq = html.indexOf("=", at);
  const start = html.indexOf("{", eq);
  if (start < 0) return [];
  let depth = 0;
  let end = -1;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return [];
  try {
    const catalog = JSON.parse(html.slice(start, end + 1));
    return Array.isArray(catalog && catalog.workers) ? catalog.workers : [];
  } catch (err) {
    console.error("catalog parse failed", err);
    return [];
  }
}

function workerCode(worker) {
  return sanitize((worker && (worker.personnelNumber || worker.code)) || "");
}

/** کسانی که برای آن تاریخ فایل نفرستاده‌اند */
function missingWorkers(day) {
  const submitted = new Set();
  for (const row of listDrops()) {
    if (row.day !== day) continue;
    const code = sanitize(row.personnelCode || personnelFromName(row.name));
    if (code && code !== "x") submitted.add(code);
  }
  const workers = catalogWorkers();
  const missing = [];
  workers.forEach((worker, idx) => {
    const code = workerCode(worker);
    if (!code || code === "x" || submitted.has(code)) return;
    missing.push({
      row: idx + 1,
      fullName: String((worker && worker.fullName) || "").trim(),
      personnelCode: code,
    });
  });
  return {
    day,
    total: workers.length,
    submitted: submitted.size,
    missing,
  };
}

function cors(req, res) {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Accept,X-Drop-Key,X-Shop-Floor-Area");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Max-Age", "600");
}

function send(res, status, body, type, extra) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    "Content-Type": type || "text/plain; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    ...(extra || {}),
  });
  res.end(buf);
}

function sendJson(res, status, obj, extra) {
  send(res, status, JSON.stringify(obj), "application/json; charset=utf-8", extra);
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

function parseCookies(req) {
  const out = {};
  String(req.headers.cookie || "")
    .split(";")
    .forEach((part) => {
      const i = part.indexOf("=");
      if (i < 0) return;
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    });
  return out;
}

function pruneSessions() {
  const now = Date.now();
  for (const [token, exp] of sessions) {
    if (exp <= now) sessions.delete(token);
  }
}

function isAdmin(req) {
  pruneSessions();
  const token = parseCookies(req).sf_admin;
  return Boolean(token && sessions.has(token));
}

function safeJoin(day, name) {
  const folder = path.resolve(DROP_DIR, day);
  const full = path.resolve(folder, name);
  if (!full.startsWith(folder + path.sep) && full !== folder) return null;
  if (!folder.startsWith(DROP_DIR)) return null;
  return { folder, full };
}

function listDays() {
  if (!fs.existsSync(DROP_DIR)) return [];
  return fs
    .readdirSync(DROP_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
    .map((d) => d.name)
    .sort()
    .reverse();
}

function metaPath(day) {
  return path.join(DROP_DIR, day, ".meta.json");
}

function readDayMeta(day) {
  try {
    const raw = fs.readFileSync(metaPath(day), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function clientIp(req) {
  const forwarded = String((req.headers && req.headers["x-forwarded-for"]) || "")
    .split(",")[0]
    .trim();
  const raw = forwarded || (req.socket && req.socket.remoteAddress) || "";
  return String(raw).replace(/^::ffff:/i, "").slice(0, 64);
}

function writeDayMeta(day, fileName, info) {
  const folder = path.join(DROP_DIR, day);
  fs.mkdirSync(folder, { recursive: true });
  const meta = readDayMeta(day);
  meta[fileName] = {
    personnelCode: String((info && info.personnelCode) || ""),
    fullName: String((info && info.fullName) || ""),
    savedAt: String((info && info.savedAt) || new Date().toISOString()),
    ip: String((info && info.ip) || "").slice(0, 64),
  };
  fs.writeFileSync(metaPath(day), JSON.stringify(meta), "utf8");
}

function personnelFromName(name) {
  const m = String(name || "").match(/-([A-Za-z0-9]+)-\d{4}-\d{2}-\d{2}\.(json|html)$/i);
  return m ? m[1] : "";
}

function nameFromJsonFile(full) {
  try {
    const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
    return String((parsed && (parsed.exporterName || parsed.fullName)) || "").trim();
  } catch {
    return "";
  }
}

function siblingJsonName(day, name) {
  const jsonName = String(name || "").replace(/\.html$/i, ".json");
  const full = path.join(DROP_DIR, day, jsonName);
  if (!fs.existsSync(full)) return "";
  return nameFromJsonFile(full);
}

function listDrops() {
  const rows = [];
  for (const day of listDays()) {
    const folder = path.join(DROP_DIR, day);
    const meta = readDayMeta(day);
    for (const name of fs.readdirSync(folder)) {
      if (!/\.(json|html)$/i.test(name) || name.startsWith(".")) continue;
      const full = path.join(folder, name);
      const st = fs.statSync(full);
      const saved = meta[name] || {};
      const personnelCode = String(saved.personnelCode || personnelFromName(name) || "");
      let fullName = String(saved.fullName || "").trim();
      if (!fullName && /\.json$/i.test(name)) fullName = nameFromJsonFile(full);
      if (!fullName && /\.html$/i.test(name)) fullName = siblingJsonName(day, name);
      rows.push({
        day,
        name,
        size: st.size,
        mtime: st.mtime.toISOString(),
        savedAt: String(saved.savedAt || st.mtime.toISOString()),
        personnelCode,
        fullName,
        ip: String(saved.ip || ""),
      });
    }
  }
  return rows;
}

function isDayName(day) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(day || ""));
}

function isDropName(name) {
  const base = String(name || "");
  return !base.startsWith(".") && /\.(json|html)$/i.test(base);
}

function removeEmptyDay(day) {
  const folder = path.join(DROP_DIR, day);
  if (!fs.existsSync(folder)) return;
  const left = fs.readdirSync(folder).filter((name) => name !== ".meta.json");
  if (!left.length) {
    const meta = metaPath(day);
    if (fs.existsSync(meta)) fs.unlinkSync(meta);
    if (!fs.readdirSync(folder).length) fs.rmdirSync(folder);
  }
}

/** حذف یک فایل JSON/HTML داخل پوشه تاریخ */
function deleteDropFile(day, name) {
  const base = path.basename(String(name || ""));
  if (!isDayName(day) || !isDropName(base)) return false;
  const paths = safeJoin(day, base);
  if (!paths || !fs.existsSync(paths.full) || !fs.statSync(paths.full).isFile()) return false;
  fs.unlinkSync(paths.full);
  const meta = readDayMeta(day);
  if (meta[base]) {
    delete meta[base];
    try {
      fs.writeFileSync(metaPath(day), JSON.stringify(meta), "utf8");
    } catch {
      /* meta اختیاری است */
    }
  }
  removeEmptyDay(day);
  return true;
}

function deleteDayDrops(day) {
  if (!isDayName(day)) return 0;
  const folder = path.join(DROP_DIR, day);
  if (!fs.existsSync(folder)) return 0;
  let n = 0;
  for (const name of fs.readdirSync(folder)) {
    if (deleteDropFile(day, name)) n += 1;
  }
  removeEmptyDay(day);
  return n;
}

/** حذف فایل‌های تاریخ‌های قبل از روز داده‌شده */
function deleteDropsBefore(day) {
  if (!isDayName(day)) return { deleted: 0, days: [] };
  const days = listDays().filter((d) => d < day);
  let deleted = 0;
  for (const d of days) deleted += deleteDayDrops(d);
  return { deleted, days };
}

function deleteAllDrops() {
  const days = listDays();
  let deleted = 0;
  for (const d of days) deleted += deleteDayDrops(d);
  return { deleted, days };
}

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { dosTime, dosDate };
}

function zipStore(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const data = file.data;
    const crc = crc32(data);
    const { dosTime, dosDate } = dosDateTime(file.mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localFull = Buffer.concat([local, nameBuf, data]);
    locals.push(localFull);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, nameBuf]));
    offset += localFull.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, end]);
}

function sendDownload(res, data, fileName, type) {
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Disposition": "attachment; filename=\"" + fileName + "\"",
    "Content-Length": data.length,
    "Cache-Control": "no-store",
  });
  res.end(data);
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
  const fileName = area + "-" + personnel + "-" + jalaliFileStamp(day) + "." + kind;
  const paths = safeJoin(day, fileName);
  if (!paths) {
    sendJson(res, 400, { message: "نام فایل نامعتبر است." });
    return;
  }
  fs.mkdirSync(paths.folder, { recursive: true });
  const overwritten = fs.existsSync(paths.full);
  fs.writeFileSync(paths.full, content, "utf8");
  const legacyName = area + "-" + personnel + "-" + day + "." + kind;
  const legacy = safeJoin(day, legacyName);
  if (legacy && legacyName !== fileName && fs.existsSync(legacy.full)) {
    fs.unlinkSync(legacy.full);
  }
  let fullName = String((dto && dto.workerName) || "").trim();
  if (!fullName && kind === "json") {
    try {
      fullName = String((JSON.parse(content) || {}).exporterName || "").trim();
    } catch {
      fullName = "";
    }
  }
  const ip = clientIp(req);
  writeDayMeta(day, fileName, { personnelCode: personnel, fullName, savedAt: new Date().toISOString(), ip });
  console.log(
    "offline-drop saved area=%s personnel=%s kind=%s file=%s overwrite=%s ip=%s",
    area,
    personnel,
    kind,
    fileName,
    overwritten,
    ip
  );
  sendJson(res, 200, { fileName, folder: day, overwritten });
}

async function handleAdminLogin(req, res) {
  if (!ADMIN_PASSWORD) {
    sendJson(res, 500, { message: "ADMIN_PASSWORD روی سرور تنظیم نشده است." });
    return;
  }
  let dto;
  try {
    dto = JSON.parse(await readBody(req, 4000));
  } catch {
    sendJson(res, 400, { message: "بدنه ورود نامعتبر است." });
    return;
  }
  const user = String((dto && dto.username) || "").trim();
  const pass = String((dto && dto.password) || "");
  if (user !== ADMIN_USER || pass !== ADMIN_PASSWORD) {
    console.log("admin login failed user=%s", user);
    sendJson(res, 403, { message: "نام کاربری یا رمز نادرست است." });
    return;
  }
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, Date.now() + SESSION_MS);
  console.log("admin login ok");
  sendJson(res, 200, { ok: true }, {
    "Set-Cookie": "sf_admin=" + token + "; HttpOnly; Path=/; SameSite=Lax; Max-Age=" + Math.floor(SESSION_MS / 1000),
  });
}

function requireAdmin(req, res) {
  if (isAdmin(req)) return true;
  sendJson(res, 401, { message: "ابتدا وارد شوید." });
  return false;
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
    if (req.method === "POST" && url.pathname === "/admin/login") {
      await handleAdminLogin(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/logout") {
      const token = parseCookies(req).sf_admin;
      if (token) sessions.delete(token);
      sendJson(res, 200, { ok: true }, {
        "Set-Cookie": "sf_admin=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0",
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/files") {
      if (!requireAdmin(req, res)) return;
      sendJson(res, 200, { days: listDays(), files: listDrops(), today: todayStamp() });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/missing") {
      if (!requireAdmin(req, res)) return;
      const day = String(url.searchParams.get("day") || todayStamp());
      if (!isDayName(day)) {
        sendJson(res, 400, { message: "تاریخ نامعتبر است." });
        return;
      }
      const result = missingWorkers(day);
      console.log("admin missing list day=%s missing=%s total=%s", day, result.missing.length, result.total);
      sendJson(res, 200, result);
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/file") {
      if (!requireAdmin(req, res)) return;
      const day = String(url.searchParams.get("day") || "");
      const name = path.basename(String(url.searchParams.get("name") || ""));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isDropName(name)) {
        send(res, 400, "مسیر نامعتبر است.");
        return;
      }
      const paths = safeJoin(day, name);
      if (!paths || !fs.existsSync(paths.full)) {
        send(res, 404, "فایل پیدا نشد.");
        return;
      }
      console.log("admin download file day=%s name=%s", day, name);
      sendDownload(
        res,
        fs.readFileSync(paths.full),
        name,
        name.toLowerCase().endsWith(".json") ? "application/json; charset=utf-8" : "text/html; charset=utf-8"
      );
      return;
    }
    if (req.method === "POST" && url.pathname === "/admin/api/delete") {
      if (!requireAdmin(req, res)) return;
      let dto;
      try {
        dto = JSON.parse(await readBody(req, 200_000));
      } catch {
        sendJson(res, 400, { message: "بدنه حذف نامعتبر است." });
        return;
      }
      const mode = String((dto && dto.mode) || "").trim();
      if (mode === "selected") {
        const items = Array.isArray(dto && dto.items) ? dto.items : [];
        if (!items.length) {
          sendJson(res, 400, { message: "حداقل یک فایل را انتخاب کنید." });
          return;
        }
        let deleted = 0;
        for (const item of items) {
          if (deleteDropFile(String((item && item.day) || ""), String((item && item.name) || ""))) deleted += 1;
        }
        console.log("admin delete selected count=%s", deleted);
        sendJson(res, 200, { ok: true, deleted, days: listDays(), files: listDrops() });
        return;
      }
      if (mode === "all") {
        const result = deleteAllDrops();
        console.log("admin delete all count=%s days=%s", result.deleted, result.days.length);
        sendJson(res, 200, { ok: true, deleted: result.deleted, days: listDays(), files: listDrops() });
        return;
      }
      if (mode === "before") {
        const day = String((dto && dto.day) || "");
        if (!isDayName(day)) {
          sendJson(res, 400, { message: "تاریخ نامعتبر است." });
          return;
        }
        const result = deleteDropsBefore(day);
        console.log("admin delete before day=%s count=%s folders=%s", day, result.deleted, result.days.length);
        sendJson(res, 200, { ok: true, deleted: result.deleted, days: listDays(), files: listDrops() });
        return;
      }
      sendJson(res, 400, { message: "نوع حذف نامعتبر است." });
      return;
    }
    if (req.method === "GET" && url.pathname === "/admin/api/zip") {
      if (!requireAdmin(req, res)) return;
      const day = String(url.searchParams.get("day") || "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
        send(res, 400, "تاریخ نامعتبر است.");
        return;
      }
      const folder = path.join(DROP_DIR, day);
      if (!fs.existsSync(folder)) {
        send(res, 404, "پوشه این تاریخ نیست.");
        return;
      }
      const files = fs
        .readdirSync(folder)
        .filter((name) => isDropName(name))
        .map((name) => {
          const full = path.join(folder, name);
          const st = fs.statSync(full);
          return { name: day + "/" + name, data: fs.readFileSync(full), mtime: st.mtime };
        });
      console.log("admin download zip day=%s count=%s", day, files.length);
      sendDownload(res, zipStore(files), "uploads-" + jalaliFileStamp(day) + ".zip", "application/zip");
      return;
    }
    if (req.method === "GET" && (url.pathname === "/admin" || url.pathname === "/admin.html" || url.pathname === "/inbox")) {
      if (!fs.existsSync(ADMIN_HTML)) {
        send(res, 404, "admin.html کنار server.js بگذارید.");
        return;
      }
      send(res, 200, fs.readFileSync(ADMIN_HTML), "text/html; charset=utf-8");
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
