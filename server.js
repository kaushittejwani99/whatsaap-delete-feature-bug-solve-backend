const http = require("http");
const { URL } = require("url");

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

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(payload));
}

function sendSse(res, event, payload) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk.toString();
    });
    req.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }

      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function getTimestamp() {
  return new Date().toISOString();
}

function generateMessageId() {
  return `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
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
  if (!message) {
    return { status: "not_found", message: "Message not found" };
  }

  const receiver = userStatus.get(receiverId);
  if (!receiver?.hasInternet) {
    return {
      status: "offline",
      message: "Please connect to internet to verify message",
      requiresInternet: true
    };
  }

  if (message.isDeleted) {
    return {
      status: "deleted",
      message: "Message deleted",
      deletedAt: message.deletedAt
    };
  }

  return {
    status: "success",
    messageId: message.messageId,
    content: message.content,
    senderId: message.senderId,
    timestamp: message.timestamp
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": FRONTEND_ORIGIN,
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    res.end();
    return;
  }

  if (url.pathname === "/events" && req.method === "GET") {
    const userId = url.searchParams.get("userId");
    if (!userId) {
      sendJson(res, 400, { success: false, message: "userId is required" });
      return;
    }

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
    return;
  }

  if (url.pathname === "/api/health" && req.method === "GET") {
    sendJson(res, 200, { success: true, status: "ok", users: demoUsers });
    return;
  }

  if (url.pathname === "/api/bootstrap" && req.method === "GET") {
    sendJson(res, 200, {
      users: demoUsers,
      statuses: Array.from(userStatus.values())
    });
    return;
  }

  if (url.pathname === "/api/send-message" && req.method === "POST") {
    try {
      const body = await readBody(req);
      if (!body.senderId || !body.receiverId || !body.content || !body.content.trim()) {
        sendJson(res, 400, { success: false, message: "senderId, receiverId and content are required" });
        return;
      }

      const message = {
        messageId: generateMessageId(),
        senderId: body.senderId,
        receiverId: body.receiverId,
        content: body.content.trim(),
        isDeleted: false,
        deletedAt: null,
        timestamp: getTimestamp(),
        notificationSaved: true
      };

      messages.push(message);

      emitToUser(body.receiverId, "notification-received", {
        title: `Message from ${demoUsers.find((user) => user.id === body.senderId)?.name || "Unknown"}`,
        body: "Tap to view in WhatsApp",
        messageId: message.messageId
      });

      const receiver = userStatus.get(body.receiverId);
      if (receiver?.online) {
        emitToUser(body.receiverId, "message-received", {
          messageId: message.messageId,
          senderId: body.senderId,
          receiverId: body.receiverId,
          timestamp: message.timestamp,
          requiresVerification: true
        });
      }

      sendJson(res, 201, {
        success: true,
        messageId: message.messageId,
        message: "Message sent"
      });
    } catch (error) {
      sendJson(res, 500, { success: false, message: error.message });
    }
    return;
  }

  if (url.pathname === "/api/send-notification" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const notification = {
        title: `Message from ${body.senderName || "Unknown"}`,
        body: "Tap to view in WhatsApp",
        messageId: body.messageId
      };
      emitToUser(body.receiverId, "notification-received", notification);
      sendJson(res, 200, { success: true, notification });
    } catch (error) {
      sendJson(res, 500, { success: false, message: error.message });
    }
    return;
  }

  if (url.pathname.startsWith("/api/messages/") && url.pathname.endsWith("/verify") && req.method === "GET") {
    const parts = url.pathname.split("/");
    const messageId = parts[3];
    const receiverId = url.searchParams.get("receiverId");
    const verification = verifyMessage(messageId, receiverId);
    sendJson(res, verification.status === "not_found" ? 404 : 200, verification);
    return;
  }

  if (url.pathname === "/api/delete-for-everyone" && req.method === "POST") {
    try {
      const body = await readBody(req);
      const message = messages.find((item) => item.messageId === body.messageId);

      if (!message) {
        sendJson(res, 404, { success: false, message: "Message not found" });
        return;
      }

      if (message.senderId !== body.senderId) {
        sendJson(res, 403, { success: false, message: "Only sender can delete this message" });
        return;
      }

      message.isDeleted = true;
      message.deletedAt = getTimestamp();

      const payload = {
        messageId: message.messageId,
        status: "deleted",
        deletedAt: message.deletedAt
      };

      emitToUser(body.receiverId, "message-deleted", payload);
      emitToUser(body.senderId, "message-deleted", payload);

      sendJson(res, 200, {
        success: true,
        message: "Message deleted for everyone",
        messageId: message.messageId,
        deletedAt: message.deletedAt
      });
    } catch (error) {
      sendJson(res, 500, { success: false, message: error.message });
    }
    return;
  }

  if (url.pathname.startsWith("/api/messages/conversation/") && req.method === "GET") {
    const parts = url.pathname.split("/");
    const userA = parts[4];
    const userB = parts[5];
    sendJson(res, 200, { messages: getConversation(userA, userB) });
    return;
  }

  if (url.pathname.startsWith("/api/users/") && url.pathname.endsWith("/presence") && req.method === "POST") {
    try {
      const parts = url.pathname.split("/");
      const userId = parts[3];
      const body = await readBody(req);
      const status = setPresence(userId, {
        online: Boolean(body.online),
        hasInternet: body.hasInternet !== false
      });
      sendJson(res, 200, { success: true, status });
    } catch (error) {
      sendJson(res, 500, { success: false, message: error.message });
    }
    return;
  }

  sendJson(res, 404, { success: false, message: "Route not found" });
});

server.listen(PORT, () => {
  console.log(`Backend running on http://localhost:${PORT}`);
});
