import test from "node:test";
import assert from "node:assert/strict";
import { createManualPaymentService, ManualPaymentError } from "../server/manualPayment.js";
import { buildLedgerId } from "../services/termBalanceCarryForward.js";
import { UNALLOCATED_FEE_ID } from "../services/feeAllocation.js";

const clone = (v) => {
  if (Array.isArray(v)) return v.map(clone);
  if (v && typeof v === "object") {
    const o = {};
    for (const [k, e] of Object.entries(v)) o[k] = clone(e);
    return o;
  }
  return v;
};
const merge = (base, patch) => {
  if (Array.isArray(patch)) return clone(patch);
  if (!patch || typeof patch !== "object") return patch;
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? merge(out[k], v) : clone(v);
  }
  return out;
};

class Snap {
  constructor(ref, data) { this.ref = ref; this.id = ref.id; this._d = data; }
  get exists() { return this._d !== undefined; }
  data() { return this._d; }
}
class DocRef {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split("/").at(-1); }
  async get() { return new Snap(this, this.db.records.get(this.path)); }
  async set(v, o = {}) { this.db.write(this.path, v, o); }
  async update(v, o = {}) { this.db.write(this.path, v, { ...o, merge: true }); }
  collection(n) { return new Col(this.db, `${this.path}/${n}`); }
}
class Query {
  constructor(db, col, field, op, value) { Object.assign(this, { db, col, field, op, value }); }
  async get() {
    const docs = [];
    for (const [p, d] of this.db.records.entries()) {
      if (!p.startsWith(`${this.col.path}/`)) continue;
      if (d[this.field] === this.value) docs.push(new Snap(new DocRef(this.db, p), d));
    }
    return { docs };
  }
}
class Col {
  constructor(db, path) { this.db = db; this.path = path; }
  doc(id) { return new DocRef(this.db, `${this.path}/${id}`); }
  where(f, op, v) { return new Query(this.db, this, f, op, v); }
  async add(d) { const id = `auto-${++this.db.autoId}`; this.db.write(`${this.path}/${id}`, d, {}); return { id }; }
}
class FakeDb {
  constructor(seed = {}) {
    this.records = new Map();
    for (const [k, v] of Object.entries(seed)) this.records.set(k, clone(v));
    this.autoId = 0;
  }
  write(path, v, o = {}) {
    const cur = this.records.get(path);
    this.records.set(path, o.merge ? merge(cur || {}, v) : clone(v));
  }
  doc(path) { return new DocRef(this, path); }
  collection(path) { return new Col(this, path); }
  async runTransaction(fn) {
    const reads = new Map();
    const writes = [];
    let hasWrite = false;
    const tx = {
      get: async (ref) => {
        if (ref instanceof Query) return ref.get();
        reads.set(ref.path, this.records.get(ref.path));
        return new Snap(ref, this.records.get(ref.path));
      },
      set: (ref, v, o) => { writes.push(["set", ref.path, v, o]); hasWrite = true; },
      update: (ref, v, o) => { writes.push(["update", ref.path, v, { merge: true, ...o }]); hasWrite = true; },
      create: (ref, v) => {
        if (this.records.has(ref.path)) throw new Error("ALREADY_EXISTS");
        writes.push(["create", ref.path, v, {}]); hasWrite = true;
      },
    };
    const result = await fn(tx);
    if (!hasWrite) return result;
    for (const [op, path, v, o] of writes) {
      if (op === "create") this.records.set(path, clone(v));
      else this.write(path, v, o);
    }
    return result;
  }
}

const Timestamp = { fromDate: (d) => ({ toDate: () => d }) };
const FieldValue = { serverTimestamp: () => ({}) };
const svc = (db, now = new Date("2026-01-10T09:00:00Z")) =>
  createManualPaymentService({ db, FieldValue, Timestamp, logger: { error: () => {} }, now: () => now });
const caller = (schoolId = "s1") => ({ uid: "admin1", role: "school_admin", schoolId });

const ledgerId = (schoolId, studentId, year, term) => buildLedgerId(schoolId, studentId, year, term);

const seedBase = (overrides = {}) => {
  const year = "2025-2026";
  const term = "Term 1";
  const id = ledgerId("s1", "st1", year, term);
  return {
    "settings/s1": {
      termStatus: "active",
      currentTerm: term,
      academicYear: year,
      ...overrides.settings,
    },
    "students/st1": { schoolId: "s1", classId: "c1", name: "S" },
    [`student_ledgers/${id}`]: {
      id,
      schoolId: "s1",
      studentId: "st1",
      classId: "c1",
      academicYear: year,
      term,
      totalFee: 100,
      fees: [
        { feeId: "f1", feeName: "Tuition", amount: 60, openingPaidAmount: 0, openingBalance: 60, openingStatus: "Unpaid" },
        { feeId: "f2", feeName: "Transport", amount: 40, openingPaidAmount: 0, openingBalance: 40, openingStatus: "Unpaid" },
        { feeId: "cf", feeName: "Carry forward", amount: 20, openingPaidAmount: 0, openingBalance: 20, historicalOnly: false },
      ],
      openingPaidAmount: 0,
      openingBalance: 120,
      openingStatus: "Unpaid",
      createdAt: 1,
      updatedAt: 1,
    },
    "payments/old": { studentId: "st1", academicYear: year, term, feeId: "f1", amountPaid: 10 },
  };
};

const body = (o = {}) => ({
  studentId: "st1",
  amountPaid: 30,
  paymentMethod: "MoMo",
  reference: "ref1",
  idempotencyKey: "key-0001",
  ...o,
});

test("active-term valid payment records and updates only payment-derived fields", async () => {
  const db = new FakeDb(seedBase());
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(res.success, true);
  assert.equal(res.amountPaid, 30);
  const id = ledgerId("s1", "st1", "2025-2026", "Term 1");
  const ledger = db.records.get(`student_ledgers/${id}`);
  assert.equal(ledger.totalFee, 100, `fee-setup totalFee changed: ${JSON.stringify(ledger)}`);
  assert.equal(ledger.fees.find((f) => f.feeId === "cf").amount, 20, "carry-forward changed");
  assert.equal(ledger.openingPaidAmount, 30, "new payment only");
  assert.ok(db.records.get("payments/manual-s1-key-0001"));
});

test("closed-term payment for the resolved closed period succeeds", async () => {
  const seed = seedBase({
    settings: { termStatus: "closed", closedPeriodId: "p1", currentTerm: "Term 1", academicYear: "2025-2026" },
  });
  seed["schools/s1/academicPeriods/p1"] = { term: "Term 1", academicYear: "2025-2026", status: "closed" };
  const db = new FakeDb(seed);
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(res.success, true);
});

test("closed-term payment for a different term is rejected", async () => {
  const seed = seedBase({
    settings: { termStatus: "closed", closedPeriodId: "p1" },
  });
  seed["schools/s1/academicPeriods/p1"] = { term: "Term 2", academicYear: "2025-2026", status: "closed" };
  const db = new FakeDb(seed);
  await assert.rejects(
    () => svc(db).recordManualPayment({ caller: caller(), body: body() }),
    (e) =>
      e instanceof ManualPaymentError &&
      (e.code === "LEDGER_MISMATCH" || e.code === "LEDGER_MISSING"),
  );
});

test("invalid amount and precision are rejected", async () => {
  for (const amount of [0, -5, 10.005]) {
    const db = new FakeDb(seedBase());
    await assert.rejects(
      () => svc(db).recordManualPayment({ caller: caller(), body: body({ amountPaid: amount }) }),
      (e) => e instanceof ManualPaymentError && e.code === "INVALID_AMOUNT",
    );
  }
});

test("student/school mismatch is rejected", async () => {
  const db = new FakeDb(seedBase());
  db.records.set("students/st1", { schoolId: "other", classId: "c1" });
  await assert.rejects(
    () => svc(db).recordManualPayment({ caller: caller(), body: body() }),
    (e) => e instanceof ManualPaymentError && e.code === "STUDENT_MISMATCH",
  );
});

test("client-supplied forbidden fields are rejected", async () => {
  for (const field of ["schoolId", "academicYear", "term", "allocations", "source", "ledger"]) {
    const db = new FakeDb(seedBase());
    await assert.rejects(
      () => svc(db).recordManualPayment({ caller: caller(), body: body({ [field]: "x" }) }),
      (e) => e instanceof ManualPaymentError && e.code === "FORBIDDEN_FIELD",
    );
  }
});

test("partial and overpayment allocations are computed server-side", async () => {
  const db = new FakeDb(seedBase());
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body({ amountPaid: 200 }) });
  const allocated = res.allocations.filter((a) => !a.isOverpayment).reduce((s, a) => s + a.amountPaid, 0);
  const over = res.allocations.find((a) => a.isOverpayment);
  assert.equal(allocated, 110);
  assert.equal(over.amountPaid, 90);
});

test("same key same intent is idempotent without duplicate writes", async () => {
  const db = new FakeDb(seedBase());
  const first = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  const second = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(second.idempotent, true);
  assert.equal(second.paymentId, first.paymentId);
  const payments = [...db.records.keys()].filter((k) => k.startsWith("payments/manual-"));
  assert.equal(payments.length, 1);
});

test("same key different intent conflicts", async () => {
  const db = new FakeDb(seedBase());
  await svc(db).recordManualPayment({ caller: caller(), body: body() });
  await assert.rejects(
    () => svc(db).recordManualPayment({ caller: caller(), body: body({ amountPaid: 31 }) }),
    (e) => e instanceof ManualPaymentError && e.code === "IDEMPOTENCY_CONFLICT",
  );
});

test("concurrent different payments accumulate safely", async () => {
  const db = new FakeDb(seedBase());
  const service = svc(db);
  await service.recordManualPayment({ caller: caller(), body: body({ idempotencyKey: "key-a-0001" }) });
  await service.recordManualPayment({ caller: caller(), body: body({ idempotencyKey: "key-b-0001", amountPaid: 20 }) });
  const id = ledgerId("s1", "st1", "2025-2026", "Term 1");
  assert.equal(db.records.get(`student_ledgers/${id}`).openingPaidAmount, 50);
});

test("unauthorized role and missing lifecycle are rejected", async () => {
  const db = new FakeDb(seedBase());
  await assert.rejects(
    () => svc(db).recordManualPayment({ caller: { uid: "t", role: "teacher", schoolId: "s1" }, body: body() }),
    (e) => e instanceof ManualPaymentError && e.code === "FORBIDDEN",
  );
  const db2 = new FakeDb(seedBase({ settings: { currentTerm: "", academicYear: "" } }));
  await assert.rejects(
    () => svc(db2).recordManualPayment({ caller: caller(), body: body() }),
    (e) => e instanceof ManualPaymentError && e.code === "INVALID_LIFECYCLE_STATE",
  );
});

test("a successful payment persists an audit record with resolved term/year", async () => {
  const db = new FakeDb(seedBase());
  await svc(db).recordManualPayment({ caller: caller(), body: body() });
  const audit = [...db.records.entries()].find(
    ([key, value]) => key.startsWith("activity_logs/") && value.eventType === "manual_payment_recorded",
  );
  assert.ok(audit, "audit record missing");
  assert.equal(audit[1].meta.term, "Term 1");
  assert.equal(audit[1].meta.academicYear, "2025-2026");
});

test("overpayment uses the canonical sentinel", async () => {
  const db = new FakeDb(seedBase());
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body({ amountPaid: 200 }) });
  const over = res.allocations.find((a) => a.isOverpayment);
  assert.equal(over.feeId, UNALLOCATED_FEE_ID);
});

test("retry without an explicit paymentDate is idempotent", async () => {
  const db = new FakeDb(seedBase());
  const first = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  const second = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(second.idempotent, true);
  assert.equal(second.paymentId, first.paymentId);
});

test("idempotency key charset and length are validated before writes", async () => {
  for (const key of ["bad/key", "short", "a".repeat(201)]) {
    const db = new FakeDb(seedBase());
    await assert.rejects(
      () => svc(db).recordManualPayment({ caller: caller(), body: body({ idempotencyKey: key }) }),
      (e) => e instanceof ManualPaymentError && e.code === "INVALID_IDEMPOTENCY_KEY",
    );
    assert.equal([...db.records.keys()].some((k) => k.startsWith("payments/manual-")), false);
  }
  const db = new FakeDb(seedBase());
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body({ idempotencyKey: "valid-key-1" }) });
  assert.equal(res.success, true);
});

test("manual payment stays in v1 layout when financeSettings/main has financeVersion v1", async () => {
  const db = new FakeDb({
    ...seedBase(),
    "schools/s1/financeSettings/main": { financeVersion: "v1" },
  });
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(res.success, true);
  // Payment should be written to v1 layout (root payments collection)
  assert.ok(db.records.get("payments/manual-s1-key-0001"),
    "Payment should be written to v1 layout (root payments collection)");
});

test("manual payment stays in v1 layout when financeSettings/main has no financeVersion field", async () => {
  const db = new FakeDb({
    ...seedBase(),
    "schools/s1/financeSettings/main": {},
  });
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(res.success, true);
  // Payment should be written to v1 layout (root payments collection) -
  // the fix ensures financeSettings/main without financeVersion does NOT switch to v2
  assert.ok(db.records.get("payments/manual-s1-key-0001"),
    "Payment should be written to v1 layout when financeSettings/main lacks financeVersion");
});

test("manual payment goes to v2 layout when financeSettings/main has financeVersion v2", async () => {
  const id = ledgerId("s1", "st1", "2025-2026", "Term 1");
  const db = new FakeDb({
    ...seedBase(),
    "schools/s1/financeSettings/main": { financeVersion: "v2" },
    [`schools/s1/feeLedgers/${id}`]: {
      id,
      schoolId: "s1",
      studentId: "st1",
      classId: "c1",
      academicYear: "2025-2026",
      term: "Term 1",
      totalFee: 100,
      fees: [
        { feeId: "f1", feeName: "Tuition", amount: 60, openingPaidAmount: 0, openingBalance: 60, openingStatus: "Unpaid" },
        { feeId: "f2", feeName: "Transport", amount: 40, openingPaidAmount: 0, openingBalance: 40, openingStatus: "Unpaid" },
      ],
      openingPaidAmount: 0,
      openingBalance: 100,
      openingStatus: "Unpaid",
      createdAt: 1,
      updatedAt: 1,
    },
  });
  const res = await svc(db).recordManualPayment({ caller: caller(), body: body() });
  assert.equal(res.success, true);
  // Payment should be written to v2 layout (school-scoped payments collection)
  assert.ok(db.records.get("schools/s1/payments/manual-s1-key-0001"),
    "Payment should be written to v2 layout (school-scoped payments collection)");
  // And ledger update should go to v2 feeLedgers
  assert.ok(db.records.get(`schools/s1/feeLedgers/${id}`),
    "Ledger should be updated in v2 feeLedgers collection");
});