// Operator sign-in. Sends the token once; the server answers with an
// HttpOnly session cookie, so this script never stores the token.
"use strict";

(function () {
  const form = document.getElementById("form");
  const input = document.getElementById("token");
  const button = document.getElementById("go");
  const msg = document.getElementById("msg");

  // Already signed in (or auth switched off): go straight to the dashboard.
  fetch("/auth/session", { headers: { Accept: "application/json" } })
    .then((r) => r.json())
    .then((s) => {
      if (s.authenticated) location.replace("/dashboard/");
    })
    .catch(() => {});

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const token = input.value.trim();
    if (!token) {
      msg.textContent = "Enter the operator token.";
      return;
    }
    button.disabled = true;
    msg.textContent = "";
    try {
      const res = await fetch("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (res.ok) {
        input.value = "";
        location.replace("/dashboard/");
        return;
      }
      const body = await res.json().catch(() => ({}));
      msg.textContent = body.error || "Sign-in failed (HTTP " + res.status + ").";
      input.select();
    } catch (e) {
      msg.textContent = "The order service is not reachable.";
    } finally {
      button.disabled = false;
    }
  });
})();
