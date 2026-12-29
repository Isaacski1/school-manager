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

const DEFAULT_FEES = [
  { feeId: "fee1", feeName: "Tuition", amount: 200 },
  { feeId: "fee2", feeName: "Meals", amount: 150 },
];

const buildWorld = ({
  fees = DEFAULT_FEES,
  ledgerMeta = {},
  paymentDocs = [],
  extraLedgers = [],
} = {}) => {
  const db = new FakeDb();
  db.records.set("students/stu1", {
    schoolId: "school1",
    classId: "p1",
    fatherPhone: PARENT_UID,
    name: "Test Learner",
  });
  db.records.set("schools/school1", { status: "active", name: "Test School" });
  db.records.set("schools/school1/financeSettings/main", {
    schoolId: "school1",
    financeVersion: "v2",
  });
  db.records.set("schools/school1/feeLedgers/ledger1", {
    schoolId: "school1",
    studentId: "stu1",
    academicYear: "2025-2026",
    term: "Term 1",
    fees,
    ...ledgerMeta,
  });
  for (const { path, data } of extraLedgers) db.records.set(path, data);
  for (const { path, data } of paymentDocs) db.records.set(path, data);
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

const expectRejection = async (fn) => {
  let error;
  try {
    await fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, "expected verifyAndRecordPayment to reject");
  return error;
};

test("rejects an unknown feeId", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeMissing", feeName: "Missing", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_NOT_FOUND");
  assert.equal(error.httpStatus, 409);
});

test("rejects a feeId from another student's ledger", async () => {
  const db = buildWorld({
    extraLedgers: [
      {
        path: "schools/school1/feeLedgers/ledger2",
        data: {
          schoolId: "school1",
          studentId: "stu2",
          academicYear: "2025-2026",
          term: "Term 1",
          fees: [{ feeId: "feeOther", feeName: "Other", amount: 100 }],
        },
      },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeOther", feeName: "Other", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_NOT_FOUND");
  assert.equal(error.httpStatus, 409);
});

test("rejects a feeId from a different academic year/term", async () => {
  const db = buildWorld({
    extraLedgers: [
      {
        path: "schools/school1/feeLedgers/ledger2",
        data: {
          schoolId: "school1",
          studentId: "stu1",
          academicYear: "2025-2027",
          term: "Term 1",
          fees: [{ feeId: "feeFuture", feeName: "Future", amount: 100 }],
        },
      },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeFuture", feeName: "Future", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_NOT_FOUND");
  assert.equal(error.httpStatus, 409);
});

test("rejects a historicalOnly fee", async () => {
  const db = buildWorld({
    fees: [
      { feeId: "fee1", feeName: "Tuition", amount: 200 },
      { feeId: "feeHist", feeName: "Old fees", amount: 500, historicalOnly: true },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeHist", feeName: "Old fees", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_NOT_ELIGIBLE");
  assert.equal(error.httpStatus, 409);
});

test("rejects mixing a placeholder with a selected fee", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(20000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "online_payment", feeName: "School Fees", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
        { feeId: "fee1", feeName: "Tuition", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "INVALID_ALLOCATION");
  assert.equal(error.httpStatus, 400);
});

test("rejects an allocation with no matching ledger period", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "fee1", feeName: "Tuition", amountPaid: 100, academicYear: "2026-2027", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "LEDGER_NOT_FOUND");
  assert.equal(error.httpStatus, 409);
});

test("rejects total allocation amount exceeding the verified payment", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(20000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "fee1", feeName: "Tuition", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "AMOUNT_MISMATCH");
  assert.equal(error.httpStatus, 409);
});

test("rejects a selected fee with zero outstanding balance", async () => {
  const db = buildWorld({
    fees: [
      { feeId: "fee1", feeName: "Tuition", amount: 200 },
      { feeId: "feeFull", feeName: "Already Paid", amount: 200, openingPaidAmount: 200 },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeFull", feeName: "Already Paid", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_ALREADY_PAID");
  assert.equal(error.httpStatus, 409);
});

test("rejects a selected fee already fully paid through prior payments", async () => {
  const db = buildWorld({
    paymentDocs: [
      {
        path: "schools/school1/payments/payExisting",
        data: {
          id: "payExisting",
          schoolId: "school1",
          studentId: "stu1",
          classId: "p1",
          feeId: "fee1",
          feeName: "Tuition",
          amountPaid: 200,
          paymentMethod: "MoMo",
          receiptNumber: "REF-EXISTING-1",
          reference: "REF-EXISTING-1",
          academicYear: "2025-2026",
          term: "Term 1",
          isOpeningPayment: false,
          createdAt: new Date("2026-08-10T09:00:00"),
          recordedBy: "Admin",
          source: "paystack_verified_server",
          paystackVerified: true,
          currency: "GHS",
          verifiedAmountGhs: 200,
        },
      },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(5000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "fee1", feeName: "Tuition", amountPaid: 50, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_ALREADY_PAID");
  assert.equal(error.httpStatus, 409);
});

test("rejects a selected fee with negative outstanding balance", async () => {
  const db = buildWorld({
    fees: [
      { feeId: "fee1", feeName: "Tuition", amount: 200 },
      { feeId: "feeOver", feeName: "Overpaid", amount: 100, openingPaidAmount: 150 },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(5000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeOver", feeName: "Overpaid", amountPaid: 50, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_ALREADY_PAID");
  assert.equal(error.httpStatus, 409);
});

test("credits a valid single selected fee", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(10000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  assert.equal(result.recordedCount, 1);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee.openingPaidAmount, 100);
  assert.equal(fee.openingBalance, 100);
  assert.equal(fee.openingStatus, "Part-paid");
  assert.equal(ledgerDoc.openingPaidAmount, 100);
  assert.equal(ledgerDoc.openingBalance, 100);
  const payDoc = db.records.get(`schools/school1/payments/PAYVRF-${REFERENCE}-0`);
  assert.ok(payDoc);
  assert.equal(payDoc.feeId, "fee1");
  assert.equal(payDoc.amountPaid, 100);
});

test("credits multiple valid selected fees", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(15000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      { feeId: "fee2", feeName: "Meals", amountPaid: 50, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  assert.equal(result.recordedCount, 2);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1 = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee1.openingPaidAmount, 100);
  assert.equal(fee1.openingBalance, 100);
  const fee2 = ledgerDoc.fees.find((f) => f.feeId === "fee2");
  assert.equal(fee2.openingPaidAmount, 50);
  assert.equal(fee2.openingBalance, 100);
  assert.equal(ledgerDoc.openingPaidAmount, 150);
  assert.equal(ledgerDoc.openingBalance, 200);
});

test("clamps a selected fee payment above its outstanding balance", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(25000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee.openingPaidAmount, 200);
  assert.equal(fee.openingBalance, 0);
  assert.equal(fee.openingStatus, "Paid");
  assert.equal(ledgerDoc.openingPaidAmount, 200);
  assert.equal(ledgerDoc.openingBalance, 0);
  assert.equal(ledgerDoc.openingStatus, "Paid");
  const payDoc = db.records.get(`schools/school1/payments/PAYVRF-${REFERENCE}-0`);
  assert.equal(payDoc.amountPaid, 250);
});

test("skips historicalOnly fees in automatic allocation", async () => {
  const db = buildWorld({
    fees: [
      { feeId: "fee1", feeName: "Tuition", amount: 200 },
      { feeId: "feeHist", feeName: "Old fees", amount: 500, historicalOnly: true },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(15000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "online_payment", feeName: "School Fees", amountPaid: 150, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1 = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee1.openingPaidAmount, 150);
  const feeHist = ledgerDoc.fees.find((f) => f.feeId === "feeHist");
  assert.equal(feeHist.historicalOnly, true);
  assert.equal(feeHist.openingPaidAmount, undefined);
});

test("rejects when any selected fee in a multi-allocation batch is unknown", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(15000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "fee1", feeName: "Tuition", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
        { feeId: "feeMissing", feeName: "X", amountPaid: 50, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_NOT_FOUND");
  assert.equal(error.httpStatus, 409);
});

test("credits selected fee exactly up to outstanding balance", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(20000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 200, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee.openingPaidAmount, 200);
  assert.equal(fee.openingBalance, 0);
  assert.equal(fee.openingStatus, "Paid");
});

test("credits selected fee partially when payment below outstanding", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(5000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 50, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee.openingPaidAmount, 50);
  assert.equal(fee.openingBalance, 150);
  assert.equal(fee.openingStatus, "Part-paid");
});

test("caps selected fee at outstanding and preserves excess as unapplied", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(25000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1 = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  const fee2 = ledgerDoc.fees.find((f) => f.feeId === "fee2");
  assert.equal(fee1.openingPaidAmount, 200, "selected fee capped at outstanding 200, not paid 250");
  assert.equal(fee1.openingBalance, 0);
  assert.equal(fee1.openingStatus, "Paid");
  assert.deepEqual(fee2, { feeId: "fee2", feeName: "Meals", amount: 150 }, "other fee completely untouched");
  assert.equal(ledgerDoc.openingPaidAmount, 200, "ledger total does not include unapplied excess");
  assert.equal(ledgerDoc.openingBalance, 0, "ledger balance reflects only selected fee credit");
  const payDoc = db.records.get(`schools/school1/payments/PAYVRF-${REFERENCE}-0`);
  assert.equal(payDoc.amountPaid, 250, "payment record keeps the full amount paid");
});

test("no other fee receives the selected-fee excess", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(40000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 400, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1 = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  const fee2 = ledgerDoc.fees.find((f) => f.feeId === "fee2");
  assert.equal(fee1.openingPaidAmount, 200, "fee1 capped at outstanding");
  assert.equal(fee2.openingPaidAmount, undefined, "fee2 receives none of fee1's excess");
  assert.equal(ledgerDoc.openingPaidAmount, 200, "ledger total equals selected fee credit only");
});

test("caps selected fee at remaining owed after a prior payment", async () => {
  const db = buildWorld({
    paymentDocs: [
      {
        path: "schools/school1/payments/payPrior",
        data: {
          id: "payPrior",
          schoolId: "school1",
          studentId: "stu1",
          classId: "p1",
          feeId: "fee1",
          feeName: "Tuition",
          amountPaid: 80,
          paymentMethod: "MoMo",
          receiptNumber: "REF-PRIOR-1",
          reference: "REF-PRIOR-1",
          academicYear: "2025-2026",
          term: "Term 1",
          isOpeningPayment: false,
          createdAt: new Date("2026-08-10T09:00:00"),
          recordedBy: "Admin",
          source: "paystack_verified_server",
          paystackVerified: true,
          currency: "GHS",
          verifiedAmountGhs: 80,
        },
      },
    ],
  });
  const service = buildService(db, async () => paystackSuccess(25000));
  const result = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(result.success, true);
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee1 = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee1.openingPaidAmount, 120, "credited only remaining owed 120, not full 250");
  assert.equal(ledgerDoc.openingPaidAmount, 120, "no over-credit beyond remaining owed");
});

test("idempotent replay does not duplicate selected-fee credit or excess", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(25000));
  const first = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(first.success, true);
  const firstLedger = db.records.get("schools/school1/feeLedgers/ledger1");
  const firstFee = firstLedger.fees.find((f) => f.feeId === "fee1");
  assert.equal(firstFee.openingPaidAmount, 200);

  const second = await service.verifyAndRecordPayment(parentCaller, {
    reference: REFERENCE,
    schoolId: "school1",
    studentId: "stu1",
    allocations: [
      { feeId: "fee1", feeName: "Tuition", amountPaid: 250, academicYear: "2025-2026", term: "Term 1" },
    ],
  });
  assert.equal(second.idempotent, true);
  assert.equal(second.recordedCount, 0);
  const secondLedger = db.records.get("schools/school1/feeLedgers/ledger1");
  const secondFee = secondLedger.fees.find((f) => f.feeId === "fee1");
  assert.equal(secondFee.openingPaidAmount, 200, "replay does not re-credit selected fee or excess");
});

test("failed transaction leaves no partial records or ledger updates", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(10000));
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(parentCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "feeMissing", feeName: "X", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FEE_NOT_FOUND");
  const paymentKeys = [...db.records.keys()].filter((k) =>
    k.startsWith("schools/school1/payments/"),
  );
  assert.equal(paymentKeys.length, 0, "no payment records created on failure");
  const requestKeys = [...db.records.keys()].filter((k) =>
    k.startsWith("paymentRequests/"),
  );
  assert.equal(requestKeys.length, 0, "no request record created on failure");
  const ledgerDoc = db.records.get("schools/school1/feeLedgers/ledger1");
  const fee = ledgerDoc.fees.find((f) => f.feeId === "fee1");
  assert.equal(fee.openingPaidAmount, undefined, "ledger not updated on failure");
});

test("unauthorized caller remains rejected", async () => {
  const db = buildWorld();
  const service = buildService(db, async () => paystackSuccess(10000));
  const unauthorizedCaller = { uid: "other-parent", role: "parent" };
  const error = await expectRejection(async () =>
    service.verifyAndRecordPayment(unauthorizedCaller, {
      reference: REFERENCE,
      schoolId: "school1",
      studentId: "stu1",
      allocations: [
        { feeId: "fee1", feeName: "Tuition", amountPaid: 100, academicYear: "2025-2026", term: "Term 1" },
      ],
    }),
  );
  assert.equal(error.code, "FORBIDDEN");
  assert.equal(error.httpStatus, 403);
});

