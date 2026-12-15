# Bench run e192af26

2026-12-15T01:01:54.553Z. 200 orders, client concurrency 20, mix: happy 70%, payment 10%, shipping 10%, cancel 10%. 17 duplicate order.created deliveries. SKU `BENCH-e192af26` seeded with 1000000 unit(s), 1 per order.

## Speed

| Measure | Value |
|---|---|
| Orders placed | 200 in 783 ms (255.4/s) |
| Orders finished | 90.0/s (first placed to last finished: 2223 ms) |
| End to end, all orders | p50 1232 ms, p95 1676 ms, p99 1834 ms, max 1865 ms |
| End to end, completed orders | p50 1265 ms, p95 1818 ms, p99 1836 ms |
| Step: inventory | p50 1021 ms, p95 1488 ms (200 orders) |
| Step: payment | p50 112 ms, p95 152 ms (175 orders) |
| Step: shipping | p50 278 ms, p95 328 ms (152 orders) |
| Compensations settled | 1070 ms after the last order finished |

## Outcomes

| Outcome | Orders |
|---|---|
| happy: completed | 140 |
| shipping: failed@shipping | 20 |
| cancel: cancelled | 20 |
| payment: failed@payment | 20 |

## Invariants: all held

| Invariant | Kind | Result | Detail |
|---|---|---|---|
| every order finished | outcome | pass | 200 of 200 orders are completed, failed or cancelled |
| every order ended the way its scenario should | outcome | pass | every scenario produced an allowed outcome |
| stock is never oversold | consistency | pass | 140 unit(s) sold from 1000000 seeded; 999860 available |
| every unit of stock is accounted for | consistency | pass | seeded 1000000 - sold 140 = 999860 available |
| only completed orders keep their stock | consistency | pass | every failed or cancelled order's reservation was released |
| every completed order was charged exactly its total | consistency | pass | 140 completed order(s) each have one captured payment for the right amount |
| nobody is charged for an order that did not complete | consistency | pass | no failed or cancelled order has a captured payment (all refunded or never charged) |
| every completed order shipped | consistency | pass | 140 completed order(s) each have a dispatched shipment |
| nothing ships for an order that did not complete | consistency | pass | no failed or cancelled order has a dispatched shipment |
