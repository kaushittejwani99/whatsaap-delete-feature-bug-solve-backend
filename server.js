const express = require("express");

const app = express();
const PORT = 5001;
const FRONTEND_ORIGIN = "http://localhost:4000";

const demoUsers = [
  { id: "user123", name: "Aarav" },
  { id: "user456", name: "Siya" }
];

const messages = [];
const userStatus = new Map([
  ["user123", { userId: "user123", online: true, hasInternet: true, lastUpdated: new Date().toISOString() }],
  ["user456", { userId: "user456", online: true, hasInternet: true, lastUpdated: new Date().toISOString() }]
]);
const clientsByUser = new Map();

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", FRONTEND_ORIGIN);
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
app.use(express.json());

function getTimestamp() {
  return new Date().toISOString();
}

function generateMessageId() {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function sendSse(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function emitToUser(userId, event, payload) {
  const clients = clientsByUser.get(userId) || [];
  clients.forEach((res) => sendSse(res, event, payload));
}

function broadcast(event, payload) {
  for (const clients of clientsByUser.values()) {
    clients.forEach((res) => sendSse(res, event, payload));
  }
}

function getConversation(userA, userB) {
  return messages
    .filter(
      (message) =>
        (message.senderId === userA && message.receiverId === userB) ||
        (message.senderId === userB && message.receiverId === userA)
    )
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
}

function verifyMessage(messageId, receiverId) {
  const message = messages.find((item) => item.messageId === messageId && item.receiverId === receiverId);
  if (!message) return { status: "not_found", message: "Message not found" };

  if (message.isDeleted) {
    return {
      status: "deleted",
      message: "Message deleted",
      deletedAt: message.deletedAt
    };
  }

  const receiver = userStatus.get(receiverId);
  if (!receiver?.hasInternet && message.seenByReceiver) {
    return {
      status: "cached",
      messageId: message.messageId,
      content: message.content,
      senderId: message.senderId,
      timestamp: message.timestamp,
      seenAt: message.seenAt
    };
  }

  if (!receiver?.hasInternet) {
    return {
      status: "offline",
      message: "Please connect to internet to verify message",
      requiresInternet: true
    };
  }

  message.seenByReceiver = true;
  message.seenAt = message.seenAt || getTimestamp();

  return {
    status: "success",
    messageId: message.messageId,
    content: message.content,
    senderId: message.senderId,
    timestamp: message.timestamp,
    seenAt: message.seenAt
  };
}

function setPresence(userId, patch) {
  const nextStatus = {
    ...(userStatus.get(userId) || { userId, online: false, hasInternet: true }),
    ...patch,
    lastUpdated: getTimestamp()
  };
  userStatus.set(userId, nextStatus);
  broadcast("presence-updated", nextStatus);
  return nextStatus;
}

app.get("/events", (req, res) => {
  const { userId } = req.query;
  if (!userId) return res.status(400).json({ success: false, message: "userId is required" });

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": FRONTEND_ORIGIN
  });
  res.write("\n");

  const clients = clientsByUser.get(userId) || [];
  clients.push(res);
  clientsByUser.set(userId, clients);
  sendSse(res, "connected", { userId });

  req.on("close", () => {
    const nextClients = (clientsByUser.get(userId) || []).filter((client) => client !== res);
    clientsByUser.set(userId, nextClients);
  });
});

app.get("/api/health", (_req, res) => {
  res.json({
    success: true,
    status: "ok",
    framework: "express",
    users: demoUsers
  });
});

app.get("/api/bootstrap", (_req, res) => {
  res.json({
    users: demoUsers,
    statuses: Array.from(userStatus.values())
  });
});

app.post("/api/send-message", (req, res) => {
  const { senderId, receiverId, content } = req.body;
  if (!senderId || !receiverId || !content?.trim()) {
    return res.status(400).json({ success: false, message: "senderId, receiverId and content are required" });
  }

  const message = {
    messageId: generateMessageId(),
    senderId,
    receiverId,
    content: content.trim(),
    isDeleted: false,
    deletedAt: null,
    seenByReceiver: false,
    seenAt: null,
    timestamp: getTimestamp(),
    notificationSaved: true
  };
  messages.push(message);

  emitToUser(receiverId, "notification-received", {
    title: `Message from ${demoUsers.find((user) => user.id === senderId)?.name || "Unknown"}`,
    body: "Tap to view in WhatsApp",
    messageId: message.messageId
  });

  if (userStatus.get(receiverId)?.online) {
    emitToUser(receiverId, "message-received", {
      messageId: message.messageId,
      senderId,
      receiverId,
      timestamp: message.timestamp,
      requiresVerification: true
    });
  }

  res.status(201).json({ success: true, messageId: message.messageId, message: "Message sent" });
});

app.post("/api/send-notification", (req, res) => {
  const { messageId, receiverId, senderName } = req.body;
  const notification = {
    title: `Message from ${senderName || "Unknown"}`,
    body: "Tap to view in WhatsApp",
    messageId
  };
  emitToUser(receiverId, "notification-received", notification);
  res.json({ success: true, notification });
});

app.get("/api/messages/:messageId/verify", (req, res) => {
  const verification = verifyMessage(req.params.messageId, req.query.receiverId);
  res.status(verification.status === "not_found" ? 404 : 200).json(verification);
});

app.post("/api/delete-for-everyone", (req, res) => {
  const { messageId, senderId, receiverId } = req.body;
  const message = messages.find((item) => item.messageId === messageId);

  if (!message) return res.status(404).json({ success: false, message: "Message not found" });
  if (message.senderId !== senderId) {
    return res.status(403).json({ success: false, message: "Only sender can delete this message" });
  }

  message.isDeleted = true;
  message.deletedAt = getTimestamp();

  const payload = { messageId, status: "deleted", deletedAt: message.deletedAt };
  emitToUser(receiverId, "message-deleted", payload);
  emitToUser(senderId, "message-deleted", payload);

  res.json({
    success: true,
    message: "Message deleted for everyone",
    messageId,
    deletedAt: message.deletedAt
  });
});

app.get("/api/messages/conversation/:userA/:userB", (req, res) => {
  res.json({ messages: getConversation(req.params.userA, req.params.userB) });
});

app.post("/api/users/:userId/presence", (req, res) => {
  const status = setPresence(req.params.userId, {
    online: Boolean(req.body.online),
    hasInternet: req.body.hasInternet !== false
  });
  res.json({ success: true, status });
});

app.use((_req, res) => {
  res.status(404).json({ success: false, message: "Route not found" });
});

app.listen(PORT, () => {
  console.log(`Express backend running on http://localhost:${PORT}`);
});