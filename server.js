"use strict";
const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const { Server } = require("socket.io");
const { OAuth2Client } = require("google-auth-library");

const PORT = process.env.PORT || 3000;
const TRUST_PROXY = process.env.TRUST_PROXY === "1";          // set behind nginx/Cloudflare
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";   // enables Google sign-in
const REQUIRE_LOGIN = process.env.REQUIRE_LOGIN === "1" && !!GOOGLE_CLIENT_ID;
const googleClient = GOOGLE_CLIENT_ID ? new OAuth2Client(GOOGLE_CLIENT_ID) : null;

const BAN_AFTER = 3;                 // distinct reporters before a ban
const BAN_MS = 24 * 60 * 60 * 1000;  // 24 hours
const REMATCH_COOLDOWN = 20000;      // don't instantly re-pair the same two people
const ANY_AFTER = 10000;             // after 10s, stop requiring shared interests
const LANGS = new Set(["en", "hi", "pa", "es", "fr", "de", "pt", "ar", "ru", "ja", "ko", "zh", "other"]);

const app = express();
if (TRUST_PROXY) app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e5 });

app.use((req, res, next) => {
  res.set("Permissions-Policy", "microphone=(self), camera=()");
  res.set("X-Content-Type-Options", "nosniff");
  next();
});
app.use(express.static(path.join(__dirname, "public")));

app.get("/config", (req, res) => res.json({ googleClientId: GOOGLE_CLIENT_ID, requireLogin: REQUIRE_LOGIN }));

app.get("/ice", (req, res) => {
  const iceServers = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(","),
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL,
    });
  }
  res.json({ iceServers });
});

// ---------- moderation state (in memory; use Redis/DB for production) ----------
const bans = new Map();    // "i:<ip>" or "u:<googleId>" -> expiry
const reports = new Map(); // identity -> Set of reporter identities

const ipOf = (socket) => {
  if (TRUST_PROXY) {
    const xff = socket.handshake.headers["x-forwarded-for"];
    if (xff) return String(xff).split(",")[0].trim();
  }
  return socket.handshake.address;
};
const isBanned = (key) => {
  const until = bans.get(key);
  if (!until) return false;
  if (Date.now() > until) { bans.delete(key); return false; }
  return true;
};

// Every connection: verify the Google token (if any), then check bans.
io.use(async (socket, next) => {
  socket.ip = ipOf(socket);
  socket.uid = null;
  const cred = socket.handshake.auth && socket.handshake.auth.credential;
  if (cred && googleClient) {
    try {
      const ticket = await googleClient.verifyIdToken({ idToken: String(cred), audience: GOOGLE_CLIENT_ID });
      socket.uid = ticket.getPayload().sub;
    } catch {
      return next(new Error("auth-invalid"));
    }
  } else if (REQUIRE_LOGIN) {
    return next(new Error("auth-required"));
  }
  socket.ident = socket.uid ? "u:" + socket.uid : "i:" + socket.ip;
  if (isBanned("i:" + socket.ip) || (socket.uid && isBanned("u:" + socket.uid))) return next(new Error("banned"));
  next();
});

// ---------- preferences ----------
function cleanPrefs(p) {
  p = p && typeof p === "object" ? p : {};
  const seen = new Set();
  const interests = (Array.isArray(p.interests) ? p.interests : [])
    .map((s) => String(s).toLowerCase().trim().slice(0, 24))
    .filter((s) => s && !seen.has(s) && seen.add(s))
    .slice(0, 5);
  return { interests, lang: LANGS.has(p.lang) ? p.lang : "en", langOnly: !!p.langOnly };
}
const langOk = (a, b) =>
  (!a.prefs.langOnly || a.prefs.lang === b.prefs.lang) && (!b.prefs.langOnly || b.prefs.lang === a.prefs.lang);
const sharedInterests = (a, b) => a.prefs.interests.filter((i) => b.prefs.interests.includes(i));

// ---------- matchmaking ----------
const queue = [];
const removeFromQueue = (s) => { const i = queue.indexOf(s); if (i !== -1) queue.splice(i, 1); };
const recently = (a, b) => a.last && a.last.id === b.id && Date.now() - a.last.at < REMATCH_COOLDOWN;

function leavePartner(socket) {
  const p = socket.partner;
  if (!p) return;
  socket.partner = null;
  p.partner = null;
  p.emit("partner-left");
}

// Picks the compatible waiting user with the most shared interests.
// Zero shared interests is fine if either side listed none, or has waited a while.
function tryMatch(socket, enqueue = true) {
  const now = Date.now();
  let best = -1, bestScore = -1;
  queue.forEach((o, i) => {
    if (o === socket || !o.connected || recently(socket, o) || recently(o, socket) || !langOk(socket, o)) return;
    const n = sharedInterests(socket, o).length;
    const open = !socket.prefs.interests.length || !o.prefs.interests.length ||
      now - socket.waitingSince > ANY_AFTER || now - o.waitingSince > ANY_AFTER;
    if (n === 0 && !open) return;
    if (n > bestScore) { best = i; bestScore = n; }
  });

  if (best === -1) {
    if (enqueue) {
      if (!queue.includes(socket)) queue.push(socket);
      socket.emit("waiting");
    }
    return false;
  }

  const other = queue[best];
  const shared = sharedInterests(socket, other);
  removeFromQueue(other);
  removeFromQueue(socket);
  socket.partner = other; other.partner = socket;
  socket.last = { id: other.id, ident: other.ident, ip: other.ip, uid: other.uid, at: now };
  other.last = { id: socket.id, ident: socket.ident, ip: socket.ip, uid: socket.uid, at: now };
  other.emit("matched", { initiator: true, shared });   // the one who waited sends the offer
  socket.emit("matched", { initiator: false, shared });
  return true;
}

// Re-check waiting users so the "anyone after 10s" fallback kicks in.
setInterval(() => {
  for (const s of [...queue]) if (queue.includes(s)) tryMatch(s, false);
}, 3000);

const broadcastOnline = () => io.emit("online", io.engine.clientsCount);

io.on("connection", (socket) => {
  socket.partner = null;
  socket.prefs = cleanPrefs();
  socket.waitingSince = 0;
  socket.findTimes = [];
  socket.reported = new Set();
  broadcastOnline();

  socket.on("find", (prefs) => {
    const now = Date.now();
    socket.findTimes = socket.findTimes.filter((t) => now - t < 60000);
    if (socket.findTimes.length >= 20) return socket.emit("rate-limited");
    socket.findTimes.push(now);
    socket.prefs = cleanPrefs(prefs);
    socket.waitingSince = now;
    leavePartner(socket);
    removeFromQueue(socket);
    tryMatch(socket);
  });

  socket.on("stop", () => {
    leavePartner(socket);
    removeFromQueue(socket);
    socket.emit("idle");
  });

  // Relay WebRTC offer/answer/ICE only to the current partner.
  socket.on("signal", (msg) => {
    if (!socket.partner || !msg || typeof msg !== "object") return;
    const out = {};
    if (msg.description && typeof msg.description === "object") out.description = msg.description;
    if (msg.candidate && typeof msg.candidate === "object") out.candidate = msg.candidate;
    socket.partner.emit("signal", out);
  });

  socket.on("report", (reason) => {
    const target = socket.partner
      ? { id: socket.partner.id, ident: socket.partner.ident, ip: socket.partner.ip, uid: socket.partner.uid }
      : socket.last;
    if (!target || socket.reported.has(target.id)) return;
    socket.reported.add(target.id);
    const set = reports.get(target.ident) || new Set();
    set.add(socket.ident);
    reports.set(target.ident, set);
    fs.appendFile(
      path.join(__dirname, "reports.log"),
      JSON.stringify({ at: new Date().toISOString(), reported: target.ident, by: socket.ident, reason: String(reason || "").slice(0, 200) }) + "\n",
      () => {}
    );
    if (set.size >= BAN_AFTER) {
      const until = Date.now() + BAN_MS;
      bans.set("i:" + target.ip, until);
      if (target.uid) bans.set("u:" + target.uid, until);
      reports.delete(target.ident);
      for (const s of io.sockets.sockets.values()) {
        if (s.ip === target.ip || (target.uid && s.uid === target.uid)) s.disconnect(true);
      }
    }
  });

  socket.on("disconnect", () => {
    leavePartner(socket);
    removeFromQueue(socket);
    broadcastOnline();
  });
});

server.listen(PORT, () => console.log(`Crossline running on http://localhost:${PORT}`));
