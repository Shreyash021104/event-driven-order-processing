// Customer order tracking page. Renders everything with textContent (never
// innerHTML), so order data can never run as code. Polls every 2 seconds
// while the order is still moving and stops once it is final.
"use strict";

const STEPS = [
  { status: "placed", label: "Placed" },
  { status: "stock_reserved", label: "Reserved" },
  { status: "paid", label: "Paid" },
  { status: "shipped", label: "Shipped" },
  { status: "completed", label: "Complete" },
];
const HEADLINES = {
  placed: "We have your order",
  stock_reserved: "Your items are reserved",
  paid: "Payment received, preparing to ship",
  shipped: "On its way",
  completed: "Order complete",
  failed: "We could not complete this order",
  cancelled: "This order was cancelled",
};
const POLL_MS = 2000;

const $ = (id) => document.getElementById(id);
let timer = null;
let current = null; // { orderId, email }

function el(tag, text, cls) {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

const money = (c) => (typeof c === "number" ? `$${(c / 100).toFixed(2)}` : "-");
const when = (iso) => (iso ? new Date(iso).toLocaleString() : "-");

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return when(iso);
}

function render(v) {
  $("result").hidden = false;
  $("r-id").textContent = v.orderId;
  $("r-headline").textContent = HEADLINES[v.status] || v.status;
  const reason = $("r-reason");
  if (v.status === "failed" || v.status === "cancelled") {
    reason.hidden = false;
    reason.textContent = v.status === "failed" ? `Stopped at ${v.failedStep || "a step"}: ${v.statusReason || "unknown reason"}` : `Reason: ${v.statusReason || "not given"}`;
  } else {
    reason.hidden = true;
  }

  const badge = $("r-badge");
  badge.textContent = v.final ? v.status : "in progress";
  badge.className = `badge b-${v.status === "completed" ? "ok" : v.status === "failed" ? "bad" : v.status === "cancelled" ? "warn" : "info"}`;

  // Progress: done up to the furthest step reached. For a failed or
  // cancelled order, show how far it got before it stopped.
  const reachedIdx = (() => {
    if (v.status === "completed") return 4;
    const seen = new Set(v.history.map((h) => h.event));
    if (seen.has("shipping.dispatched")) return 3;
    if (seen.has("payment.completed")) return 2;
    if (seen.has("stock.reserved")) return 1;
    return 0;
  })();
  const stopped = v.status === "failed" || v.status === "cancelled";
  const steps = $("r-steps");
  steps.replaceChildren(
    ...STEPS.map((s, i) => {
      const li = el("li", s.label);
      li.className = i <= reachedIdx ? (stopped ? "done stopped" : "done") : i === reachedIdx + 1 && !stopped ? "next" : "todo";
      if (i <= reachedIdx) li.setAttribute("aria-label", `${s.label}: done`);
      return li;
    })
  );

  $("r-money").textContent = v.money;
  $("r-ship").textContent = v.trackingNumber
    ? v.shipmentCancelRequested
      ? `Recalled (was ${v.trackingNumber})`
      : `Tracking ${v.trackingNumber}`
    : stopped
      ? "Not shipped"
      : "Not shipped yet";
  $("r-total").textContent = money(v.totalCents);
  $("r-placed").textContent = when(v.placedAt);

  $("r-items").replaceChildren(
    ...(v.items.length
      ? v.items.map((l) => el("li", `${l.quantity} x ${l.sku} at ${money(l.unitPriceCents)}`))
      : [el("li", "Item details not received yet")])
  );
  $("r-history").replaceChildren(
    ...v.history.map((h) => {
      const li = el("li");
      li.append(el("time", new Date(h.at).toLocaleTimeString()), el("span", h.text));
      return li;
    })
  );
  $("r-fresh").textContent = v.final
    ? `Final. Last update ${ago(v.asOf)}.`
    : `Updating live. Last update ${ago(v.asOf)}; this page reads a copy that can trail the order by about a second.`;
}

async function lookup() {
  if (!current) return;
  let res;
  try {
    res = await fetch("/track", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(current),
    });
  } catch {
    $("form-msg").textContent = "Could not reach the tracking service. Retrying.";
    schedule();
    return;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    $("result").hidden = true;
    $("form-msg").textContent = body.error || `Lookup failed (${res.status}).`;
    // A brand-new order may not have reached the read model yet: retry a few times.
    if (res.status === 404 && current.retries-- > 0) schedule();
    return;
  }
  $("form-msg").textContent = "";
  render(body);
  if (!body.final) schedule();
}

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(lookup, POLL_MS);
}

$("lookup").addEventListener("submit", (e) => {
  e.preventDefault();
  const orderId = $("order-id").value.trim();
  const email = $("email").value.trim();
  if (!orderId || !email) {
    $("form-msg").textContent = "Enter both the order id and the email.";
    return;
  }
  clearTimeout(timer);
  current = { orderId, email, retries: 3 };
  $("form-msg").textContent = "Looking up...";
  // retries is client-side only; the server ignores unknown fields.
  lookup();
});

// Prefill the order id (never the email) from ?order=<id>, e.g. a link in a confirmation.
const pre = new URLSearchParams(location.search).get("order");
if (pre) $("order-id").value = pre;
