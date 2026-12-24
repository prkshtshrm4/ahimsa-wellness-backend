import Patient from '../models/Patient.js';
import CaseSheet from '../models/CaseSheet.js';
import Visit from '../models/Visit.js';
import Receipt from '../models/Receipt.js';
import Booking from '../models/Booking.js';
import { nextFileNo } from '../models/Counter.js';

export const sameName = (a = '', b = '') => {
  const clean = (v) => v.toLowerCase().replace(/\b(mr|mrs|ms|miss|dr|smt|shri|sh)\b\.?/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
  return Boolean(clean(a)) && clean(a) === clean(b);
};

/**
 * The file this person already has, or a new one. A shared family phone is not
 * enough to match: the name must match too, so two people never share a file.
 */
export async function findOrStartFile({ name, phone }, createdBy) {
  const candidates = phone ? await Patient.find({ phone }) : [];
  return candidates.find((p) => sameName(p.name, name)) || new Patient({ name, phone, createdBy });
}

export async function fileForCaseSheet(sheet) {
  const patient = await findOrStartFile(sheet, 'Intake form');
  for (const key of ['age', 'gender', 'address', 'occupation', 'email']) {
    if (!patient[key] && sheet[key]) patient[key] = sheet[key];
  }
  await patient.save();
  await CaseSheet.updateOne({ _id: sheet._id }, { $set: { patientId: patient._id } });
  return patient;
}

/** Brings older records into files. Only adds links and numbers, so it is safe to run on every start. */
export async function linkOldRecords() {
  let sheets = 0;
  let numbered = 0;
  for await (const sheet of CaseSheet.find({ patientId: null }).select('-consentSignatureDataUrl').sort({ createdAt: 1 }).lean().cursor()) {
    await fileForCaseSheet(sheet);
    sheets += 1;
  }
  for await (const p of Patient.find({ fileNo: { $exists: false } }).select('_id').sort({ createdAt: 1 }).lean().cursor()) {
    await Patient.updateOne({ _id: p._id, fileNo: { $exists: false } }, { $set: { fileNo: await nextFileNo() } });
    numbered += 1;
  }
  return { sheets, numbered };
}

const OWED_BOOKINGS = ['partiallyPaid', 'confirmed', 'completed'];

/** What each patient owes: carried over + visit charges + unpaid bookings - money received. */
export async function duesFor(patients) {
  const ids = patients.map((p) => p._id);
  const live = { patientId: { $in: ids }, 'removed.at': { $exists: false } };
  const sum = (field) => ({ $group: { _id: '$patientId', total: { $sum: field } } });
  const [visits, receipts, bookings] = await Promise.all([
    Visit.aggregate([{ $match: live }, sum('$chargeInPaise')]),
    Receipt.aggregate([{ $match: live }, sum('$amountInPaise')]),
    Booking.aggregate([{ $match: { patientId: { $in: ids }, status: { $in: OWED_BOOKINGS } } }, sum('$amounts.balanceInPaise')]),
  ]);
  const at = (rows, id) => rows.find((r) => String(r._id) === String(id))?.total || 0;
  return new Map(patients.map((p) => [
    String(p._id),
    (p.openingDueInPaise || 0) + at(visits, p._id) + at(bookings, p._id) - at(receipts, p._id),
  ]));
}

/** Keeps the search list's "last visit" and count true after an entry is added, moved or struck out. */
export async function refreshVisitSummary(patientId) {
  const live = { patientId, 'removed.at': { $exists: false } };
  const [last, visitCount] = await Promise.all([
    Visit.findOne(live).sort({ date: -1 }).select('date').lean(),
    Visit.countDocuments(live),
  ]);
  await Patient.updateOne({ _id: patientId }, last ? { $set: { lastVisitDate: last.date, visitCount } } : { $set: { visitCount }, $unset: { lastVisitDate: 1 } });
}
