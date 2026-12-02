import {
  draw,
  exportChart,
  Trace,
  themes,
  theme,
  symbols,
  hhmm,
  hms,
} from "./charts.js";
import { HeartSensor, plausible } from "./device.js";

const $ = (id) => document.getElementById(id);
function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
const sessionKey = "heartmate.session";
// Same browser + same room + same nickname returns to the earlier seat.
const seatsKey = "heartmate.seats";
const seatTtl = 24 * 3600_000;
// Hide departed members once their latest reading is older than this.
const leftAfter = 60;
let seatLock = null;
let entryMode = "create",
  current = null,
  socket = null,
  mounted = false,
  reconnectTimer,
  retry = 0,
  offset = 0;
let started = 0,
  instance = "",
  self = "",
  members = [],
  focus = null,
  selected = null,
  layout,
  historyReady = false,
  historyCursor = 0,
  showLeft = false;
let traces = new Map(),
  cardViews = new Map(),
  lastSeen = 0,
  nextBreak = true,
  connectingDevice = false;
let prefix = "",
  pending = new Map(),
  inflight = new Map(),
  noticeTimer,
  frame,
  leaveRequested = false;
const serverNow = () => Math.floor((Date.now() + offset) / 1000);

function setMode(mode) {
  entryMode = mode;
  $("create-tab").setAttribute("aria-pressed", mode === "create");
  $("join-tab").setAttribute("aria-pressed", mode === "join");
  $("code-field").hidden = mode !== "join";
  $("code").required = mode === "join";
  $("enter").textContent = mode === "create" ? "创建房间" : "加入房间";
  $("entry-status").textContent = "";
}
$("create-tab").onclick = () => setMode("create");
$("join-tab").onclick = () => setMode("join");
$("nickname").value = localStorage.getItem("heartmate.nickname") || "";
$("entry-form").onsubmit = async (e) => {
  e.preventDefault();
  const name = $("nickname").value.trim();
  if (!name) return $("nickname").focus();
  $("enter").disabled = true;
  $("entry-status").textContent = "正在进入房间…";
  try {
    let code = $("code").value.trim().toUpperCase().replace(/[\s-]/g, "");
    if (entryMode === "create") {
      const response = await fetch("/api/rooms", { method: "POST" });
      if (!response.ok) throw new Error("创建失败，请重试");
      code = (await response.json()).code;
    } else if (!/^[2-9A-HJ-NP-Z]{3,8}$/.test(code))
      throw new Error("请输入 3 至 8 位的有效房间号");
    localStorage.setItem("heartmate.nickname", name);
    current = { name, code, token: await claimSeat(code, name) };
    connect();
  } catch (err) {
    $("entry-status").textContent = err.message;
    $("enter").disabled = false;
  }
};

function send(data) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(data));
  return true;
}
function seats() {
  try {
    const all = JSON.parse(localStorage.getItem(seatsKey)) || {};
    for (const key of Object.keys(all))
      if (!(all[key]?.used > Date.now() - seatTtl)) delete all[key];
    return all;
  } catch {
    return {};
  }
}
const seatKey = (code, name) => code + "/" + name;
const lockName = (token) => "heartmate.seat." + token;
// The Web Locks API tells us whether another tab is already sitting in the
// saved seat; taking it over would kick that tab out of the room.
async function claimSeat(code, name) {
  let token = seats()[seatKey(code, name)]?.token;
  if (!/^[a-f0-9-]{36}$/.test(token ?? "")) token = null;
  if (token && navigator.locks) {
    const { held = [] } = await navigator.locks.query();
    if (held.some((l) => l.name === lockName(token))) token = null;
  }
  token ??= crypto.randomUUID();
  holdSeat(token);
  return token;
}
function holdSeat(token) {
  if (seatLock?.token === token || !navigator.locks) return;
  releaseSeat();
  let release;
  const done = new Promise((resolve) => (release = resolve));
  seatLock = { token, release };
  navigator.locks.request(lockName(token), () => done).catch(() => {});
}
function releaseSeat() {
  seatLock?.release();
  seatLock = null;
}
function saveSeats(all) {
  try {
    localStorage.setItem(seatsKey, JSON.stringify(all));
  } catch {}
}
function rememberSeat() {
  if (!current) return;
  const all = seats();
  for (const key of Object.keys(all))
    if (all[key].token === current.token) delete all[key];
  all[seatKey(current.code, current.name)] = {
    token: current.token,
    used: Date.now(),
  };
  saveSeats(all);
}
function forgetSeat(token) {
  const all = seats();
  for (const key of Object.keys(all))
    if (all[key].token === token) delete all[key];
  saveSeats(all);
}
function status(message) {
  $("notice").textContent = message;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    $("notice").textContent = "";
  }, 7000);
}
function add(id, points) {
  if (!points.length) return;
  if (!traces.has(id)) traces.set(id, new Trace());
  traces.get(id).add(points);
}
function loadQueue(previous) {
  inflight.clear();
  const owned = new Set([self, ...previous]);
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue;
    const id = key.slice(prefix.length).split(".")[0];
    if (!owned.has(id)) continue;
    try {
      // Samples saved by older versions may fall outside the accepted range,
      // and the server closes the socket on an invalid archive.
      const pts = JSON.parse(localStorage.getItem(key))?.filter?.((p) =>
        plausible(p?.[1]),
      );
      if (!pts?.length) localStorage.removeItem(key);
      else {
        const trace = new Trace();
        trace.add(pts);
        trace.add(pending.get(key) || []);
        pending.set(key, trace.points);
        add(id, trace.points);
      }
    } catch {
      localStorage.removeItem(key);
    }
  }
}
function flush(partial = false) {
  if (!mounted || !self || socket?.readyState !== WebSocket.OPEN) return;
  const nowBucket = Math.floor(serverNow() / 60);
  for (const [key, points] of pending) {
    const [member, minute] = key.slice(prefix.length).split(".");
    const bucket = Number(minute);
    if ((!partial && bucket >= nowBucket) || inflight.has(key)) continue;
    const revision = points.at(-1)[0];
    if (send({ type: "archive", member, bucket, points, revision }))
      inflight.set(key, revision);
  }
}
function keepSample(bpm) {
  if (!self || !mounted || leaveRequested) return;
  const t = serverNow();
  if (t <= lastSeen) return;
  const p = [t, bpm, Number(nextBreak)],
    bucket = Math.floor(t / 60);
  nextBreak = false;
  lastSeen = t;
  const key = prefix + self + "." + bucket;
  const points = pending.get(key) || [];
  points.push(p);
  pending.set(key, points);
  try {
    localStorage.setItem(key, JSON.stringify(points));
  } catch {
    status("本机存储已满，正在同步");
  }
  add(self, [p]);
  send({ type: "point", point: p });
  flush();
  schedule();
}
const sensor = new HeartSensor(keepSample, (on, label) => {
  nextBreak = true;
  $("device-state").textContent = label;
  $("device").textContent = on ? "停止共享" : "连接并共享心率";
  if (mounted) {
    send({ type: "device", on });
    if (!on) flush(true);
  }
});
$("device").onclick = async () => {
  if (sensor.active) {
    sensor.stop();
    return;
  }
  if (connectingDevice) return;
  connectingDevice = true;
  $("device").disabled = true;
  $("device-state").textContent = "选择心率设备…";
  try {
    await sensor.connect();
  } catch (e) {
    const label =
      e.name === "NotFoundError"
        ? "已取消连接"
        : !navigator.bluetooth
          ? e.message
          : "手环连接失败，请检查心率广播";
    $("device-state").textContent = label;
  } finally {
    connectingDevice = false;
    $("device").disabled = false;
  }
};

function connect() {
  clearTimeout(reconnectTimer);
  if (!current) return;
  if (!navigator.onLine) {
    $("network").textContent = "网络已断开，等候恢复";
    if (!mounted) $("entry-status").textContent = "等候网络恢复…";
    return;
  }
  const url = new URL("/api/rooms/" + current.code, location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("name", current.name);
  const ws = new WebSocket(url, ["heartmate", current.token]);
  let retryMessage = "";
  socket = ws;
  $("network").textContent = "正在连接房间…";
  ws.onmessage = (e) => {
    if (socket !== ws) return;
    const m = JSON.parse(e.data);
    if (m.type === "refused") {
      if (instance && m.reason === "full") {
        retryMessage = "房间已满，等待空位…";
        return;
      }
      if (instance && m.reason === "closed") {
        const expiredPrefix = "heartmate.samples." + instance + ".";
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith(expiredPrefix)) localStorage.removeItem(key);
        }
      }
      if (m.reason === "closed") forgetSeat(current.token);
      exitRoom(m.message);
      return;
    }
    if (m.type === "welcome") {
      if (instance && instance !== m.session) {
        forgetSeat(current.token);
        exitRoom("上一次房间已结束");
        return;
      }
      instance = m.session;
      started = Math.floor(m.started / 1000);
      offset = m.now - Date.now();
      self = m.id;
      prefix = "heartmate.samples." + instance + ".";
      retry = 0;
      mounted = true;
      historyReady = false;
      sessionStorage.setItem(
        sessionKey,
        JSON.stringify({ ...current, instance }),
      );
      rememberSeat();
      $("lobby").hidden = true;
      $("room").hidden = false;
      $("entry-status").textContent = "";
      $("network").textContent = "已连接房间";
      $("copy-code").textContent = current.code;
      $("device-state").textContent = sensor.active
        ? sensor.device?.name || "手环已连接"
        : "等待连接手环";
      for (const r of m.tail) add(r.id, r.points);
      loadQueue(m.previous || []);
      flush(true);
      if (sensor.active) send({ type: "device", on: true });
      send({ type: "history", after: historyCursor });
      schedule();
    } else if (m.type === "roster") {
      members = m.members.sort(
        (a, b) => Number(b.id === self) - Number(a.id === self),
      );
      buildMembers();
      schedule();
    } else if (m.type === "sync") {
      flush(true);
    } else if (m.type === "left") {
      exitRoom();
    } else if (m.type === "point" || m.type === "archived") {
      add(m.id, m.points || [m.point]);
      schedule();
    } else if (m.type === "history") {
      for (const r of m.rows) add(r.id, r.points);
      if (Number.isSafeInteger(m.cursor)) historyCursor = m.cursor;
      if (m.next !== null) send({ type: "history", after: m.next });
      else historyReady = true;
      schedule();
    } else if (m.type === "ack") {
      const key = prefix + m.member + "." + m.bucket;
      inflight.delete(key);
      const pts = pending.get(key);
      if (pts?.at(-1)[0] === m.revision) {
        pending.delete(key);
        localStorage.removeItem(key);
      }
      if (leaveRequested) finishLeave();
    }
  };
  ws.onclose = (e) => {
    if (socket !== ws) return;
    socket = null;
    inflight.clear();
    if (e.code === 4001) return exitRoom("房间已在另一个页面打开");
    if (!mounted && !instance && retry >= 2)
      return exitRoom("连接失败，请重新进入房间");
    if (!current) return;
    $("network").textContent = retryMessage || "网络已断开，正在重连…";
    if (!mounted)
      $("entry-status").textContent = retryMessage || "正在重新连接…";
    reconnectTimer = setTimeout(
      connect,
      Math.min(10_000, 700 * 2 ** Math.min(retry++, 4)),
    );
  };
}
function exitRoom(message = "") {
  clearTimeout(reconnectTimer);
  releaseSeat();
  const old = socket;
  socket = null;
  mounted = false;
  current = null;
  sensor.stop();
  if (old && old.readyState < 2) old.close();
  sessionStorage.removeItem(sessionKey);
  $("room").hidden = true;
  $("lobby").hidden = false;
  $("enter").disabled = false;
  $("leave").disabled = false;
  $("entry-status").textContent = message;
  $("notice").textContent = "";
  $("export-dialog").close();
  $("export-title").value = "";
  $("rename-dialog").close();
  self = instance = prefix = "";
  started = lastSeen = retry = historyCursor = 0;
  nextBreak = true;
  leaveRequested = false;
  showLeft = false;
  focus = selected = null;
  members = [];
  traces = new Map();
  pending.clear();
  inflight.clear();
  cardViews.clear();
  $("cards").replaceChildren();
  $("legend").replaceChildren();
  $("range").value = "recent";
  preview();
}
function finishLeave() {
  flush(true);
  if (pending.size) return;
  if (!socket) {
    exitRoom();
    return;
  }
  send({ type: "leave" });
}
$("leave").onclick = () => {
  leaveRequested = true;
  $("leave").disabled = true;
  sensor.stop();
  finishLeave();
  if (mounted && pending.size) status("正在补传本机读数…");
};
$("copy-code").onclick = async () => {
  try {
    await navigator.clipboard.writeText(current.code);
    status("已复制房间号");
  } catch {
    status("房间号 " + current.code);
  }
};

$("cancel-rename").onclick = () => $("rename-dialog").close();
$("rename-form").onsubmit = (event) => {
  event.preventDefault();
  const name = $("new-name").value.trim();
  if (!name) return $("new-name").focus();
  current.name = name;
  sessionStorage.setItem(sessionKey, JSON.stringify({ ...current, instance }));
  rememberSeat();
  localStorage.setItem("heartmate.nickname", name);
  $("nickname").value = name;
  send({ type: "rename", name });
  $("rename-dialog").close();
};

function buildMembers() {
  $("legend").replaceChildren();
  $("cards").replaceChildren();
  cardViews.clear();
  for (const m of members) {
    const label = m.name + (m.id === self ? "（我）" : "");
    const swatch = () => {
      const s = node("span", symbols[m.color], "swatch");
      s.style.color = theme().colors[m.color];
      return s;
    };
    const btn = node("button");
    btn.append(swatch(), document.createTextNode(label));
    btn.setAttribute("aria-pressed", focus === m.id);
    btn.onclick = () => {
      focus = focus === m.id ? null : m.id;
      buildMembers();
      schedule();
    };
    $("legend").append(btn);
    const card = node("article", null, "member-card"),
      head = node("header"),
      name = node(m.id === self ? "button" : "strong");
    if (m.id === self) {
      name.className = "member-name";
      name.title = "修改昵称";
      name.onclick = () => {
        $("new-name").value = current.name;
        $("rename-dialog").showModal();
        $("new-name").select();
      };
    }
    name.append(swatch(), document.createTextNode(" " + label));
    const state = node("span", null, "member-state");
    head.append(name, state);
    const reading = node("div", null, "reading"),
      stamp = node("p", null, "meta"),
      canvas = node("canvas");
    canvas.setAttribute("aria-label", m.name + "的心率曲线");
    card.append(head, reading, stamp, canvas);
    $("cards").append(card);
    cardViews.set(m.id, { card, reading, stamp, canvas, state });
  }
  $("count").textContent =
    members.filter((m) => m.online).length + " / 5 人在线";
}

function render() {
  if (!mounted) {
    preview();
    return;
  }
  const now = Math.max(started + 1, serverNow()),
    start = $("range").value === "all" ? started : Math.max(started, now - 600);
  const end = now,
    axisStart = end - start < 60 ? end - 60 : start;
  if (selected !== null && (selected < axisStart || selected > end))
    selected = null;
  const t = theme();
  layout = draw($("total-chart"), members, traces, axisStart, end, {
    focus,
    selected,
  });
  $("period").textContent = hhmm(start) + " – " + hhmm(end) + " · 每分钟刻度";
  $("empty-chart").hidden = [...traces.values()].some((s) => s.points.length);
  $("export").disabled = !historyReady || !$("empty-chart").hidden;
  const info = $("inspector");
  info.replaceChildren();
  if (selected !== null) {
    info.append(node("b", hms(selected)));
    for (const m of members) {
      const p = traces.get(m.id)?.at(selected, axisStart);
      info.append(node("span", m.name + "  " + (p ? p[1] + " BPM" : "无数据")));
    }
  } else info.textContent = "点选时刻查看全员读数";
  let collapsed = 0;
  for (const m of members) {
    const v = cardViews.get(m.id);
    if (!v) continue;
    const latest = traces.get(m.id)?.points.at(-1);
    // Departed members keep their curves in the total chart and the export;
    // only their cards fold away once they have nothing recent to show.
    const stale =
      m.id !== self && !m.online && !(latest && now - latest[0] <= leftAfter);
    if (stale) collapsed++;
    v.card.hidden = stale && !showLeft;
    if (v.card.hidden) continue;
    const online = m.id === self ? sensor.active : m.device && !!socket;
    const fresh = online && latest && now - latest[0] <= 8;
    v.state.textContent = !m.online
      ? "已离开"
      : !online
        ? "未共享"
        : fresh
          ? "共享中"
          : "等待设备读数";
    v.reading.replaceChildren(
      document.createTextNode(fresh ? latest[1] + " " : "— "),
      node("small", "BPM"),
    );
    v.stamp.textContent = latest ? "更新于 " + hms(latest[0]) : "等待心率读数";
    draw(v.canvas, [m], traces, axisStart, end, { small: true, palette: t });
  }
  const toggle = $("toggle-left");
  toggle.hidden = !collapsed;
  toggle.textContent = showLeft
    ? "收起已离开成员"
    : "显示已离开成员（" + collapsed + "）";
  toggle.setAttribute("aria-pressed", showLeft);
}
function schedule() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    render();
  });
}
$("range").onchange = () => {
  selected = null;
  schedule();
};
$("toggle-left").onclick = () => {
  showLeft = !showLeft;
  schedule();
};
$("total-chart").onclick = (e) => {
  if (!layout) return;
  const ratio = (e.offsetX - layout.left) / (layout.right - layout.left);
  selected = Math.round(
    layout.start +
      Math.max(0, Math.min(1, ratio)) * (layout.end - layout.start),
  );
  schedule();
};
$("total-chart").onkeydown = (e) => {
  if (!layout || !["ArrowLeft", "ArrowRight", "Escape"].includes(e.key)) return;
  e.preventDefault();
  selected =
    e.key === "Escape"
      ? null
      : Math.max(
          layout.start,
          Math.min(
            layout.end,
            (selected ?? layout.end) + (e.key === "ArrowLeft" ? -1 : 1),
          ),
        );
  schedule();
};
$("export").onclick = () => {
  $("export-period").textContent =
    hms(started) +
    " – " +
    hms(serverNow()) +
    (pending.size ? " · 含待归档读数" : "");
  $("export-dialog").showModal();
};
$("cancel-export").onclick = () => $("export-dialog").close();
$("export-form").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await exportChart({
      members,
      traces,
      start: started,
      end: serverNow(),
      code: current.code,
      title: $("export-title").value,
      palette: $("export-look").value === "current" ? theme() : themes.light,
      pending: pending.size > 0,
    });
    $("export-dialog").close();
    status("已生成整场 PNG");
  } catch {
    status("图片生成失败，请重试");
  }
};

const demoStart = Math.floor(new Date(2024, 0, 1, 20, 10).getTime() / 1000);
const demoMembers = ["Nene", "Saya", "Hiyori"].map((name, i) => ({
  id: String(i),
  name,
  color: [0, 2, 1][i],
  style: 0,
}));
const demoTraces = new Map();
for (const [i, m] of demoMembers.entries()) {
  const trace = new Trace(),
    points = [];
  for (let s = 0; s <= 300; s += 2) {
    const bpm = Math.round(
      69 +
        7 * i +
        7 * Math.sin(s / 56 + i * 1.8) +
        2.6 * Math.sin(s / 14 + i) +
        0.9 * Math.sin(s / 3 + i * 5) +
        0.7 * Math.cos(s / 2.2),
    );
    points.push([demoStart + s, bpm, 0]);
  }
  trace.add(points);
  demoTraces.set(m.id, trace);
}
function preview() {
  if ($("lobby").hidden) return;
  const labels = $("preview-readings");
  labels.replaceChildren();
  for (const m of demoMembers) {
    const block = node("div"),
      title = node("small", symbols[m.color] + " " + m.name);
    title.style.color = theme().colors[m.color];
    block.append(
      title,
      node("strong", demoTraces.get(m.id).points.at(-1)[1]),
      node("em", "BPM"),
    );
    labels.append(block);
  }
  draw($("preview-chart"), demoMembers, demoTraces, demoStart, demoStart + 300);
}
document.fonts.addEventListener("loadingdone", schedule);
window.addEventListener("appearancechange", () => {
  if (mounted) buildMembers();
  schedule();
});
window.addEventListener("resize", schedule);
window.addEventListener("offline", () => {
  if (!current) return;
  clearTimeout(reconnectTimer);
  const old = socket;
  socket = null;
  inflight.clear();
  if (old && old.readyState < WebSocket.CLOSING) old.close();
  $("network").textContent = "网络已断开，等候恢复";
  if (!mounted) $("entry-status").textContent = "等候网络恢复…";
});
window.addEventListener("online", () => {
  if (current && !socket) connect();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flush(true);
  else schedule();
});
setInterval(() => {
  if (mounted) {
    flush();
    if (leaveRequested) finishLeave();
    schedule();
  }
}, 1000);
preview();
try {
  const saved = JSON.parse(sessionStorage.getItem(sessionKey));
  if (saved?.code && saved.token && saved.name) {
    current = saved;
    instance = saved.instance;
    holdSeat(saved.token);
    $("enter").disabled = true;
    $("entry-status").textContent = "正在恢复房间…";
    connect();
  }
} catch {
  sessionStorage.removeItem(sessionKey);
}
