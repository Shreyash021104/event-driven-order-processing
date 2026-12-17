// Saga dashboard. Plain browser JavaScript, no build step, no third-party code.
// Every piece of server data is rendered with textContent (never innerHTML),
// because notes can carry customer-supplied text such as cancel reasons.
"use strict";

(function () {
  const SCENARIOS = [
    { id: "happy", label: "Happy path", items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1999 }] },
    { id: "payment-fails", label: "Payment fails", faults: { payment: true }, items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1999 }] },
    { id: "shipping-fails", label: "Shipping fails", faults: { shipping: true }, items: [{ sku: "GADGET", quantity: 1, unitPriceCents: 4999 }] },
    { id: "payment-hangs", label: "Payment hangs (deadline)", faults: { stall: "payment" }, items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1999 }] },
    { id: "out-of-stock", label: "Out of stock", items: [{ sku: "OUT", quantity: 1, unitPriceCents: 500 }] },
    { id: "payment-crashes", label: "Payment crashes (dead letter)", faults: { crash: "payment" }, items: [{ sku: "WIDGET", quantity: 1, unitPriceCents: 1999 }] },
  ];
  const TERMINAL = new Set(["completed", "failed", "cancelled"]);
  const FEED_MAX = 60;

  const $ = (id) => document.getElementById(id);
  const orders = new Map(); // id -> order row
  const seenEvents = new Set(); // saga_log ids already shown (backlog and live can overlap)
  let selected = null;
  let statsTimer = null;
  let detailTimer = null;

  function el(tag, opts, children) {
    const node = document.createElement(tag);
    if (opts) {
      if (opts.cls) node.className = opts.cls;
      if (opts.text !== undefined) node.textContent = String(opts.text);
      if (opts.title) node.title = opts.title;
    }
    for (const c of children || []) node.append(c);
    return node;
  }

  const short = (id) => String(id).slice(0, 8);
  const money = (cents) => "$" + (Number(cents) / 100).toFixed(2);
  const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false });
  function ms(n) {
    if (n === null || n === undefined) return "-";
    return n < 1000 ? n + " ms" : (n / 1000).toFixed(n < 10000 ? 2 : 1) + " s";
  }
  function pair(a, b) {
    // "491 / 655 ms" rather than "491 ms / 655 ms", so the tile stays on one line
    if (a < 1000 && b < 1000) return a + " / " + b + " ms";
    return (a / 1000).toFixed(1) + " / " + (b / 1000).toFixed(1) + " s";
  }
  function ago(iso) {
    const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return s + "s ago";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    return Math.floor(s / 3600) + "h ago";
  }

  async function api(path, init) {
    const res = await fetch(path, Object.assign({ headers: { "Content-Type": "application/json" } }, init));
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) {
      // Session expired or the token was rotated: back to sign-in.
      location.replace("/login/");
      throw new Error("operator sign-in required");
    }
    if (!res.ok) {
      const detail = Array.isArray(body.details) ? ": " + body.details.join("; ") : "";
      throw new Error((body.error || "HTTP " + res.status) + detail);
    }
    return body;
  }

  // ---- stats tiles ----
  async function loadStats() {
    try {
      const s = await api("/stats");
      $("t-inflight").textContent = s.inFlight;
      $("t-completed").textContent = s.byStatus.completed;
      $("t-failed").textContent = s.byStatus.failed;
      $("t-cancelled").textContent = s.byStatus.cancelled;
      $("t-latency").textContent = s.completion.count ? pair(s.completion.p50Ms, s.completion.p95Ms) : "-";
      $("t-comp").textContent = s.compensationsTriggered;
      $("t-timeouts").textContent = s.timeouts;
      for (const step of ["inventory", "payment", "shipping"]) {
        const st = s.steps && s.steps[step];
        $("s-" + step).textContent = st && st.count ? pair(st.p50Ms, st.p95Ms) : "-";
      }
    } catch (e) {
      /* tiles keep their last values; the connection badge shows outages */
    }
  }
  function scheduleStats() {
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = null;
      loadStats();
    }, 400);
  }

  // ---- orders table ----
  async function loadOrders() {
    const status = $("status-filter").value;
    const body = await api("/orders" + (status ? "?status=" + encodeURIComponent(status) : ""));
    orders.clear();
    for (const o of body.orders) orders.set(o.id, o);
    renderOrders();
  }

  function renderOrders(flashId) {
    const tbody = $("orders");
    const filter = $("status-filter").value;
    const rows = [...orders.values()]
      .filter((o) => !filter || o.status === filter)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 50);
    tbody.replaceChildren(
      ...rows.map((o) => {
        const tr = el("tr", { cls: (o.id === selected ? "sel " : "") + (o.id === flashId ? "flash" : "") }, [
          el("td", { cls: "id", text: short(o.id), title: o.id }),
          el("td", { text: o.customer_email }),
          el("td", { cls: "num", text: money(o.total_cents) }),
          el("td", {}, [el("span", { cls: "pill s-" + o.status, text: o.status + (o.failed_step ? " @ " + o.failed_step : "") })]),
          el("td", { text: ago(o.created_at), title: o.created_at }),
        ]);
        tr.tabIndex = 0;
        tr.addEventListener("click", () => select(o.id));
        tr.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") select(o.id);
        });
        return tr;
      })
    );
    $("orders-empty").hidden = rows.length > 0;
  }

  // ---- order detail + timeline ----
  function select(id) {
    selected = id;
    renderOrders();
    loadDetail();
  }

  async function loadDetail() {
    if (!selected) return;
    const id = selected;
    let body;
    try {
      body = await api("/orders/" + encodeURIComponent(id));
    } catch (e) {
      $("detail").replaceChildren(el("p", { cls: "empty", text: "Could not load order: " + e.message }));
      return;
    }
    if (selected !== id) return; // user clicked another order meanwhile
    const o = body.order;
    orders.set(o.id, Object.assign(orders.get(o.id) || {}, o));

    const facts = el("dl", {}, [
      el("dt", { text: "Order" }), el("dd", { text: o.id }),
      el("dt", { text: "Customer" }), el("dd", { text: o.customer_email }),
      el("dt", { text: "Items" }), el("dd", { text: o.items.map((i) => i.quantity + " x " + i.sku).join(", ") }),
      el("dt", { text: "Total" }), el("dd", { text: money(o.total_cents) }),
      el("dt", { text: "Status" }), el("dd", {}, [el("span", { cls: "pill s-" + o.status, text: o.status })]),
    ]);
    if (o.failure_reason) facts.append(el("dt", { text: "Reason" }), el("dd", { text: o.failure_reason }));
    if (o.deadline_at && !TERMINAL.has(o.status)) {
      facts.append(el("dt", { text: "Step deadline" }), el("dd", { text: clock(o.deadline_at) }));
    }

    const timeline = el(
      "ol",
      { cls: "timeline" },
      body.timeline.map((step) =>
        el("li", { cls: "k-" + step.kind }, [
          el("span", { cls: "ev", text: step.event }),
          el("span", { cls: "t", text: "+" + ms(step.sincePlacedMs) + (step.sincePreviousMs ? " (step " + ms(step.sincePreviousMs) + ")" : "") }),
          el("span", { cls: "note", text: step.note || "" }),
        ])
      )
    );

    const children = [facts, timeline];
    if (!TERMINAL.has(o.status)) {
      const btn = el("button", { cls: "danger", text: "Cancel order" });
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api("/orders/" + encodeURIComponent(o.id) + "/cancel", {
            method: "POST",
            body: JSON.stringify({ reason: "cancelled from dashboard" }),
          });
        } catch (e) {
          btn.disabled = false;
          $("launch-msg").textContent = "Cancel failed: " + e.message;
        }
      });
      children.push(el("div", { cls: "actions" }, [btn]));
    }
    $("detail").replaceChildren(...children);
  }

  function scheduleDetail() {
    if (detailTimer) return;
    detailTimer = setTimeout(() => {
      detailTimer = null;
      loadDetail();
    }, 150);
  }

  // ---- live feed ----
  function addFeedItem(e) {
    const feed = $("feed");
    const li = el("li", {}, [
      el("span", { cls: "ts", text: clock(e.at) }),
      el("span", { cls: "oid", text: short(e.orderId), title: e.orderId }),
      el("span", { cls: "ev", text: e.event }),
      el("span", { cls: "note", text: e.note || "" }),
    ]);
    li.addEventListener("click", () => select(e.orderId));
    feed.prepend(li);
    while (feed.children.length > FEED_MAX) feed.lastChild.remove();
  }

  function onSaga(e) {
    if (seenEvents.has(e.id)) return;
    seenEvents.add(e.id);
    burstSaw(e);
    if (seenEvents.size > 5000) seenEvents.delete(seenEvents.values().next().value);
    addFeedItem(e);
    const known = orders.get(e.orderId);
    if (known && !(TERMINAL.has(e.status) && known.status !== e.status)) {
      known.status = e.status;
      renderOrders(e.orderId);
    } else {
      // New order, or one that just finished (its failed step / reason changed): reload the list.
      loadOrders().catch(() => {});
    }
    if (e.orderId === selected) scheduleDetail();
    scheduleStats();
  }

  function setConn(state, text) {
    const c = $("conn");
    c.className = "conn conn-" + state;
    c.textContent = text;
  }

  function connect(cursor) {
    // `after` is only used for the first connection; on automatic reconnects
    // the browser sends Last-Event-ID, which the server prefers.
    const es = new EventSource("/events/stream?after=" + encodeURIComponent(cursor));
    es.addEventListener("hello", () => setConn("live", "live"));
    es.addEventListener("saga", (m) => onSaga(JSON.parse(m.data)));
    es.addEventListener("resync", () => {
      loadOrders().catch(() => {});
      loadStats();
      scheduleDetail();
    });
    es.onerror = () => {
      // EventSource retries by itself and sends Last-Event-ID on reconnect.
      setConn(es.readyState === EventSource.CLOSED ? "down" : "wait", es.readyState === EventSource.CLOSED ? "disconnected" : "reconnecting");
      if (es.readyState === EventSource.CLOSED) {
        // A closed stream can also mean the session ended; checkSession redirects if so.
        checkSession();
        // Gave up (e.g. a 503 when the server is full): start again later from the newest id we saw.
        const last = [...seenEvents].reduce((a, b) => (BigInt(a) >= BigInt(b) ? a : b), cursor);
        setTimeout(() => connect(last), 5000);
      }
    };
  }

  // ---- dead-letter queues ----
  // Counts are polled (a few cheap broker calls); the selected queue's
  // messages are re-read whenever its count changes or after an action.
  let dlqSelected = null;
  let dlqCounts = {};
  let dlqTimer = null;

  async function loadDeadLetters() {
    let body;
    try {
      body = await api("/dead-letters");
    } catch (e) {
      $("t-dead").textContent = "-";
      return;
    }
    $("t-dead").textContent = body.total;
    const changed = body.queues.some((q) => dlqCounts[q.queue] !== q.count);
    dlqCounts = Object.fromEntries(body.queues.map((q) => [q.queue, q.count]));
    if (!dlqSelected) {
      const firstWithMessages = body.queues.find((q) => q.count > 0);
      if (firstWithMessages) dlqSelected = firstWithMessages.queue;
    }
    $("dlq-queues").replaceChildren(
      ...body.queues.map((q) => {
        const b = el("button", {
          cls: (q.count > 0 ? "has " : "") + (q.queue === dlqSelected ? "sel" : ""),
          text: q.queue + ".dead: " + (q.count === null ? "n/a" : q.count),
          title: q.count === null ? "queue not created yet (service never started)" : "show messages",
        });
        b.addEventListener("click", () => {
          dlqSelected = q.queue;
          loadDeadLetters();
          loadDeadLetterList();
        });
        return b;
      })
    );
    if (changed) loadDeadLetterList();
  }

  async function loadDeadLetterList() {
    const list = $("dlq-list");
    if (!dlqSelected) return;
    const queue = dlqSelected;
    let body;
    try {
      body = await api("/dead-letters/" + encodeURIComponent(queue) + "?limit=20");
    } catch (e) {
      list.replaceChildren(el("p", { cls: "empty", text: "Could not read " + queue + ".dead: " + e.message }));
      return;
    }
    if (dlqSelected !== queue) return;
    if (body.messages.length === 0) {
      list.replaceChildren(el("p", { cls: "empty", text: queue + ".dead is empty." }));
      return;
    }
    const replayAll = el("button", { text: "Replay all " + body.count + " to " + queue });
    replayAll.addEventListener("click", () => dlqAction(queue, "replay", { all: true }, replayAll));
    const head = el("div", { cls: "dlq-head" }, [
      el("span", { cls: "muted", text: "Showing " + body.messages.length + " of " + body.count + " in " + queue + ".dead, oldest first" }),
      replayAll,
    ]);
    list.replaceChildren(
      head,
      ...body.messages.map((m) => {
        const replay = el("button", { text: "Replay" });
        replay.addEventListener("click", () => dlqAction(queue, "replay", { messageIds: [m.messageId] }, replay));
        const discard = el("button", { cls: "danger", text: "Discard" });
        discard.addEventListener("click", () => {
          if (window.confirm("Discard this message for good? It will not be processed.")) {
            dlqAction(queue, "discard", { messageIds: [m.messageId] }, discard);
          }
        });
        const order = el("span", { cls: "meta", text: m.orderId ? "order " + short(m.orderId) : "no order id", title: m.orderId || "" });
        if (m.orderId) {
          order.style.cursor = "pointer";
          order.addEventListener("click", () => select(m.orderId));
        }
        return el("div", { cls: "dlq-item" }, [
          el("div", { cls: "row" }, [
            el("span", { cls: "ev", text: m.eventName || m.routingKey }),
            order,
            el("span", { cls: "meta", text: m.attempts + " attempts" + (m.replayCount ? ", replayed " + m.replayCount + "x before" : "") }),
            el("span", { cls: "meta", text: m.deadAt ? "parked " + ago(m.deadAt) : "" }),
          ]),
          el("span", { cls: "reason", text: m.reason }),
          el("details", {}, [el("summary", { text: "Message body (" + m.sizeBytes + " bytes)" }), el("pre", { text: m.body })]),
          el("div", { cls: "actions" }, [replay, discard]),
        ]);
      })
    );
  }

  async function dlqAction(queue, action, selection, btn) {
    btn.disabled = true;
    try {
      const r = await api("/dead-letters/" + encodeURIComponent(queue) + "/" + action, {
        method: "POST",
        body: JSON.stringify(selection),
      });
      const n = action === "replay" ? r.replayed.length : r.discarded.length;
      $("dlq-msg").textContent =
        (action === "replay" ? "Replayed " : "Discarded ") + n + " message(s)" + (action === "replay" ? " to " + queue + "." : " from " + queue + ".dead.");
    } catch (e) {
      $("dlq-msg").textContent = action + " failed: " + e.message;
      btn.disabled = false;
    }
    await loadDeadLetters();
    await loadDeadLetterList();
  }

  function startDeadLetterPolling() {
    if (dlqTimer) return;
    loadDeadLetters();
    dlqTimer = setInterval(() => {
      if (!document.hidden) loadDeadLetters();
    }, 3000);
  }


  // ---- alerts ----
  // The order service checks the system every few seconds (dead letters,
  // orders past their deadline, outbox backlog, failure rate, broker). This
  // banner shows what is firing now and what was sent to the webhook.
  let alertsTimer = null;
  const RULE_TITLES = {
    dead_letters: "Dead letters",
    orders_past_deadline: "Orders past deadline",
    outbox_backlog: "Outbox backlog",
    failure_rate: "High failure rate",
    broker_unreachable: "Broker unreachable",
  };
  const DELIVERY_TEXT = { delivered: "sent", pending: "sending", failed: "not delivered", off: "no webhook" };

  async function loadAlerts() {
    let a;
    try {
      a = await api("/alerts");
    } catch (e) {
      $("alerts-meta").textContent = "could not load alerts: " + e.message;
      return;
    }
    const box = $("alerts");
    box.classList.toggle("firing", a.firing.length > 0);
    box.classList.toggle("pending", a.firing.length === 0 && a.pending.length > 0);
    $("alerts-title").textContent = !a.enabled
      ? "Alerts off"
      : a.firing.length
        ? a.firing.length + (a.firing.length === 1 ? " alert firing" : " alerts firing")
        : "No alerts firing";
    const webhook = a.webhook.configured
      ? "webhook to " + a.webhook.host + (a.webhook.signed ? " (signed)" : " (unsigned)")
      : "no webhook (set ALERT_WEBHOOK_URL to get Slack or Mattermost messages)";
    $("alerts-meta").textContent = a.enabled ? "checked every " + Math.round(a.rules.intervalMs / 1000) + " s · " + webhook : "ALERTS_ENABLED=false";
    const rows = a.firing
      .map((x) => ({ x, sev: x.severity, label: x.severity }))
      .concat(a.pending.map((x) => ({ x, sev: "pending", label: "pending" })));
    $("alert-list").replaceChildren(
      ...rows.map(({ x, sev, label }) =>
        el("li", {}, [
          el("span", { cls: "sev sev-" + sev, text: label }),
          el("span", { cls: "what" }, [el("b", { text: (RULE_TITLES[x.rule] || x.rule) + ": " }), document.createTextNode(x.summary)]),
          el("span", { cls: "when", text: "since " + ago(x.since), title: new Date(x.since).toLocaleString() }),
        ])
      )
    );
    $("alerts-history-title").textContent = "Recent notifications (" + a.recent.length + ")";
    $("alert-recent").replaceChildren(
      ...(a.recent.length
        ? a.recent.map((n) =>
            el("li", {}, [
              el("span", { cls: "muted", text: clock(n.at) }),
              el("span", { cls: "st-" + n.status, text: n.status }),
              el("span", { text: n.key }),
              el("span", {
                cls: "dl-" + n.delivery,
                text: DELIVERY_TEXT[n.delivery] + (n.delivery !== "off" && n.attempts > 1 ? " after " + n.attempts + " tries" : "") + (n.lastError && n.delivery !== "delivered" ? " (" + n.lastError + ")" : ""),
              }),
            ])
          )
        : [el("li", { cls: "muted", text: "Nothing has fired yet." })])
    );
  }

  function startAlertPolling() {
    if (alertsTimer) return;
    loadAlerts();
    alertsTimer = setInterval(() => {
      if (!document.hidden) loadAlerts();
    }, 5000);
  }

  // ---- load burst ----
  // Places many orders from this browser (10 in flight at a time) and times
  // each saga from "POST /orders answered" to "its final state arrived on the
  // live feed". No server-side load generator exists, so the dashboard cannot
  // be turned into a load amplifier; the server sees ordinary orders.
  const BURST_CONCURRENCY = 10;
  const BURST_TIMEOUT_MS = 60000;
  let burst = null; // { n, placed, failedToPlace, orders: Map(id -> {kind, t0, t1, status}), started, timer }

  function burstKinds(n) {
    // 70/10/10/10, spread through the run rather than in blocks.
    const kinds = [];
    for (let i = 0; i < n; i++) {
      const r = i % 10;
      kinds.push(r === 3 ? "payment" : r === 6 ? "shipping" : r === 9 ? "cancel" : "happy");
    }
    return kinds;
  }

  function burstSaw(e) {
    if (!burst) return;
    const o = burst.orders.get(e.orderId);
    if (!o || o.t1 || !TERMINAL.has(e.status)) return;
    o.t1 = performance.now();
    o.status = e.status;
    renderBurst();
  }

  function pct(sorted, p) {
    if (!sorted.length) return null;
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
  }

  function renderBurst(final) {
    if (!burst) return;
    const all = [...burst.orders.values()];
    const done = all.filter((o) => o.t1);
    const total = burst.n;
    $("burst-bar").style.width = Math.round(((done.length + burst.failedToPlace) / total) * 100) + "%";
    $("burst-msg").textContent =
      (final ? "Burst finished: " : "Running: ") +
      burst.placed + " of " + total + " placed, " + done.length + " finished" +
      (burst.failedToPlace ? ", " + burst.failedToPlace + " could not be placed" : "") +
      (final && done.length < burst.placed ? ", " + (burst.placed - done.length) + " still in flight after " + BURST_TIMEOUT_MS / 1000 + "s" : "") +
      ".";
    if (!final) return;
    const lat = done.filter((o) => !o.untimed).map((o) => Math.round(o.t1 - o.t0)).sort((a, b) => a - b);
    const lastDone = done.reduce((m, o) => Math.max(m, o.t1), burst.started);
    const secs = Math.max((lastDone - burst.started) / 1000, 0.001);
    const outcomes = {};
    for (const o of done) {
      const key = o.kind + " \u2192 " + o.status;
      outcomes[key] = (outcomes[key] || 0) + 1;
    }
    const dl = $("burst-result");
    dl.replaceChildren(
      el("dt", { text: "Throughput" }), el("dd", { text: (done.length / secs).toFixed(1) + " orders/s finished (" + done.length + " in " + secs.toFixed(1) + " s)" }),
      el("dt", { text: "Time to finish" }), el("dd", { text: lat.length ? "p50 " + ms(pct(lat, 50)) + ", p95 " + ms(pct(lat, 95)) + ", max " + ms(lat[lat.length - 1]) : "-" }),
      el("dt", { text: "Outcomes" }), el("dd", { text: Object.entries(outcomes).sort((a, b) => b[1] - a[1]).map(([k, v]) => v + " " + k).join(", ") || "-" })
    );
    dl.hidden = false;
  }

  async function runBurst() {
    if (burst && !burst.finished) return;
    const n = Number($("burst-n").value) || 50;
    const kinds = burstKinds(n);
    const btn = $("burst-go");
    btn.disabled = true;
    $("burst-result").hidden = true;
    burst = { n, placed: 0, failedToPlace: 0, orders: new Map(), started: performance.now(), finished: false };
    let next = 0;
    const placeOne = async (kind) => {
      const payload = { customerEmail: "burst@example.com", items: [{ sku: "BURST", quantity: 1, unitPriceCents: 1000 }] };
      if (kind === "payment") payload.faults = { payment: true };
      if (kind === "shipping") payload.faults = { shipping: true };
      try {
        const created = await api("/orders", { method: "POST", body: JSON.stringify(payload) });
        burst.orders.set(created.id, { kind, t0: performance.now(), t1: 0, status: created.status });
        burst.placed++;
        if (kind === "cancel") {
          await new Promise((r) => setTimeout(r, Math.random() * 400));
          await api("/orders/" + encodeURIComponent(created.id) + "/cancel", {
            method: "POST",
            body: JSON.stringify({ reason: "load burst" }),
          }).catch(() => {}); /* 409: it finished first, which is a valid outcome */
        }
      } catch (e) {
        burst.failedToPlace++;
      }
      renderBurst();
    };
    await Promise.all(
      Array.from({ length: Math.min(BURST_CONCURRENCY, n) }, async () => {
        while (next < n) await placeOne(kinds[next++]);
      })
    );
    // Wait for every placed order to reach a final state on the live feed.
    const deadline = performance.now() + BURST_TIMEOUT_MS;
    while (performance.now() < deadline && [...burst.orders.values()].some((o) => !o.t1)) {
      await new Promise((r) => setTimeout(r, 250));
    }
    // The live feed can miss an event (for example across a reconnect): ask
    // the API directly about any order still unaccounted for.
    for (const [id, o] of burst.orders) {
      if (o.t1) continue;
      try {
        const body = await api("/orders/" + encodeURIComponent(id));
        if (TERMINAL.has(body.order.status)) {
          o.t1 = performance.now();
          o.status = body.order.status;
          o.untimed = true; // seen by polling, so its time would be wrong
        }
      } catch (e) {
        /* stays "in flight" in the summary */
      }
    }
    burst.finished = true;
    renderBurst(true);
    btn.disabled = false;
  }

  // ---- scenario launcher ----
  function buildLauncher() {
    const wrap = $("scenarios");
    for (const s of SCENARIOS) {
      const b = el("button", { text: s.label });
      b.dataset.scenario = s.id;
      b.addEventListener("click", async () => {
        const email = $("email").value.trim() || "demo@example.com";
        const items = s.items.map((i) => Object.assign({}, i));
        const totalCents = items.reduce((sum, i) => sum + i.quantity * i.unitPriceCents, 0);
        const payload = { customerEmail: email, items, totalCents };
        if (s.faults) payload.faults = s.faults;
        b.disabled = true;
        try {
          const created = await api("/orders", { method: "POST", body: JSON.stringify(payload) });
          $("launch-msg").textContent = s.label + ": placed order " + short(created.id) + ". Watch it in the timeline.";
          orders.set(created.id, {
            id: created.id,
            customer_email: email,
            total_cents: totalCents,
            status: created.status,
            failed_step: null,
            created_at: new Date().toISOString(),
          });
          select(created.id);
        } catch (e) {
          $("launch-msg").textContent = s.label + " failed: " + e.message;
        } finally {
          b.disabled = false;
        }
      });
      wrap.append(b);
    }
  }

  // ---- operator session ----
  // With OPERATOR_TOKEN set, the page shows who is signed in and a sign-out
  // button. In open mode it says so, because the page is then public.
  async function checkSession() {
    try {
      const s = await (await fetch("/auth/session", { headers: { Accept: "application/json" } })).json();
      if (s.mode === "token" && !s.authenticated) location.replace("/login/");
      return s;
    } catch (e) {
      return null;
    }
  }

  async function setupSession() {
    const s = await checkSession();
    const badge = $("access");
    if (!s || !badge) return;
    if (s.mode === "token") {
      badge.textContent = "operator signed in";
      badge.className = "access access-ok";
      const out = $("signout");
      out.hidden = false;
      out.addEventListener("click", async () => {
        out.disabled = true;
        await fetch("/auth/logout", { method: "POST" }).catch(() => {});
        location.replace("/login/");
      });
    } else {
      badge.textContent = "open: no OPERATOR_TOKEN set";
      badge.className = "access access-open";
      badge.title = "Anyone who can reach this port can use this dashboard. Set OPERATOR_TOKEN before exposing it.";
    }
  }

  async function init() {
    setupSession();
    buildLauncher();
    $("burst-go").addEventListener("click", () => runBurst());
    $("status-filter").addEventListener("change", () => loadOrders().catch(() => {}));
    // Show the most recent transitions, then stream everything after them.
    let cursor = "0";
    try {
      const recent = await api("/events?latest=" + FEED_MAX);
      for (const e of recent.events) {
        seenEvents.add(e.id);
        addFeedItem(e);
      }
      cursor = recent.next;
    } catch (e) {
      /* the stream reports its own state */
    }
    await Promise.all([loadOrders().catch(() => {}), loadStats()]);
    connect(cursor);
    startDeadLetterPolling();
    startAlertPolling();
    setInterval(() => renderOrders(), 15000); // refresh the "placed ... ago" column
  }

  init();
})();
