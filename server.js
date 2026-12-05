require("dotenv").config();

const path = require("path");
const crypto = require("crypto");
const http = require("http");
const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET || JWT_SECRET.length < 24) {
  console.error("Set JWT_SECRET in .env to a random secret of at least 24 characters.");
  process.exit(1);
}

const db = new Database(path.join(__dirname, "nexchat.sqlite"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_id INTEGER NOT NULL REFERENCES users(id),
    recipient_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_messages_pair_time
  ON messages(sender_id, recipient_id, created_at);
`);

app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

// STUN is enough for some network pairs. Configure TURN_* on the host for
// reliable connectivity across restrictive NATs and corporate/mobile networks.
app.get("/api/rtc-config", (req, res) => {
  const iceServers = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  if (process.env.RTC_TURN_URLS && process.env.RTC_TURN_USERNAME && process.env.RTC_TURN_CREDENTIAL) {
    iceServers.push({
      urls: process.env.RTC_TURN_URLS.split(",").map((value) => value.trim()).filter(Boolean),
      username: process.env.RTC_TURN_USERNAME,
      credential: process.env.RTC_TURN_CREDENTIAL
    });
  }
  res.setHeader("Cache-Control", "no-store");
  res.json({ iceServers });
});

function makeToken(user) {
  return jwt.sign(
    { id: user.id, username: user.username },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: "Требуется войти в аккаунт." });
  }
}

function publicUser(user) {
  return { id: user.id, username: user.username };
}

app.post("/api/register", async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");

  if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({
      error: "Username: 3–20 символов, латинские буквы, цифры и _."
    });
  }
  if (password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: "Пароль должен содержать 8–72 символа." });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const result = db.prepare(
      "INSERT INTO users (username, password_hash) VALUES (?, ?)"
    ).run(username, passwordHash);

    const user = { id: Number(result.lastInsertRowid), username };
    res.status(201).json({ token: makeToken(user), user: publicUser(user) });
  } catch (error) {
    if (String(error.code).startsWith("SQLITE_CONSTRAINT")) {
      return res.status(409).json({ error: "Этот username уже занят." });
    }
    console.error(error);
    res.status(500).json({ error: "Не удалось создать аккаунт." });
  }
});

app.post("/api/login", async (req, res) => {
  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  const user = db.prepare(
    "SELECT id, username, password_hash FROM users WHERE username = ? COLLATE NOCASE"
  ).get(username);

  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: "Неверный username или пароль." });
  }

  res.json({
    token: makeToken(user),
    user: publicUser(user)
  });
});

app.get("/api/me", authMiddleware, (req, res) => {
  const user = db.prepare("SELECT id, username FROM users WHERE id = ?").get(req.user.id);
  if (!user) return res.status(401).json({ error: "Аккаунт не найден." });
  res.json({ user });
});

app.get("/api/users", authMiddleware, (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 20);
  if (q.length < 1) return res.json({ users: [] });

  const users = db.prepare(`
    SELECT id, username FROM users
    WHERE id != ? AND username LIKE ? COLLATE NOCASE
    ORDER BY username LIMIT 20
  `).all(req.user.id, `%${q}%`);

  res.json({ users });
});

function conversationMessages(userId, otherId, limit = 60) {
  return db.prepare(`
    SELECT m.id, m.sender_id AS senderId, m.recipient_id AS recipientId,
           m.body, m.created_at AS createdAt, u.username AS senderUsername
    FROM messages m
    JOIN users u ON u.id = m.sender_id
    WHERE (m.sender_id = ? AND m.recipient_id = ?)
       OR (m.sender_id = ? AND m.recipient_id = ?)
    ORDER BY m.id DESC
    LIMIT ?
  `).all(userId, otherId, otherId, userId, limit).reverse();
}

app.get("/api/messages/:userId", authMiddleware, (req, res) => {
  const otherId = Number(req.params.userId);
  if (!Number.isSafeInteger(otherId) || otherId <= 0 || otherId === req.user.id) {
    return res.status(400).json({ error: "Некорректный пользователь." });
  }

  const other = db.prepare("SELECT id, username FROM users WHERE id = ?").get(otherId);
  if (!other) return res.status(404).json({ error: "Пользователь не найден." });

  res.json({
    user: other,
    messages: conversationMessages(req.user.id, otherId)
  });
});

const onlineUsers = new Map();
const activeCalls = new Map();
const busyUsers = new Map();

function finishCall(callId, reason, notify = true) {
  const call = activeCalls.get(callId);
  if (!call) return;
  activeCalls.delete(callId);
  busyUsers.delete(call.callerId);
  busyUsers.delete(call.calleeId);
  if (notify) {
    const otherId = (userId) => userId === call.callerId ? call.calleeId : call.callerId;
    io.to(`user:${call.callerId}`).to(`user:${call.calleeId}`).emit("call:ended", {
      callId, reason
    });
  }
}

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    next(new Error("Не авторизован"));
  }
});

io.on("connection", (socket) => {
  const userId = socket.user.id;
  const set = onlineUsers.get(userId) || new Set();
  set.add(socket.id);
  onlineUsers.set(userId, set);

  socket.join(`user:${userId}`);
  io.emit("presence", { userId, online: true });

  socket.on("call:invite", (payload, callback) => {
    const done = typeof callback === "function" ? callback : () => {};
    const calleeId = Number(payload && payload.recipientId);
    if (!Number.isSafeInteger(calleeId) || calleeId <= 0 || calleeId === userId) {
      return done({ error: "Некорректный пользователь." });
    }
    if (!onlineUsers.has(calleeId)) return done({ error: "Пользователь сейчас не в сети." });
    if (busyUsers.has(userId) || busyUsers.has(calleeId)) {
      return done({ error: "Один из пользователей уже разговаривает." });
    }
    const callId = crypto.randomUUID();
    const call = { callerId: userId, calleeId, status: "ringing" };
    activeCalls.set(callId, call);
    busyUsers.set(userId, callId);
    busyUsers.set(calleeId, callId);
    io.to(`user:${calleeId}`).emit("call:incoming", {
      callId, caller: { id: userId, username: socket.user.username }
    });
    done({ ok: true, callId });
  });

  socket.on("call:accept", ({ callId } = {}) => {
    const call = activeCalls.get(String(callId || ""));
    if (!call || call.calleeId !== userId || call.status !== "ringing") return;
    call.status = "active";
    io.to(`user:${call.callerId}`).emit("call:accepted", { callId });
  });

  socket.on("call:reject", ({ callId } = {}) => {
    const call = activeCalls.get(String(callId || ""));
    if (!call || call.calleeId !== userId || call.status !== "ringing") return;
    finishCall(callId, "rejected");
  });

  socket.on("call:cancel", ({ callId } = {}) => {
    const call = activeCalls.get(String(callId || ""));
    if (!call || call.callerId !== userId || call.status !== "ringing") return;
    finishCall(callId, "cancelled");
  });

  socket.on("call:end", ({ callId } = {}) => {
    const call = activeCalls.get(String(callId || ""));
    if (!call || (call.callerId !== userId && call.calleeId !== userId)) return;
    finishCall(callId, "ended");
  });

  for (const eventName of ["call:offer", "call:answer", "call:ice"]) {
    socket.on(eventName, (payload = {}) => {
      const callId = String(payload.callId || "");
      const call = activeCalls.get(callId);
      if (!call || call.status !== "active") return;
      if (call.callerId !== userId && call.calleeId !== userId) return;
      const peerId = call.callerId === userId ? call.calleeId : call.callerId;
      io.to(`user:${peerId}`).emit(eventName, { callId, data: payload.data });
    });
  }

  socket.on("private_message", (payload, callback) => {
    const done = typeof callback === "function" ? callback : () => {};
    const recipientId = Number(payload && payload.recipientId);
    const body = String(payload && payload.body || "").trim();

    if (!Number.isSafeInteger(recipientId) || recipientId <= 0 || recipientId === userId) {
      return done({ error: "Некорректный получатель." });
    }
    if (!body || body.length > 2000) {
      return done({ error: "Сообщение должно содержать 1–2000 символов." });
    }

    const recipient = db.prepare("SELECT id FROM users WHERE id = ?").get(recipientId);
    if (!recipient) return done({ error: "Пользователь не найден." });

    const result = db.prepare(
      "INSERT INTO messages (sender_id, recipient_id, body) VALUES (?, ?, ?)"
    ).run(userId, recipientId, body);

    const message = {
      id: Number(result.lastInsertRowid),
      senderId: userId,
      recipientId,
      body,
      createdAt: new Date().toISOString(),
      senderUsername: socket.user.username
    };

    io.to(`user:${userId}`).to(`user:${recipientId}`).emit("new_message", message);
    done({ ok: true, message });
  });

  socket.on("disconnect", () => {
    const callId = busyUsers.get(userId);
    if (callId) finishCall(callId, "disconnected");
    const current = onlineUsers.get(userId);
    if (current) {
      current.delete(socket.id);
      if (current.size === 0) {
        onlineUsers.delete(userId);
        io.emit("presence", { userId, online: false });
      }
    }
  });
});

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

server.listen(PORT, () => {
  console.log(`NexTalk is running at http://localhost:${PORT}`);
});
