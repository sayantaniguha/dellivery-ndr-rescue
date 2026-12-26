const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

// Each state sits under one tab. The list shows the tab's name, so every label there can be
// filtered on; the finer state shows on hover and in the chat header.
const GROUPS = {
  active: ["In progress", "info"],
  desk: ["Needs desk", "warn"],
  resolved: ["Resolved", "good"],
  closed: ["Closed", ""],
};
const STATES = {
  OPENED: ["active", "Opened"],
  AWAITING_REPLY: ["active", "Waiting for customer"],
  COLLECTING: ["active", "Collecting details"],
  AWAITING_CONFIRMATION: ["active", "Waiting for a yes"],
  WRITING: ["active", "Updating TMS"],
  RESOLVED: ["resolved", ""],
  OPTED_OUT: ["closed", "Opted out (sent STOP)"],
  CLOSED_POLITELY: ["closed", "Closed after abuse"],
  HANDED_TO_OPS: ["desk", ""],
};
function statusOf(c) {
  if (c.humanTakeover) return { label: "Needs desk", tone: "warn", detail: `Taken over by ${c.takenOverBy}` };
  const [group, detail] = STATES[c.state] || ["", c.state];
  const [label, tone] = GROUPS[group] || [c.state, ""];
  return { label, tone, detail };
}
const REASONS = {
  CUSTOMER_NOT_REACHABLE: "Not reachable",
  ADDRESS_ISSUE: "Address issue",
  COD_NOT_READY: "Cash not ready",
  FUTURE_DELIVERY_REQUESTED: "Later day asked",
  CUSTOMER_REFUSED: "Refused",
};
const ACTIONS = { reattempt: "Re-attempt", address: "Address update", "payment-mode": "Switch to prepaid", rto: "Return to seller", "opt-out": "Opt-out" };
const EVENTS = {
  NDR_RECEIVED: "NDR received",
  CONVERSATION_OPENED: "Chat opened",
  CUSTOMER_REPLIED: "Customer replied",
  OUTCOME_PROPOSED: "Read back to customer",
  CUSTOMER_CONFIRMED: "Customer confirmed",
  TMS_WRITE_SENT: "TMS write sent",
  TMS_WRITE_CONFIRMED: "TMS write confirmed",
  TMS_WRITE_PENDING: "TMS didn't answer, will retry",
  TMS_WRITE_REJECTED: "TMS refused the write",
  TMS_WRITE_FAILED: "TMS write gave up",
  DUPLICATE_PREVENTED: "Duplicate prevented (same Idempotency-Key)",
  RESOLVED: "Resolved",
  REMINDER_SENT: "Reminder sent",
  HANDED_TO_OPS: "Handed to the desk",
  CLOSED_POLITELY: "Closed politely",
  OPTED_OUT: "Customer opted out",
  TAKEN_OVER: "Taken over",
  HANDED_BACK: "Handed back to bot",
  OPS_MESSAGE_SENT: "Desk replied",
};

const state = { status: "", brand: "", reason: "", q: "", selected: location.hash.slice(1) || null, me: null };
const when = (iso) => new Date(iso).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const ago = (iso) => {
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.round(m / 60)}h`;
  return `${Math.round(m / 1440)}d`;
};

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
  if (res.status === 401) {
    showLogin();
    throw new Error("Please log in.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

function showLogin() {
  $("app").classList.add("hidden");
  $("login").classList.remove("hidden");
}

$("login").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").textContent = "";
  const res = await fetch("/api/ops/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ user: $("user").value, password: $("password").value }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    $("login-error").textContent = data.error || "Couldn't log in.";
    return;
  }
  start(data.user);
});

$("logout").addEventListener("click", async () => {
  await fetch("/api/ops/logout", { method: "POST" });
  location.reload();
});

// ---------- metrics ----------
async function loadMetrics() {
  const m = await api("/api/ops/metrics");
  const cards = [
    ["Contacted", m.contacted],
    ["Replied", m.replied],
    ["Resolved", m.resolved],
    ["Rescued", `${m.rescued} (${m.rescuedPct}%)`],
    ["Needs desk", m.needsDesk],
    ["Median time to resolve", m.medianMinutesToResolve === null ? "–" : m.medianMinutesToResolve < 1 ? "under 1 min" : `${m.medianMinutesToResolve} min`],
    ["₹ per rescued shipment", m.cost.perRescueInr === null ? "–" : `₹${m.cost.perRescueInr.toFixed(2)}`],
  ];
  const c = m.cost;
  $("cost").textContent =
    `Cost so far ₹${c.totalInr.toFixed(2)}, target ₹${c.targetInr} per rescue: ` +
    `WhatsApp templates ₹${c.whatsapp.inr.toFixed(2)} (${c.whatsapp.templates} sent), ` +
    `Gemini ₹${c.llm.inr.toFixed(3)} (${c.llm.calls} calls). Replies inside the chat are free; hosting is on free tiers.`;
  $("metrics").replaceChildren(
    ...cards.map(([k, v]) => {
      const card = el("div", "metric");
      card.append(el("div", "v", String(v)), el("div", "k", k));
      return card;
    }),
  );
  fillSelect($("brand"), m.brands, "All brands", (b) => b);
  fillSelect($("reason"), m.reasons, "All reasons", (r) => REASONS[r] || r);
}

function fillSelect(select, values, allLabel, label) {
  const current = select.value;
  if (select.options.length - 1 === values.length) return;
  select.replaceChildren(new Option(allLabel, ""), ...values.map((v) => new Option(label(v), v)));
  select.value = current;
}

// ---------- list ----------
async function loadList() {
  const params = new URLSearchParams();
  for (const k of ["status", "brand", "reason", "q"]) if (state[k]) params.set(k, state[k]);
  const { conversations } = await api(`/api/ops/conversations?${params}`);
  const list = $("list");
  if (!conversations.length) {
    list.replaceChildren(el("div", "empty", "No conversations match."));
    return;
  }
  list.replaceChildren(
    ...conversations.map((c) => {
      const item = el("button", `item${c.id === state.selected ? " on" : ""}`);
      item.type = "button";
      const st = statusOf(c);
      const badge = el("span", `badge ${st.tone}`, st.label);
      if (st.detail) badge.title = st.detail;
      const line1 = el("div", "line1");
      line1.append(el("span", "name", `${c.customerName} · ${c.awb}`), badge);
      const line2 = el("div", "line2", `${c.brand} · ${REASONS[c.reasonCode] || c.reasonCode} · ${c.city} · ${ago(c.updatedAt)}${c.humanTakeover ? ` · with ${c.takenOverBy}` : ""}`);
      item.append(line1, line2);
      if (c.lastMessage) item.append(el("div", "last", `${c.lastMessage.author === "customer" ? "Customer: " : ""}${c.lastMessage.text}`));
      item.addEventListener("click", () => select(c.id));
      return item;
    }),
  );
}

function select(id) {
  state.selected = id;
  history.replaceState(null, "", `#${id}`);
  document.body.classList.add("viewing");
  window.scrollTo(0, 0);
  document.querySelectorAll(".item").forEach((n) => n.classList.remove("on"));
  loadDetail().catch(showError);
  loadList().catch(() => {});
}

// On a phone the open chat covers the list; this goes back to it.
$("back").addEventListener("click", () => {
  state.selected = null;
  history.replaceState(null, "", location.pathname);
  document.body.classList.remove("viewing");
  $("detail").classList.add("hidden");
  $("no-detail").classList.remove("hidden");
  loadList().catch(showError);
});

// ---------- detail ----------
let lastThreadKey = "";
async function loadDetail() {
  if (!state.selected) return;
  let d;
  try {
    d = await api(`/api/ops/conversations/${encodeURIComponent(state.selected)}`);
  } catch (err) {
    $("detail").classList.add("hidden");
    $("no-detail").classList.remove("hidden");
    $("no-detail").textContent = err.message;
    return;
  }
  $("no-detail").classList.add("hidden");
  $("detail").classList.remove("hidden");

  const st = statusOf(d);
  $("d-awb").textContent = `${d.ndr.awb} · ${d.ndr.brand}`;
  $("d-state").textContent = st.detail ? `${st.label} · ${st.detail}` : st.label;
  $("d-state").className = `badge ${st.tone}`;
  $("takeover").classList.toggle("hidden", d.humanTakeover || d.state === "OPTED_OUT");
  $("handback").classList.toggle("hidden", !d.humanTakeover);
  $("reply").classList.toggle("hidden", d.state === "OPTED_OUT");

  const n = d.ndr;
  $("d-facts").textContent =
    `${n.customerName} · ${n.phone} · ${n.city} ${n.pincode} · COD ₹${n.codAmount} · ${REASONS[n.reasonCode] || n.reasonCode}, attempt ${n.attemptNo}` +
    `${n.courierRemark ? ` · courier: "${n.courierRemark}"` : ""} · language ${d.language || "–"} · ${d.channel === "eval" ? "test API" : "web chat"}`;
  const r = d.brandRules;
  const notAllowed = Object.keys(ACTIONS).filter((a) => a !== "opt-out" && !r.actions.includes(a));
  $("d-rules").textContent =
    `${n.brand} rules: ${r.tone} tone · languages ${r.languages.join(", ")}` +
    (notAllowed.length ? ` · to the desk: ${notAllowed.map((a) => ACTIONS[a]).join(", ")}` : " · bot may do everything");
  const outcome = d.outcome || d.pendingOutcome;
  $("d-outcome").textContent = outcome ? `${d.outcome ? "Outcome" : "Proposed"}: ${ACTIONS[outcome.action] || outcome.action} ${describe(outcome.payload)}` : "";

  // Re-render the thread only when it changed, so the scroll position isn't lost every refresh.
  const key = `${d.messages.length}:${d.messages.at(-1)?.id}`;
  if (key !== lastThreadKey) {
    lastThreadKey = key;
    const thread = $("d-thread");
    thread.replaceChildren(
      ...d.messages.map((m) => {
        if (m.author === "system") return el("div", "sys", `${m.text} · ${when(m.at)}`);
        const b = el("div", `bubble ${m.author}`);
        b.append(el("div", "who", m.author === "customer" ? n.customerName : m.author === "ops" ? `Desk (${m.by})` : "Bot"));
        b.append(document.createTextNode(m.text));
        b.append(el("div", "time", when(m.at)));
        return b;
      }),
    );
    thread.scrollTop = thread.scrollHeight;
  }

  $("d-timeline").replaceChildren(
    ...d.timeline.map((e) => {
      const cls = e.type === "DUPLICATE_PREVENTED" ? "dup" : e.type === "TMS_WRITE_CONFIRMED" || e.type === "RESOLVED" ? "ok" : "";
      const li = el("li", cls);
      li.append(el("div", "ev", (EVENTS[e.type] || e.type) + detailText(e)), el("div", "t", when(e.at)));
      return li;
    }),
  );
  $("d-writes").replaceChildren(
    ...(d.writes.length
      ? d.writes.map((w) => {
          const li = el("li", w.status === "confirmed" ? "ok" : "");
          li.append(el("div", "ev", `${ACTIONS[w.action] || w.action}: ${w.status}${w.attempts > 1 ? ` after ${w.attempts} rounds` : ""}`), el("div", "t", describe(w.payload)));
          return li;
        })
      : [el("li", "", "None yet")]),
  );
}

function describe(payload) {
  if (!payload) return "";
  if (payload.date) return `${payload.date}${payload.slot ? `, ${payload.slot}` : ""}`;
  if (payload.pincode) return [payload.line1, payload.landmark, payload.city, payload.pincode].filter(Boolean).join(", ");
  if (payload.mode) return ""; // "Switch to prepaid" already says it
  if (payload.reason) return payload.reason;
  return "";
}

function detailText(e) {
  const d = e.data || {};
  const bits = [];
  if (d.action) bits.push(ACTIONS[d.action] || d.action);
  if (d.intent) bits.push(`intent ${d.intent}${d.source ? ` (${d.source})` : ""}`);
  if (d.by) bits.push(d.by);
  if (d.reason) bits.push(d.reason);
  if (d.code) bits.push(d.code);
  if (d.source && !d.intent) bits.push(`via ${d.source}`);
  return bits.length ? ` · ${bits.join(" · ")}` : "";
}

async function act(path, body) {
  $("reply-error").textContent = "";
  try {
    await api(`/api/ops/conversations/${encodeURIComponent(state.selected)}/${path}`, { method: "POST", body: JSON.stringify(body || {}) });
  } catch (err) {
    $("reply-error").textContent = err.message;
  }
  await Promise.all([loadDetail(), loadList(), loadMetrics()]).catch(() => {});
}

$("takeover").addEventListener("click", () => act("takeover"));
$("handback").addEventListener("click", () => act("handback"));
$("reply").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("reply-text").value.trim();
  if (!text) return;
  $("reply-text").value = "";
  await act("messages", { text });
});
$("reply-text").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("reply").requestSubmit();
  }
});

// ---------- filters ----------
$("tabs").addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  state.status = button.dataset.status;
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b === button));
  loadList().catch(showError);
});
$("brand").addEventListener("change", (e) => ((state.brand = e.target.value), loadList().catch(showError)));
$("reason").addEventListener("change", (e) => ((state.reason = e.target.value), loadList().catch(showError)));
let searchTimer;
$("search").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => ((state.q = e.target.value.trim()), loadList().catch(showError)), 250);
});

function showError(err) {
  console.warn(err);
}

let timers = [];
function start(user) {
  state.me = user;
  $("me").textContent = `Logged in as ${user}`;
  $("login").classList.add("hidden");
  $("app").classList.remove("hidden");
  timers.forEach(clearInterval);
  loadMetrics().catch(showError);
  loadList().catch(showError);
  loadDetail().catch(showError);
  document.body.classList.toggle("viewing", Boolean(state.selected));
  timers = [
    setInterval(() => loadList().catch(() => {}), 5000),
    setInterval(() => loadMetrics().catch(() => {}), 10000),
    setInterval(() => loadDetail().catch(() => {}), 3000),
  ];
}

window.addEventListener("hashchange", () => {
  const id = location.hash.slice(1);
  if (id && id !== state.selected) select(id);
});

fetch("/api/ops/me").then(async (res) => {
  if (res.ok) start((await res.json()).user);
  else showLogin();
});
