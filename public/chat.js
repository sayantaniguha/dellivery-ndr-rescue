const token = location.pathname.split("/").pop();
const thread = document.getElementById("thread");
const form = document.getElementById("composer");
const input = document.getElementById("text");
let lastId = 0;
let sending = false;

const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const nearBottom = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight < 80;

function bubble(m, pending = false) {
  const div = document.createElement("div");
  div.className = `bubble ${m.from}${pending ? " pending" : ""}`;
  if (m.from === "desk") {
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = "Support desk";
    div.append(who);
  }
  div.append(document.createTextNode(m.text));
  const t = document.createElement("div");
  t.className = "time";
  t.textContent = pending ? "sending…" : time(m.at);
  div.append(t);
  return div;
}

function notice(text) {
  const div = document.createElement("div");
  div.className = "notice";
  div.textContent = text;
  thread.append(div);
}

async function refresh() {
  const res = await fetch(`/api/chat/${token}?after=${lastId}`);
  if (res.status === 404) {
    thread.replaceChildren();
    notice("This chat link isn't valid.");
    form.classList.add("hidden");
    return false;
  }
  if (!res.ok) return true;
  const data = await res.json();
  document.getElementById("brand").textContent = data.brand;
  document.getElementById("avatar").textContent = data.brand.slice(0, 1).toUpperCase();
  document.getElementById("sub").textContent = `Order ${data.awb} · delivered by Dellivery`;
  if (data.messages.length) {
    const stick = nearBottom() || lastId === 0;
    thread.querySelectorAll(".pending, .typing").forEach((el) => el.remove());
    for (const m of data.messages) thread.append(bubble(m));
    lastId = data.messages.at(-1).id;
    if (stick) thread.scrollTop = thread.scrollHeight;
  }
  return true;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || sending) return;
  sending = true;
  input.value = "";
  thread.append(bubble({ from: "me", text }, true));
  const typing = document.createElement("div");
  typing.className = "typing";
  typing.textContent = "typing…";
  thread.append(typing);
  thread.scrollTop = thread.scrollHeight;
  try {
    const res = await fetch(`/api/chat/${token}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      thread.querySelectorAll(".pending, .typing").forEach((el) => el.remove());
      notice(data.error || "Your message didn't go through. Please try again.");
      input.value = text;
    }
    await refresh();
  } finally {
    thread.querySelectorAll(".typing").forEach((el) => el.remove());
    sending = false;
  }
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  }
});

(async () => {
  if (!(await refresh())) return;
  // New messages from the desk, reminders and late TMS confirmations arrive without the customer typing.
  setInterval(() => {
    if (!sending) refresh().catch(() => {});
  }, 3000);
})();
