import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { unstable_dev } from "wrangler";
import { Trace } from "../public/charts.js";
import { plausible, readBpm } from "../public/device.js";

test("heart rate notifications and overlapping minute batches", () => {
  assert.equal(readBpm(new DataView(Uint8Array.of(0, 73).buffer)), 73);
  assert.equal(readBpm(new DataView(Uint8Array.of(1, 2, 1).buffer)), 258);
  assert.equal(readBpm(new DataView(Uint8Array.of(1, 2).buffer)), null);
  assert.ok(plausible(25) && plausible(250));
  assert.ok(!plausible(24) && !plausible(251) && !plausible(258));
  const trace = new Trace();
  trace.add([[3, 72, 0]]);
  trace.add([
    [1, 70, 1],
    [2, 71, 0],
    [3, 72, 0],
  ]);
  trace.add([
    [2, 71, 0],
    [3, 72, 0],
  ]);
  assert.equal(trace.points.length, 3);
  assert.equal(trace.at(4)[1], 72);
  assert.equal(trace.at(6), null);
});

function client(url, token = crypto.randomUUID()) {
  const socket = new WebSocket(url, ["heartmate", token]);
  const events = new EventTarget(),
    queue = [];
  socket.addEventListener("message", (event) => {
    queue.push(JSON.parse(event.data));
    events.dispatchEvent(new Event("update"));
  });
  return {
    socket,
    token,
    send: (data) => socket.send(JSON.stringify(data)),
    take(type, predicate = () => true) {
      return new Promise((resolve, reject) => {
        function check() {
          const index = queue.findIndex((m) => m.type === type && predicate(m));
          if (index < 0) return;
          clearTimeout(timer);
          events.removeEventListener("update", check);
          resolve(queue.splice(index, 1)[0]);
        }
        const timer = setTimeout(() => {
          events.removeEventListener("update", check);
          reject(
            new Error(
              "Timed out waiting for " +
                type +
                ", received " +
                queue.map((m) => m.type).join(","),
            ),
          );
        }, 5000);
        events.addEventListener("update", check);
        check();
      });
    },
  };
}

test(
  "local Worker admission, archive replay, seat reuse and expiry",
  { timeout: 45_000 },
  async (t) => {
    const worker = await unstable_dev("src/worker.js", {
      config: "esing.toml",
      port: 0,
      inspectorPort: 0,
      persist: false,
      local: true,
      vars: { ROOM_IDLE_SECONDS: "2", ROOM_CODE_LENGTH: "3" },
      logLevel: "error",
      experimental: {
        disableExperimentalWarning: true,
        disableDevRegistry: true,
        watch: false,
        liveReload: false,
      },
    });
    const clients = [];
    t.after(async () => {
      for (const c of clients) c.socket.close();
      await worker.stop();
    });
    const origin = "http://" + worker.address + ":" + worker.port;
    const response = await fetch(origin + "/api/rooms", { method: "POST" });
    assert.equal(response.status, 201);
    const { code } = await response.json();
    assert.match(code, /^[2-9A-HJ-NP-Z]{3}$/);
    function join(name, token) {
      const c = client(
        origin.replace("http:", "ws:") +
          "/api/rooms/" +
          code +
          "?name=" +
          encodeURIComponent(name),
        token,
      );
      clients.push(c);
      return c;
    }
    const five = Array.from({ length: 5 }, (_, i) => join("成员" + i));
    const welcome = await Promise.all(five.map((c) => c.take("welcome")));
    const roster = await five[0].take("roster", (m) => m.members.length === 5);
    assert.equal(new Set(roster.members.map((m) => m.color)).size, 5);
    assert.match((await join("第六人").take("refused")).message, /已满/);
    const first = five[0],
      peer = five[1];
    first.send({ type: "device", on: true });
    const second = Math.floor(Date.now() / 1000);
    first.send({ type: "point", point: [second - 1, 255, 1] });
    const point = [second, 82, 1];
    first.send({ type: "point", point });
    assert.deepEqual((await peer.take("point")).point, point);
    const archive = {
      type: "archive",
      bucket: Math.floor(second / 60),
      points: [point],
      revision: second,
    };
    first.send(archive);
    await first.take("ack");
    first.send(archive);
    await first.take("ack");
    peer.send({ type: "history", after: 0 });
    const history = await peer.take("history");
    assert.equal(history.rows.length, 1);
    assert.deepEqual(history.rows[0].points, [point]);

    // A later revision of an already-paged minute must reach readers that
    // resume from their cursor.
    const revised = [second, 83, 1];
    first.send({ ...archive, points: [revised], revision: second + 1 });
    await first.take("ack", (m) => m.revision === second + 1);
    peer.send({ type: "history", after: history.cursor });
    const delta = await peer.take("history");
    assert.equal(delta.rows.length, 1);
    assert.deepEqual(delta.rows[0].points, [revised]);
    assert.ok(delta.cursor > history.cursor);
    peer.send({ type: "history", after: delta.cursor });
    const idle = await peer.take("history");
    assert.equal(idle.rows.length, 0);
    assert.equal(idle.cursor, delta.cursor);

    const resumed = join("回来的成员", first.token);
    assert.equal((await resumed.take("welcome")).id, welcome[0].id);
    peer.send({ type: "leave" });
    await peer.take("left");
    await resumed.take("roster", (m) =>
      m.members.some((v) => v.id === welcome[1].id && !v.online),
    );
    const replacement = join("新成员");
    const newer = await replacement.take("welcome");
    const after = await replacement.take("roster", (m) =>
      m.members.some((v) => v.id === newer.id),
    );
    const oldStyle = after.members.find((v) => v.id === welcome[1].id);
    const newStyle = after.members.find((v) => v.id === newer.id);
    assert.equal(oldStyle.color, newStyle.color);
    assert.notEqual(oldStyle.style, newStyle.style);

    // Leaving and returning with the remembered token restores the same seat.
    const third = five[2];
    third.send({ type: "leave" });
    await third.take("left");
    const back = join("成员2", third.token);
    assert.equal((await back.take("welcome")).id, welcome[2].id);
    // If the old colour was handed out meanwhile, the returning member gets a
    // fresh seat but can still claim the earlier one's unsent samples.
    const fifth = five[4];
    fifth.send({ type: "leave" });
    await fifth.take("left");
    const again = join("成员1", peer.token);
    const rejoined = await again.take("welcome");
    assert.notEqual(rejoined.id, welcome[1].id);
    assert.deepEqual(rejoined.previous, [welcome[1].id]);
    for (const c of [resumed, replacement, back, again, five[3]]) {
      c.send({ type: "leave" });
      await c.take("left");
    }
    await sleep(550);
    const returned = join("返回");
    assert.equal((await returned.take("welcome")).session, welcome[0].session);
    await sleep(2100);
    returned.send({ type: "history", after: 0 });
    assert.deepEqual((await returned.take("history")).rows[0].points, [
      revised,
    ]);
    returned.send({ type: "leave" });
    await returned.take("left");
    await sleep(2800);
    assert.match((await join("返回").take("refused")).message, /结束/);
  },
);
