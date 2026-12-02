import { DurableObject } from "cloudflare:workers";

const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const codePattern = /^\/api\/rooms\/([2-9A-HJ-NP-Z]{3,8})$/;
const grace = 20_000;
// Keep in sync with public/device.js.
const minBpm = 25;
const maxBpm = 250;

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function send(ws, message) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

// A completed handshake lets browsers display a specific admission result.
function refused(message, reason = "closed") {
  const pair = new WebSocketPair();
  pair[1].accept();
  send(pair[1], { type: "refused", message, reason });
  pair[1].close(1008, "Admission declined");
  return new Response(null, {
    status: 101,
    webSocket: pair[0],
    headers: { "Sec-WebSocket-Protocol": "heartmate" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin)
      return json({ error: "来源无效" }, 403);
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const setting = String(env.ROOM_CODE_LENGTH ?? "").trim();
      const codeLength = /^[3-8]$/.test(setting) ? Number(setting) : 4;
      for (let attempt = 0; attempt < 5; attempt++) {
        const code = Array.from(
          crypto.getRandomValues(new Uint8Array(codeLength)),
          (n) => alphabet[n % 32],
        ).join("");
        const result = await env.ROOMS.getByName(code).fetch(
          "https://room/create",
        );
        if (result.ok) return json({ code }, 201);
      }
      return json({ error: "请重新创建房间" }, 503);
    }
    const match = url.pathname.match(codePattern);
    if (!match || request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return json({ error: "路径无效" }, 404);
    return env.ROOMS.getByName(match[1]).fetch(request);
  },
};

export class HeartRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.tail = new Map();
    const seconds = Number(env.ROOM_IDLE_SECONDS ?? 1800);
    this.ttl =
      Number.isFinite(seconds) && seconds >= 1 ? seconds * 1000 : 1800_000;
  }

  exists() {
    return (
      this.sql.exec("SELECT 1 FROM sqlite_master WHERE name='room'").toArray()
        .length > 0
    );
  }

  room() {
    return this.sql.exec("SELECT * FROM room LIMIT 1").one();
  }

  fetch(request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (new URL(request.url).pathname === "/create") {
        if (this.exists()) return json({}, 409);
        const now = Date.now();
        this.sql
          .exec(`CREATE TABLE room (session TEXT, started INTEGER, expires INTEGER);
          CREATE TABLE members (id TEXT PRIMARY KEY, token TEXT UNIQUE, name TEXT, color INTEGER, style INTEGER, held INTEGER);
          CREATE TABLE chunks (member TEXT, bucket INTEGER, points TEXT, UNIQUE(member, bucket));`);
        this.sql.exec(
          "INSERT INTO room VALUES (?, ?, ?)",
          crypto.randomUUID(),
          now,
          now + this.ttl,
        );
        await this.ctx.storage.setAlarm(now + this.ttl);
        return json({}, 201);
      }
      const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
        .split(",")
        .map((s) => s.trim());
      if (
        protocols[0] !== "heartmate" ||
        !/^[a-f0-9-]{36}$/.test(protocols[1] ?? "")
      )
        return json({}, 400);
      if (!this.exists()) return refused("房间不存在或已结束");
      const room = this.room();
      const now = Date.now();
      if (room.expires && room.expires <= now) {
        this.tail.clear();
        await this.ctx.storage.deleteAll();
        return refused("房间已结束");
      }
      const name = (new URL(request.url).searchParams.get("name") || "").trim();
      if (!name || [...name].length > 20)
        return refused("请输入 1 至 20 个字的昵称");
      const token = protocols[1];
      const members = this.sql.exec("SELECT * FROM members").toArray();
      const online = new Set(
        this.ctx
          .getWebSockets()
          .filter((s) => s.readyState === WebSocket.OPEN)
          .map((s) => s.deserializeAttachment().id),
      );
      const active = members.filter((m) => online.has(m.id) || m.held > now);
      let member = members.find((m) => m.token === token);
      const occupied = active.filter((m) => m.id !== member?.id);
      if (occupied.length >= 5) return refused("房间已满 · 5/5", "full");
      const inUse = new Set(occupied.map((m) => m.color));
      if (!member || inUse.has(member.color)) {
        // Returning after a released seat was reused starts a fresh curve.
        if (member)
          this.sql.exec(
            "UPDATE members SET token=? WHERE id=?",
            token + "." + member.id,
            member.id,
          );
        const free = [0, 1, 2, 3, 4].filter((c) => !inUse.has(c));
        const uses = free.map(
          (c) => members.filter((m) => m.color === c).length,
        );
        const least = Math.min(...uses);
        const options = free.filter((_, i) => uses[i] === least);
        const color = options[Math.floor(Math.random() * options.length)];
        member = { id: crypto.randomUUID(), color, style: least };
        this.sql.exec(
          "INSERT INTO members VALUES (?, ?, ?, ?, ?, 0)",
          member.id,
          token,
          name,
          color,
          least,
        );
      } else {
        this.sql.exec(
          "UPDATE members SET name=?, held=0 WHERE id=?",
          name,
          member.id,
        );
      }
      const pair = new WebSocketPair();
      const ws = pair[1];
      for (const old of this.ctx.getWebSockets(member.id))
        old.close(4001, "Session replaced");
      this.ctx.acceptWebSocket(ws, [member.id]);
      ws.serializeAttachment({
        id: member.id,
        token,
        started: room.started,
        device: false,
      });
      if (room.expires) {
        this.sql.exec("UPDATE room SET expires=0");
        await this.ctx.storage.deleteAlarm();
      }
      this.trimTail(now);
      send(ws, {
        type: "welcome",
        id: member.id,
        session: room.session,
        previous: members
          .filter(
            (m) =>
              m.id !== member.id &&
              (m.token === token || m.token?.startsWith(token + ".")),
          )
          .map((m) => m.id),
        started: room.started,
        now,
        tail: [...this.tail].map(([id, points]) => ({ id, points })),
      });
      // A waking object has no memory tail. Online collectors can supply
      // their unfinished minute independently of the archived history.
      for (const peer of this.ctx.getWebSockets()) {
        if (peer !== ws && peer.deserializeAttachment().device)
          send(peer, { type: "sync" });
      }
      this.roster();
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
        headers: { "Sec-WebSocket-Protocol": "heartmate" },
      });
    });
  }

  roster() {
    const sockets = this.ctx
      .getWebSockets()
      .filter((s) => s.readyState === WebSocket.OPEN);
    const online = new Map(
      sockets.map((s) => {
        const a = s.deserializeAttachment();
        return [a.id, a.device];
      }),
    );
    const members = this.sql
      .exec("SELECT id, name, color, style FROM members ORDER BY rowid")
      .toArray()
      .map((m) => ({
        ...m,
        online: online.has(m.id),
        device: online.get(m.id) ?? false,
      }));
    for (const ws of sockets) send(ws, { type: "roster", members });
  }

  trimTail(now) {
    for (const [id, points] of this.tail) {
      const cutoff = Math.floor(now / 1000) - 120;
      const recent = points.filter((p) => p[0] >= cutoff);
      if (recent.length) this.tail.set(id, recent);
      else this.tail.delete(id);
    }
  }

  webSocketMessage(ws, raw) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (typeof raw !== "string" || raw.length > 8192)
      return ws.close(1009, "Invalid message size");
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return ws.close(1007, "Invalid JSON");
    }
    if (!msg || typeof msg !== "object") return;
    const a = ws.deserializeAttachment();
    const now = Date.now();
    const valid = (p) =>
      Array.isArray(p) &&
      p.length === 3 &&
      Number.isInteger(p[0]) &&
      p[0] >= Math.floor(a.started / 1000) &&
      p[0] <= Math.floor(now / 1000) + 5 &&
      Number.isInteger(p[1]) &&
      p[1] >= minBpm &&
      p[1] <= maxBpm &&
      (p[2] === 0 || p[2] === 1);
    if (msg.type === "point" && valid(msg.point) && a.device) {
      this.trimTail(now);
      const points = this.tail.get(a.id) || [];
      if (points.length && points.at(-1)[0] >= msg.point[0]) return;
      points.push(msg.point);
      this.tail.set(a.id, points);
      for (const peer of this.ctx.getWebSockets())
        send(peer, { type: "point", id: a.id, point: msg.point });
    } else if (msg.type === "archive") {
      const { bucket, points } = msg;
      const id = msg.member ?? a.id;
      if (
        id !== a.id &&
        (typeof id !== "string" ||
          !this.sql
            .exec(
              "SELECT 1 FROM members WHERE id=? AND token=?",
              id,
              a.token + "." + id,
            )
            .toArray().length)
      )
        return ws.close(1008, "Unknown member");
      if (
        !Number.isInteger(bucket) ||
        !Array.isArray(points) ||
        !points.length ||
        points.length > 60 ||
        !points.every((p) => valid(p) && Math.floor(p[0] / 60) === bucket)
      )
        return ws.close(1008, "Invalid archive");
      const prev = this.sql
        .exec(
          "SELECT points FROM chunks WHERE member=? AND bucket=?",
          id,
          bucket,
        )
        .toArray()[0];
      const merged = new Map(
        (prev ? JSON.parse(prev.points) : []).map((p) => [p[0], p]),
      );
      for (const p of points) merged.set(p[0], p);
      const data = JSON.stringify(
        [...merged.values()].sort((a, b) => a[0] - b[0]),
      );
      if (data !== prev?.points) {
        // History pages by rowid, so a revised chunk moves past every cursor
        // already handed out and incremental readers pick it up again.
        if (prev)
          this.sql.exec(
            "UPDATE chunks SET points=?, rowid=(SELECT MAX(rowid)+1 FROM chunks) WHERE member=? AND bucket=?",
            data,
            id,
            bucket,
          );
        else
          this.sql.exec(
            "INSERT INTO chunks VALUES (?, ?, ?)",
            id,
            bucket,
            data,
          );
        for (const peer of this.ctx.getWebSockets())
          send(peer, { type: "archived", id, points });
      }
      send(ws, { type: "ack", member: id, bucket, revision: msg.revision });
    } else if (
      msg.type === "history" &&
      Number.isSafeInteger(msg.after) &&
      msg.after >= 0
    ) {
      const rows = this.sql
        .exec(
          "SELECT rowid AS cursor, member AS id, points FROM chunks WHERE rowid>? ORDER BY rowid LIMIT 40",
          msg.after,
        )
        .toArray();
      send(ws, {
        type: "history",
        rows: rows.map((r) => ({ id: r.id, points: JSON.parse(r.points) })),
        next: rows.length === 40 ? rows.at(-1).cursor : null,
        cursor: rows.length ? rows.at(-1).cursor : msg.after,
      });
    } else if (msg.type === "rename" && typeof msg.name === "string") {
      const name = msg.name.trim();
      if (!name || [...name].length > 20) return;
      this.sql.exec("UPDATE members SET name=? WHERE id=?", name, a.id);
      this.roster();
    } else if (msg.type === "device" && typeof msg.on === "boolean") {
      ws.serializeAttachment({ ...a, device: msg.on });
      this.roster();
    } else if (msg.type === "leave") {
      ws.serializeAttachment({ ...a, left: true });
      send(ws, { type: "left" });
      ws.close(1000, "Left room");
    }
  }

  webSocketClose(ws) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const a = ws.deserializeAttachment();
      if (!a || !this.exists()) return;
      const others = this.ctx
        .getWebSockets()
        .filter((s) => s !== ws && s.readyState === WebSocket.OPEN);
      if (others.some((s) => s.deserializeAttachment().id === a.id)) return;
      this.sql.exec(
        "UPDATE members SET held=? WHERE id=?",
        a.left ? 0 : Date.now() + grace,
        a.id,
      );
      this.roster();
      if (!others.length) {
        const expires = Date.now() + this.ttl;
        this.sql.exec("UPDATE room SET expires=?", expires);
        await this.ctx.storage.setAlarm(expires);
      }
    });
  }

  webSocketError(ws) {
    ws.close(1011, "Connection interrupted");
    return this.webSocketClose(ws);
  }

  async alarm() {
    if (!this.exists()) return;
    const { expires } = this.room();
    if (
      !expires ||
      this.ctx.getWebSockets().some((s) => s.readyState === WebSocket.OPEN)
    )
      return;
    if (Date.now() < expires) return this.ctx.storage.setAlarm(expires);
    this.tail.clear();
    await this.ctx.storage.deleteAll();
  }
}
