import test from "node:test";
import assert from "node:assert/strict";
import { createPaymentVerificationService } from "./paymentVerification.js";

class FakeSnapshot {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this.exists = data !== undefined;
    this._data = data;
  }
  data() {
    return this._data;
  }
}

class FakeQuerySnapshot {
  constructor(docs) {
    this.docs = docs;
    this.size = docs.length;
    this.empty = docs.length === 0;
  }
}

class FakeQuery {
  constructor(collection, filters = []) {
    this.collection = collection;
    this.filters = filters;
  }
  where(field, op, value) {
    assert.equal(op, "==");
    return new FakeQuery(this.collection, [...this.filters, { field, value }]);
  }
  async get() {
    const docs = this.collection.list().filter((doc) =>
      this.filters.every(({ field, value }) => doc.data()[field] === value),
    );
    return new FakeQuerySnapshot(docs);
  }
}

class FakeDocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split("/").at(-1);
  }
  async get() {
    return new FakeSnapshot(this, this.db.records.get(this.path));
  }
  async set(value) {
    this.db.records.set(this.path, structuredClone(value));
  }
  collection(name) {
    return new FakeCollectionRef(this.db, `${this.path}/${name}`);
  }
}

class FakeTransaction {
  constructor(db) {
    this.db = db;
    this.reads = [];
    this.writes = [];
    this.deletes = [];
    this.committed = false;
  }

  async get(docRef) {
    this.reads.push(docRef.path);
    const deletedInTx = this.deletes.some((d) => d.path === docRef.path);
    if (deletedInTx) {
      return new FakeSnapshot(docRef, undefined);
    }
    return new FakeSnapshot(docRef, this.db.records.get(docRef.path));
  }

  create(docRef, data) {
    const existingInDb = this.db.records.has(docRef.path);
    const existingInWrites = this.writes.some((w) => w.path === docRef.path);
    const deletedInTx = this.deletes.some((d) => d.path === docRef.path);
    if ((existingInDb || existingInWrites) && !deletedInTx) {
      const error = new Error();
      error.code = "already-exists";
      throw error;
    }
    this.writes.push({ path: docRef.path, data: structuredClone(data), type: "create" });
  }

  update(docRef, data) {
    this.writes.push({ path: docRef.path, data: structuredClone(data), type: "update" });
  }

  delete(docRef) {
    this.deletes.push({ path: docRef.path });
  }

  async commit() {
    this.committed = true;
    for (const del of this.deletes) {
      this.db.records.delete(del.path);
    }
    for (const write of this.writes) {
      if (write.type === "create") {
        if (this.db.records.has(write.path)) {
          const error = new Error();
          error.code = "already-exists";
          throw error;
        }
        this.db.records.set(write.path, write.data);
      } else if (write.type === "set") {
        this.db.records.set(write.path, write.data);
      } else if (write.type === "update") {
        const existing = this.db.records.get(write.path);
        if (existing === undefined) {
          const error = new Error();
          error.code = "not-found";
          throw error;
        }
        this.db.records.set(write.path, { ...existing, ...write.data });
      }
    }
  }
}

class FakeCollectionRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
  }
  doc(id) {
    return new FakeDocRef(this.db, `${this.path}/${id}`);
  }
  where(field, op, value) {
    return new FakeQuery(this, [{ field, op, value }]);
  }
  list() {
    const prefix = `${this.path}/`;
    return [...this.db.records.keys()]
      .filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
      .map((key) => new FakeSnapshot(new FakeDocRef(this.db, key), this.db.records.get(key)));
  }
}

class FakeDb {
  constructor() {
    this.records = new Map();
  }
  collection(...segments) {
    return new FakeCollectionRef(this, segments.join("/"));
  }
  doc(path) {
    return new FakeDocRef(this, path);
  }
  runTransaction(updateFunction) {
    const tx = new FakeTransaction(this);
    try {
      const result = updateFunction(tx);
      const promise = Promise.resolve(result);
      return promise.then(async (res) => {
        await tx.commit();
        return res;
      });
    } catch (error) {
      throw error;
    }
  }
}

const FieldValueStub = { serverTimestamp: () => ({ _serverTimestamp: true }) };

const REFERENCE = "FEES-stu1-ledger-1755250000000";
const PARENT_UID = "+233201234567";

const paystackSuccess = (amountPesewas) => ({
  ok: true,
  status: true,
  data: {
    status: "success",
    amount: amountPesewas,
    currency: "GHS",
    reference: REFERENCE,
    metadata: { studentId: "stu1", schoolId: "school1" },
    channel: "mobile_money",
    gateway_response: "Success",
    paid_at: "2026-08-15T10:00:00Z",
  },
});

const buildWorld = ({ financeVersion = "v2" } = {}) => {
  const db = new FakeDb();
  db.records.set("students/stu1", {
    schoolId: "school1",
    classId: "p1",
    fatherPhone: PARENT_UID,
    name: "Test Learner",
  });
  db.records.set("schools/school1", { status: "active", name: "Test School" });
  db.records.set(`schools/school1/financeSettings/main`, {
    schoolId: "school1",
    financeVersion,
  });
  const canonical = financeVersion === "v2"
    ? `schools/school1/feeLedgers/ledger1`
    : `student_ledgers/ledger1`;
  db.records.set(canonical, {
    schoolId: "school1",
    studentId: "stu1",
    academicYear: "2025-2026",
    term: "Term 1",
    fees: [{ feeId: "fee1", feeName: "Tuition", amount: 200 }],
  });
  return db;
};

const buildService = (db, verifyTransaction) =>
  createPaymentVerificationService({
    db,
    FieldValue: FieldValueStub,
    verifyTransaction,
    now: () => 1755250000000,
  });

const parentCaller = { uid: PARENT_UID, role: "parent" };

test("online payment credits ledger (v2 layout)", async () => {
  const db = buildWorld({ financeVersion: "v2" });
  const service = buildService(db, async () => paystackSuccess(10000));

  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "online_payment", feeName: "School Fees", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
    ],
  });

  assert.equal(result.success, true);

  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  assert.ok(ledgerDoc, "Ledger document should exist");
  assert.equal(ledgerDoc.academicYear, "2025-2026");
  assert.equal(ledgerDoc.term, "Term 1");

  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.ok(fee, "fee1 should be in ledger");
  assert.equal(fee.openingPaidAmount, 100, "fee1 openingPaidAmount should be credited with 100");
  assert.equal(fee.openingBalance, 100, "fee1 openingBalance should be 100 (200 - 100)");
  assert.equal(fee.openingStatus, "Part-paid", "fee1 status should be Part-paid");

  assert.equal(ledgerDoc.openingPaidAmount, 100, "Ledger total openingPaidAmount should be 100");
  assert.equal(ledgerDoc.openingBalance, 100, "Ledger total openingBalance should be 100");
  assert.equal(ledgerDoc.openingStatus, "Part-paid", "Ledger status should be Part-paid");
});

test("online payment credits ledger (v1 layout)", async () => {
  const db = buildWorld({ financeVersion: "v1" });
  const service = buildService(db, async () => paystackSuccess(10000));

  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "online_payment", feeName: "School Fees", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
    ],
  });

  assert.equal(result.success, true);

  const ledgerDoc = db.records.get("student_ledgers/ledger1");
  assert.ok(ledgerDoc, "Ledger document should exist");

  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.ok(fee, "fee1 should be in ledger");
  assert.equal(fee.openingPaidAmount, 100, "fee1 openingPaidAmount should be credited with 100");
  assert.equal(fee.openingBalance, 100, "fee1 openingBalance should be 100 (200 - 100)");
  assert.equal(fee.openingStatus, "Part-paid", "fee1 status should be Part-paid");
});

test("idempotent replay does not double-credit ledger", async () => {
  const db = buildWorld({ financeVersion: "v2" });
  const service = buildService(db, async () => paystackSuccess(10000));

  // First payment: credit ledger with 100
  const first = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "online_payment", feeName: "School Fees", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(first.success, true);

  const ledger1 = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1a = ledger1.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee1a.openingPaidAmount, 100);

  // Second payment with same reference: idempotent, ledger unchanged
  const second = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "online_payment", feeName: "School Fees", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(second.idempotent, true);
  assert.equal(second.recordedCount, 0);

  const ledger2 = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1b = ledger2.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee1b.openingPaidAmount, 100, "Ledger should not be double-credited on replay");
  assert.equal(fee1b.openingBalance, 100);
});

test("excess payment remains unapplied, does not over-credit any fee", async () => {
  const db = buildWorld({ financeVersion: "v2" });
  const service = buildService(db, async () => paystackSuccess(25000));

  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "online_payment", feeName: "School Fees", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
    ],
  });

  assert.equal(result.success, true);

  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.ok(fee);
  // Only 200 should be applied to fee1 (total owed), excess 50 unapplied
  assert.equal(fee.openingPaidAmount, 200, "fee1 should be fully paid at 200, not 250");
  assert.equal(fee.openingBalance, 0, "fee1 balance should be 0 after full payment");
  assert.equal(fee.openingStatus, "Paid", "fee1 status should be Paid");

  // Ledger total openingPaidAmount should equal the fee amount (200), not payment (250)
  assert.equal(ledgerDoc.openingPaidAmount, 200, "Ledger total should not reflect excess");
  assert.equal(ledgerDoc.openingBalance, 0, "Ledger total balance should be 0");
  assert.equal(ledgerDoc.openingStatus, "Paid", "Ledger status should be Paid");

  // Payment document records the full 250 with online_payment feeId
  const payDoc = db.records.get(`schools/school1/payments/PAYVRF-${REFERENCE}-0`);
  assert.ok(payDoc);
  assert.equal(payDoc.amountPaid, 250);
  assert.equal(payDoc.feeId, "online_payment");
});
