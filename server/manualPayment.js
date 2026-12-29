// Server-finalized manual fee payment (Phase 2B Stage 1).
//
// The client submits payment *intent* (student, amount, method, reference,
// date, notes, idempotency key). The server derives school, term/academicYear,
// allocations, and the ledger mutation from trusted Firestore records. A
// client-supplied source marker, ledger snapshot, allocations, school, term, or
// academic year is rejected.
//
// This module does not touch fees, fee setup, online payments, activation, or
// automatic rollover.

import crypto from "crypto";
import { buildLedgerId } from "../services/termBalanceCarryForward.js";
import { UNALLOCATED_FEE_ID } from "../services/feeAllocation.js";

const MAX_AMOUNT = 100_000_000;
const STRATEGIES = new Set(["priority", "dueDate", "alphabetical"]);
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._-]{8,200}$/;

export class ManualPaymentError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.name = "ManualPaymentError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const fail = (code, message, httpStatus) => {
  throw new ManualPaymentError(code, message, httpStatus);
};

const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const normalizeTerm = (term) => {
  const match = String(term || "").match(/^Term\s*(\d+)$/i);
  return match ? `Term ${match[1]}` : String(term || "").trim();
};

const isValidDateKey = (key) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
  const [y, m, d] = key.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
};

const assertSchoolAdmin = (caller) => {
  if (!caller || !caller.uid) fail("AUTH_REQUIRED", "Authentication is required.", 401);
  if (caller.role !== "school_admin") {
    fail("FORBIDDEN", "Only school administrators may record manual payments.", 403);
  }
  if (!caller.schoolId) fail("MISSING_SCHOOL", "Your administrator profile is missing a school.", 400);
};

const FORBIDDEN_FIELDS = [
  "schoolId",
  "academicYear",
  "term",
  "allocations",
  "ledger",
  "source",
  "recordedBy",
  "id",
];

export const createManualPaymentService = ({
  db,
  FieldValue,
  Timestamp,
  logger = console,
  now = () => new Date(),
}) => {
  const settingsRef = (schoolId) => db.collection("settings").doc(schoolId);
  const studentRef = (schoolId, studentId) =>
    db.collection("schools").doc(schoolId).collection("students").doc(studentId);
  const rootStudentRef = (studentId) => db.collection("students").doc(studentId);

  const readJson = async (ref) => {
    const snap = await ref.get();
    return snap.exists ? snap.data() || {} : null;
  };

  const resolveTerm = (settings) => {
    const status = String(settings.termStatus || "active");
    if (status === "closed") {
      return { status, term: normalizeTerm(settings.closedTerm?.term), academicYear: String(settings.closedTerm?.academicYear || "") };
    }
    return {
      status,
      term: normalizeTerm(settings.currentTerm),
      academicYear: String(settings.academicYear || ""),
    };
  };

  const loadClosedPeriod = async (schoolId, settings) => {
    if (String(settings.termStatus || "active") !== "closed" || !settings.closedPeriodId) {
      return null;
    }
    const snap = await db
      .collection("schools")
      .doc(schoolId)
      .collection("academicPeriods")
      .doc(settings.closedPeriodId)
      .get();
    return snap.exists ? snap.data() || null : null;
  };

  const resolveFinanceV2 = async (schoolId, settings) => {
    if (String(settings.financeVersion || "") === "v2") return true;
    const snap = await db
      .collection("schools")
      .doc(schoolId)
      .collection("financeSettings")
      .doc("main")
      .get()
      .catch(() => null);
    const stored = snap?.data() || {};
    return String(stored.financeVersion || "") === "v2";
  };

  const loadPayments = async ({ schoolId, studentId, academicYear, term, v2 }) => {
    const col = v2
      ? db.collection("schools").doc(schoolId).collection("payments")
      : db.collection("payments");
    const snap = await col.where("studentId", "==", studentId).get();
    return snap.docs
      .map((doc) => doc.data() || {})
      .filter(
        (p) =>
          String(p.academicYear) === String(academicYear) &&
          normalizeTerm(p.term) === normalizeTerm(term) &&
          p.isOpeningPayment !== true,
      );
  };

  const computeAllocations = ({ amountPaid, feeId, strategy, fees, alreadyPaidByFee }) => {
    const outstanding = fees
      .filter((fee) => !fee.historicalOnly)
      .map((fee) => {
        const paid = Number(alreadyPaidByFee.get(fee.feeId) || 0);
        const openingPaid = Number(fee.openingPaidAmount || 0);
        const owed = Math.max(0, Number(fee.amount || 0) - paid - openingPaid);
        return { feeId: fee.feeId, feeName: fee.feeName, owed };
      })
      .filter((fee) => fee.owed > 0);

    const allocations = [];
    let remaining = amountPaid;

    if (feeId) {
      const target = outstanding.find((fee) => fee.feeId === feeId);
      if (!target) {
        fail("INVALID_FEE", "The selected fee is not outstanding for this student.", 409);
      }
      const apply = Math.min(target.owed, remaining);
      allocations.push({ feeId: target.feeId, feeName: target.feeName, amountPaid: round2(apply), isOverpayment: false });
      remaining = round2(remaining - apply);
    } else {
      const ordered = [...outstanding];
      if (strategy === "alphabetical") {
        ordered.sort((a, b) => a.feeName.localeCompare(b.feeName));
      } else if (strategy === "dueDate") {
        ordered.sort((a, b) => (a.dueDate || "").localeCompare(b.dueDate || ""));
      }
      for (const fee of ordered) {
        if (remaining <= 0) break;
        const apply = Math.min(fee.owed, remaining);
        allocations.push({ feeId: fee.feeId, feeName: fee.feeName, amountPaid: round2(apply), isOverpayment: false });
        remaining = round2(remaining - apply);
      }
    }

    if (remaining > 0) {
      allocations.push({
        feeId: UNALLOCATED_FEE_ID,
        feeName: "Unapplied credit",
        amountPaid: round2(remaining),
        isOverpayment: true,
      });
    }
    return allocations;
  };

  const applyAllocationsToLedger = (ledger, allocations) => {
    const byFee = new Map();
    for (const allocation of allocations) {
      if (allocation.feeId === UNALLOCATED_FEE_ID) continue;
      byFee.set(allocation.feeId, round2((byFee.get(allocation.feeId) || 0) + allocation.amountPaid));
    }
    const fees = (ledger.fees || []).map((fee) => {
      const extra = byFee.get(fee.feeId) || 0;
      if (!extra) return fee;
      const openingPaidAmount = round2(Number(fee.openingPaidAmount || 0) + extra);
      const amount = Number(fee.amount || 0);
      const openingBalance = Math.max(0, round2(amount - openingPaidAmount));
      const openingStatus =
        openingPaidAmount <= 0 ? "Unpaid" : openingPaidAmount >= amount ? "Paid" : "Part-paid";
      return { ...fee, openingPaidAmount, openingBalance, openingStatus };
    });
    const openingPaidAmount = round2(fees.reduce((s, f) => s + Number(f.openingPaidAmount || 0), 0));
    const openingBalance = round2(fees.reduce((s, f) => s + Number(f.openingBalance || 0), 0));
    const openingStatus =
      openingPaidAmount <= 0 ? "Unpaid" : openingBalance <= 0 ? "Paid" : "Part-paid";
    return { fees, openingPaidAmount, openingBalance, openingStatus };
  };

  const fingerprint = (payload) =>
    crypto
      .createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");

  const recordManualPayment = async ({ caller, body = {} } = {}) => {
    assertSchoolAdmin(caller);
    const schoolId = caller.schoolId;

    for (const field of FORBIDDEN_FIELDS) {
      if (body[field] !== undefined) {
        fail("FORBIDDEN_FIELD", `Field "${field}" must not be supplied by the client.`, 400);
      }
    }

    const studentId = String(body.studentId || "").trim();
    if (!studentId) fail("INVALID_STUDENT", "studentId is required.", 400);

    const rawAmount = Number(body.amountPaid);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      fail("INVALID_AMOUNT", "amountPaid must be a positive number.", 400);
    }
    if (Math.abs(rawAmount * 100 - Math.round(rawAmount * 100)) > 1e-6) {
      fail("INVALID_AMOUNT", "amountPaid must have at most two decimal places.", 400);
    }
    const amountPaid = round2(rawAmount);
    if (amountPaid > MAX_AMOUNT) fail("INVALID_AMOUNT", "amountPaid is too large.", 400);

    const idempotencyKey = String(body.idempotencyKey || "").trim();
    if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      fail(
        "INVALID_IDEMPOTENCY_KEY",
        "idempotencyKey must be 8-200 characters using only letters, digits, dot, underscore, or hyphen.",
        400,
      );
    }

    const paymentMethod = String(body.paymentMethod || "").trim();
    if (!paymentMethod) fail("INVALID_PAYMENT_METHOD", "paymentMethod is required.", 400);

    const reference = String(body.reference || "").trim().slice(0, 120);
    const notes = String(body.notes || "").trim().slice(0, 500);
    const paymentDate = String(body.paymentDate || "").trim();
    if (paymentDate && !isValidDateKey(paymentDate)) {
      fail("INVALID_PAYMENT_DATE", "paymentDate must be YYYY-MM-DD.", 400);
    }
    const feeId = body.feeId ? String(body.feeId).trim() : null;
    const strategy = STRATEGIES.has(body.strategy) ? body.strategy : "priority";

    const requestPath = `schools/${schoolId}/manualPaymentRequests/${idempotencyKey}`;
    const requestRef = db.doc(requestPath);

    const result = await db.runTransaction(async (tx) => {
      const settings = (await tx.get(settingsRef(schoolId))).data() || {};
      const period = await (async () => {
        if (String(settings.termStatus || "active") !== "closed") return null;
        if (!settings.closedPeriodId) return null;
        const snap = await tx.get(
          db.collection("schools").doc(schoolId).collection("academicPeriods").doc(settings.closedPeriodId),
        );
        return snap.exists ? snap.data() || null : null;
      })();

      const term = normalizeTerm(period?.term || settings.currentTerm);
      const academicYear = String(period?.academicYear || settings.academicYear || "").trim();
      if (!term || !academicYear) {
        throw new ManualPaymentError("INVALID_LIFECYCLE_STATE", "The school has no active term.", 409);
      }

      const student =
        (await tx.get(studentRef(schoolId, studentId))).data() ||
        (await tx.get(rootStudentRef(studentId))).data() ||
        null;
      if (!student || String(student.schoolId) !== String(schoolId)) {
        throw new ManualPaymentError("STUDENT_MISMATCH", "The student does not belong to this school.", 409);
      }

      const v2 = await resolveFinanceV2(schoolId, settings);
      const ledgerId = buildLedgerId(schoolId, studentId, academicYear, term);
      const ledgerRef = v2
        ? db.collection("schools").doc(schoolId).collection("feeLedgers").doc(ledgerId)
        : db.collection("student_ledgers").doc(ledgerId);
      const ledger = (await tx.get(ledgerRef)).data() || null;
      if (!ledger) {
        throw new ManualPaymentError("LEDGER_MISSING", "The student ledger for this term is missing.", 409);
      }
      if (
        String(ledger.schoolId) !== String(schoolId) ||
        String(ledger.academicYear) !== String(academicYear) ||
        normalizeTerm(ledger.term) !== term
      ) {
        throw new ManualPaymentError("LEDGER_MISMATCH", "The ledger does not match the resolved term.", 409);
      }

      const paymentsCol = v2
        ? db.collection("schools").doc(schoolId).collection("payments")
        : db.collection("payments");
      const paymentsSnap = await tx.get(paymentsCol.where("studentId", "==", studentId));
      const alreadyPaidByFee = new Map();
      for (const doc of paymentsSnap.docs) {
        const p = doc.data() || {};
        if (String(p.academicYear) !== String(academicYear) || normalizeTerm(p.term) !== term) continue;
        if (p.isOpeningPayment === true) continue;
        const key = String(p.feeId || "");
        if (key) alreadyPaidByFee.set(key, (alreadyPaidByFee.get(key) || 0) + Number(p.amountPaid || 0));
      }

      const allocations = computeAllocations({
        amountPaid,
        feeId,
        strategy,
        fees: ledger.fees || [],
        alreadyPaidByFee,
      });
      const allocationTotal = round2(allocations.reduce((s, a) => s + a.amountPaid, 0));
      if (allocationTotal !== amountPaid) {
        throw new ManualPaymentError("ALLOCATION_TOTAL_MISMATCH", "Allocations do not sum to amountPaid.", 500);
      }

      const intent = {
        schoolId,
        studentId,
        academicYear,
        term,
        amountPaid,
        paymentMethod,
        reference,
        notes,
        paymentDate: paymentDate || now().toISOString().slice(0, 10),
        feeId,
        strategy,
        allocations,
      };
      // The key is bound to the *intent*, not the derived allocations, which
      // legitimately change once the payment is applied to the ledger.
      const { allocations: _allocations, ...intentCore } = intent;
      const key = fingerprint(intentCore);

      const existingSnap = await tx.get(requestRef);
      if (existingSnap.exists) {
        const existing = existingSnap.data() || {};
        if (existing.fingerprint === key) {
          return {
            ...existing.result,
            term: existing.term,
            academicYear: existing.academicYear,
            idempotent: true,
          };
        }
        throw new ManualPaymentError(
          "IDEMPOTENCY_CONFLICT",
          "The idempotency key was reused with a different payment intent.",
          409,
        );
      }

      const paymentId = `manual-${schoolId}-${idempotencyKey}`;
      const payment = {
        id: paymentId,
        schoolId,
        studentId,
        classId: student.classId || ledger.classId || null,
        feeId: feeId || UNALLOCATED_FEE_ID,
        feeName: feeId
          ? (ledger.fees || []).find((f) => f.feeId === feeId)?.feeName || "Fee"
          : "Multiple fees",
        amountPaid,
        paymentMethod,
        receiptNumber: reference || null,
        academicYear,
        term,
        allocations,
        notes: notes || null,
        reference: reference || null,
        paymentDate: intent.paymentDate,
        createdAt: now().getTime(),
        recordedAt: now().getTime(),
        recordedBy: caller.uid,
        source: "manual_admin_server",
        isOpeningPayment: false,
      };

      const mutation = applyAllocationsToLedger(ledger, allocations);
      const ledgerUpdate = {
        fees: mutation.fees,
        openingPaidAmount: mutation.openingPaidAmount,
        openingBalance: mutation.openingBalance,
        openingStatus: mutation.openingStatus,
        updatedAt: now().getTime(),
      };

      const paymentRef = v2
        ? db.collection("schools").doc(schoolId).collection("payments").doc(paymentId)
        : db.collection("payments").doc(paymentId);

      tx.create(paymentRef, payment);
      tx.update(ledgerRef, ledgerUpdate);
      tx.set(requestRef, {
        fingerprint: key,
        paymentId,
        term,
        academicYear,
        result: {
          success: true,
          paymentId,
          amountPaid,
          allocations,
          balance: mutation.openingBalance,
          idempotent: false,
        },
        createdAt: now().getTime(),
      });

      return {
        success: true,
        paymentId,
        amountPaid,
        allocations,
        balance: mutation.openingBalance,
        term,
        academicYear,
        idempotent: false,
      };
    });

    try {
      await db.collection("activity_logs").add({
        schoolId,
        eventType: "manual_payment_recorded",
        actorRole: caller.role,
        actorUid: caller.uid,
        entityId: result.paymentId,
        createdAt: now().getTime(),
        meta: { amountPaid: result.amountPaid, term: result.term, academicYear: result.academicYear },
      });
    } catch (error) {
      logger.error?.("[ManualPayment] audit failed", error?.message || String(error));
    }

    return result;
  };

  return { recordManualPayment };
};