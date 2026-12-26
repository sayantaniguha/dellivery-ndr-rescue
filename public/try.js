const form = document.getElementById("try-form");
const button = document.getElementById("try-btn");
const error = document.getElementById("try-error");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  error.textContent = "";
  button.disabled = true;
  button.textContent = "Creating…";
  try {
    const res = await fetch("/api/try/ndr", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason_code: form.reason_code.value, language: form.language.value, brand: form.brand.value || undefined }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
    document.getElementById("result-awb").textContent = data.awb;
    document.getElementById("chat-link").href = data.chatUrl;
    document.getElementById("console-link").href = `/console#${data.conversationId}`;
    document.getElementById("result").classList.remove("hidden");
  } catch (err) {
    error.textContent = err.message;
  } finally {
    button.disabled = false;
    button.textContent = "Create another test NDR";
  }
});
