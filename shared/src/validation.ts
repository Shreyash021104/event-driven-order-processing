import type { Faults, OrderLine, StallableStep } from "./events.js";

/**
 * Validation for POST /orders. Before this existed the API trusted the body:
 * a negative quantity turned "reserve 500" into "add 500 to stock" (the
 * inventory UPDATE subtracts the quantity), and a fractional quantity made
 * the inventory consumer throw on every retry until the event dead-lettered,
 * leaving the order stuck in `pending` forever. Rejecting bad input at the
 * edge is far cheaper than compensating for it after it is on the bus.
 */

export const LIMITS = {
  maxLines: 50,
  maxQuantity: 10_000,
  maxUnitPriceCents: 100_000_000, // $1,000,000 per unit
  maxSkuLength: 64,
  maxEmailLength: 254, // RFC 5321 path limit
};

export interface ValidOrderRequest {
  customerEmail: string;
  items: OrderLine[];
  totalCents: number;
  faults?: Faults;
}

export type ValidationResult =
  | { ok: true; value: ValidOrderRequest }
  | { ok: false; errors: string[] };

const SKU_RE = /^[A-Za-z0-9._-]+$/;
// Deliberately loose: one "@", something on each side, a dot in the domain.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STALL_STEPS: StallableStep[] = ["inventory", "payment", "shipping"];

function isPositiveInt(n: unknown, max: number): n is number {
  return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= max;
}

function isNonNegativeInt(n: unknown, max: number): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= max;
}

export function validateOrderRequest(body: unknown): ValidationResult {
  const errors: string[] = [];
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, errors: ["body must be a JSON object"] };
  }
  const { customerEmail, items, faults } = body as Record<string, unknown>;

  if (typeof customerEmail !== "string" || !EMAIL_RE.test(customerEmail)) {
    errors.push("customerEmail must be a valid email address");
  } else if (customerEmail.length > LIMITS.maxEmailLength) {
    errors.push(`customerEmail must be at most ${LIMITS.maxEmailLength} characters`);
  }

  const lines: OrderLine[] = [];
  if (!Array.isArray(items) || items.length === 0) {
    errors.push("items must be a non-empty array");
  } else if (items.length > LIMITS.maxLines) {
    errors.push(`items may contain at most ${LIMITS.maxLines} lines`);
  } else {
    const seen = new Set<string>();
    items.forEach((raw, i) => {
      const line = (raw ?? {}) as Record<string, unknown>;
      const { sku, quantity, unitPriceCents } = line;
      if (typeof sku !== "string" || sku.length === 0 || sku.length > LIMITS.maxSkuLength || !SKU_RE.test(sku)) {
        errors.push(`items[${i}].sku must be 1-${LIMITS.maxSkuLength} characters of letters, digits, '.', '_' or '-'`);
      } else if (seen.has(sku)) {
        errors.push(`items[${i}].sku "${sku}" appears more than once; combine the quantities into one line`);
      } else {
        seen.add(sku);
      }
      if (!isPositiveInt(quantity, LIMITS.maxQuantity)) {
        errors.push(`items[${i}].quantity must be a whole number from 1 to ${LIMITS.maxQuantity}`);
      }
      if (!isNonNegativeInt(unitPriceCents, LIMITS.maxUnitPriceCents)) {
        errors.push(`items[${i}].unitPriceCents must be a whole number of cents from 0 to ${LIMITS.maxUnitPriceCents}`);
      }
      if (typeof sku === "string" && typeof quantity === "number" && typeof unitPriceCents === "number") {
        lines.push({ sku, quantity, unitPriceCents });
      }
    });
  }

  let cleanFaults: Faults | undefined;
  if (faults !== undefined) {
    if (typeof faults !== "object" || faults === null || Array.isArray(faults)) {
      errors.push("faults must be an object");
    } else {
      const f = faults as Record<string, unknown>;
      cleanFaults = {};
      for (const key of ["payment", "shipping"] as const) {
        if (f[key] !== undefined) {
          if (typeof f[key] !== "boolean") errors.push(`faults.${key} must be true or false`);
          else cleanFaults[key] = f[key] as boolean;
        }
      }
      if (f.stall !== undefined) {
        if (!STALL_STEPS.includes(f.stall as StallableStep)) {
          errors.push(`faults.stall must be one of: ${STALL_STEPS.join(", ")}`);
        } else {
          cleanFaults.stall = f.stall as StallableStep;
        }
      }
      if (f.crash !== undefined) {
        if (!STALL_STEPS.includes(f.crash as StallableStep)) {
          errors.push(`faults.crash must be one of: ${STALL_STEPS.join(", ")}`);
        } else {
          cleanFaults.crash = f.crash as StallableStep;
        }
      }
      const unknown = Object.keys(f).filter((k) => !["payment", "shipping", "stall", "crash"].includes(k));
      if (unknown.length) errors.push(`faults has unknown keys: ${unknown.join(", ")}`);
    }
  }

  if (errors.length) return { ok: false, errors };
  const totalCents = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);
  // Postgres INTEGER column; keep totals well inside it.
  if (totalCents > 2_000_000_000) {
    return { ok: false, errors: ["order total is too large"] };
  }
  return { ok: true, value: { customerEmail, items: lines, totalCents, faults: cleanFaults } as ValidOrderRequest };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s);
}
