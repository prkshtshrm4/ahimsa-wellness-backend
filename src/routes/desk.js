import express, { Router } from 'express';
import { authenticate, requireAnyModule } from '../middleware/auth.js';
import { asyncHandler } from '../middleware/error.js';
import Patient from '../models/Patient.js';
import CaseSheet from '../models/CaseSheet.js';
import Visit from '../models/Visit.js';
import Receipt, { METHODS } from '../models/Receipt.js';
import Paper from '../models/Paper.js';
import Booking from '../models/Booking.js';
import Service from '../models/Service.js';
import { nextPatientNo } from '../models/Counter.js';
import { duesFor, findOrStartFile, refreshVisitSummary } from '../services/patientFiles.js';
import { normalizePhone } from '../utils/phone.js';
import { istToday, isDay } from '../utils/ist.js';
import ApiError from '../utils/ApiError.js';

/* Who may do what. Uses the permissions staff already have, so nobody needs to be set up again. */
const VIEW = ['bookings.create', 'bookings.manage', 'cases.manage', 'intake.read', 'payments.collect', 'schedule.own'];
const DESK = ['bookings.create', 'bookings.manage', 'cases.manage', 'intake.read'];
const CLINICAL = ['cases.manage', 'intake.read'];
const SEE_MONEY = ['payments.collect', 'bookings.manage', 'invoices.read'];
const SENIOR = ['cases.manage', 'bookings.manage'];

const router = Router();
const can = (req, list) => list.some((m) => (req.auth.staff.grantedModules || []).includes(m));
const allow = (list) => [authenticate({ provisionPatient: false }), requireAnyModule(...list)];
const signed = (req) => ({ staffId: req.auth.staff._id, name: req.auth.staff.name, at: new Date() });
const LIVE = { 'removed.at': { $exists: false } };
const text = (v, max) => String(v ?? '').trim().slice(0, max);
const escape = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function paise(value, field) {
  if (value === undefined || value === null || value === '') return 0;
  if (!Number.isSafeInteger(value) || value < 0 || value > 1e9) throw ApiError.validation([field], 'Enter a valid amount.');
  return value;
}
function day(value, field, { future = true } = {}) {
  if (!isDay(value)) throw ApiError.validation([field], 'Enter a valid date.');
  if (!future && value > istToday()) throw ApiError.validation([field], 'This date is in the future.');
  return value;
}
const requestId = (v) => (/^[\w-]{8,80}$/.test(v || '') ? v : undefined);

async function findPatient(id) {
  const patient = await Patient.findById(id);
  if (!patient) throw ApiError.notFound('Patient file not found.');
  return patient;
}

/** Creates once per requestId. A second identical request gets the first record back. */
async function createOnce(Model, doc, key) {
  if (key) {
    const saved = await Model.findOne({ requestId: key });
    if (saved) {
      if (String(saved.patientId) !== String(doc.patientId)) throw ApiError.conflict('request_reused', 'Please try saving again.');
      return saved;
    }
  }
  try {
    return await Model.create({ ...doc, ...(key ? { requestId: key } : {}) });
  } catch (err) {
    if (err?.code === 11000 && key) return Model.findOne({ requestId: key });
    throw err;
  }
}

const card = (p, due) => ({
  _id: p._id, fileNo: p.fileNo, paperFileNo: p.paperFileNo || '', name: p.name, phone: p.phone || '', age: p.age,
  gender: p.gender || '', lastVisitDate: p.lastVisitDate || '', visitCount: p.visitCount || 0, dueInPaise: due,
});
async function cards(req, patients) {
  const dues = can(req, SEE_MONEY) ? await duesFor(patients) : null;
  return patients.map((p) => card(p, dues?.get(String(p._id))));
}

/* ─── Find or open a file ─────────────────────────────────────────────── */

router.get('/desk/patients', ...allow(VIEW), asyncHandler(async (req, res) => {
  const q = text(req.query.q, 80);
  let filter = {};
  if (q) {
    const digits = q.replace(/\D/g, '');
    const words = q.split(/\s+/).map((w) => ({ name: new RegExp(escape(w), 'i') }));
    filter = { $or: [{ $and: words }, { fileNo: new RegExp(`^P-0*${escape(q.replace(/^p-?0*/i, ''))}$`, 'i') }, { paperFileNo: new RegExp(escape(q), 'i') }] };
    if (digits.length >= 4) filter.$or.push({ phone: new RegExp(digits.slice(-10)) });
  }
  const patients = await Patient.find(filter).sort(q ? { name: 1 } : { updatedAt: -1 }).limit(30).lean();
  res.json({ patients: await cards(req, patients) });
}));

const DETAILS = { name: 120, email: 160, gender: 40, address: 500, occupation: 120, alert: 300, paperFileNo: 60 };
function details(req, body) {
  const out = {};
  for (const [key, max] of Object.entries(DETAILS)) if (body[key] !== undefined) out[key] = text(body[key], max);
  if (body.name !== undefined && !out.name) throw ApiError.validation(['name'], 'Write the patient’s name.');
  if (body.phone !== undefined) {
    out.phone = normalizePhone(body.phone);
    if (out.phone && !/^\+91[6-9]\d{9}$/.test(out.phone)) throw ApiError.validation(['phone'], 'Mobile number should have 10 digits.');
  }
  if (body.age !== undefined) {
    out.age = body.age === '' || body.age === null ? undefined : Number(body.age);
    if (out.age !== undefined && !(out.age >= 0 && out.age <= 120)) throw ApiError.validation(['age'], 'Check the age.');
  }
  if (body.openingDueInPaise !== undefined) {
    if (!can(req, ['payments.collect'])) throw ApiError.forbidden('payments.collect');
    out.openingDueInPaise = paise(body.openingDueInPaise, 'openingDueInPaise');
  }
  return out;
}

router.post('/desk/patients', ...allow(DESK), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const data = details(req, { ...b, name: b.name ?? '' });
  if (data.phone && !b.sameNumberOk) {
    const matches = await Patient.find({ phone: data.phone }).limit(10).lean();
    if (matches.length) {
      throw ApiError.conflict('number_has_file', 'This mobile number already has a file.', { patients: await cards(req, matches) });
    }
  }
  const patient = await Patient.create({ ...data, createdBy: req.auth.staff.name });
  res.status(201).json({ patient: card(patient, data.openingDueInPaise || 0) });
}));

router.patch('/desk/patients/:id', ...allow(DESK), asyncHandler(async (req, res) => {
  const patient = await findPatient(req.params.id);
  patient.set(details(req, req.body || {}));
  await patient.save();
  res.json({ ok: true });
}));

router.get('/desk/patients/:id', ...allow(VIEW), asyncHandler(async (req, res) => {
  const patient = await findPatient(req.params.id);
  if (!patient.fileNo) await patient.save();
  const money = can(req, SEE_MONEY);
  const clinical = can(req, CLINICAL);
  const papersAllowed = can(req, DESK);
  const [visits, receipts, sheets, papers, bookings, dues] = await Promise.all([
    Visit.find({ patientId: patient._id }).sort({ date: -1, createdAt: -1 }).lean(),
    money ? Receipt.find({ patientId: patient._id }).sort({ date: -1, createdAt: -1 }).lean() : [],
    CaseSheet.find({ patientId: patient._id }).sort({ createdAt: -1 }).lean(),
    papersAllowed ? Paper.find({ patientId: patient._id, ...LIVE }).select('-data').sort({ createdAt: 1 }).lean() : [],
    Booking.find({ patientId: patient._id }).sort({ date: -1, startTime: -1 }).limit(100).lean(),
    money ? duesFor([patient]) : null,
  ]);
  res.json({
    patient: {
      ...card(patient, dues?.get(String(patient._id))),
      email: patient.email || '', address: patient.address || '', occupation: patient.occupation || '', alert: patient.alert || '',
      ...(money ? { openingDueInPaise: patient.openingDueInPaise || 0 } : {}),
    },
    visits: visits.map((v) => ({ ...v, requestId: undefined, ...(money ? {} : { chargeInPaise: undefined, treatments: v.treatments.map((t) => ({ name: t.name })) }) })),
    receipts: receipts.map((r) => ({ ...r, requestId: undefined })),
    caseSheets: clinical ? sheets : sheets.map((s) => ({ _id: s._id, patientNo: s.patientNo, createdAt: s.createdAt, limited: true })),
    papers: papers.map((p) => ({ _id: p._id, label: p.label, createdAt: p.createdAt, by: p.createdBy?.name })),
    bookings: bookings.map((b) => ({
      _id: b._id, reference: b.reference, date: b.date, startTime: b.startTime, name: b.serviceSnapshot?.name, status: b.status, note: b.patientSnapshot?.reason || '',
      ...(money ? { totalInPaise: b.amounts?.totalInPaise, balanceInPaise: b.amounts?.balanceInPaise } : {}),
    })),
  });
}));

/* ─── Visits ──────────────────────────────────────────────────────────── */

async function visitFields(req, b, patientId) {
  const out = {};
  if (b.date !== undefined) out.date = day(b.date, 'date', { future: false });
  if (b.notes !== undefined) out.notes = text(b.notes, 4000);
  if (b.seenBy !== undefined) out.seenBy = text(b.seenBy, 120);
  if (b.nextVisitDate !== undefined) out.nextVisitDate = b.nextVisitDate ? day(b.nextVisitDate, 'nextVisitDate') : undefined;
  if (b.vitals !== undefined) out.vitals = Object.fromEntries(['bp', 'pulse', 'weight', 'sugar'].map((k) => [k, text(b.vitals?.[k], 20)]).filter(([, v]) => v));
  if (b.serviceIds !== undefined) {
    if (!Array.isArray(b.serviceIds) || b.serviceIds.length > 20) throw ApiError.validation(['serviceIds']);
    const found = await Service.find({ _id: { $in: b.serviceIds } }).lean();
    out.treatments = b.serviceIds.map((id) => found.find((s) => String(s._id) === String(id))).filter(Boolean)
      .map((s) => ({ serviceId: s._id, name: s.name, priceInPaise: s.priceInPaise }));
  }
  if (b.bookingId) {
    const booking = await Booking.findOne({ _id: b.bookingId, patientId });
    if (!booking) throw ApiError.notFound('Booking not found.');
    out.bookingId = booking._id;
    out.chargeInPaise = 0; // already billed on the booking
  } else if (b.chargeInPaise !== undefined && can(req, ['payments.collect'])) {
    out.chargeInPaise = paise(b.chargeInPaise, 'chargeInPaise');
  } else if (out.treatments && !can(req, ['payments.collect'])) {
    out.chargeInPaise = out.treatments.reduce((n, t) => n + t.priceInPaise, 0);
  }
  return out;
}

router.post('/desk/patients/:id/visits', ...allow(VIEW), asyncHandler(async (req, res) => {
  const patient = await findPatient(req.params.id);
  const b = req.body || {};
  const fields = await visitFields(req, { date: istToday(), serviceIds: [], notes: '', ...b }, patient._id);
  if (!fields.treatments.length && !fields.notes) throw ApiError.validation(['serviceIds', 'notes'], 'Choose a treatment or write a note.');
  let received = null;
  if (b.received?.amountInPaise) received = receiptFields(req, { ...b.received, date: fields.date });
  const key = requestId(b.requestId);
  const visit = await createOnce(Visit, { ...fields, patientId: patient._id, createdBy: signed(req) }, key);
  if (received) {
    await createOnce(Receipt, {
      ...received, particulars: received.particulars || visit.treatments.map((t) => t.name).join(', '),
      patientId: patient._id, visitId: visit._id, createdBy: signed(req),
    }, key && `${key}-paid`);
  }
  if (fields.bookingId) await Booking.updateOne({ _id: fields.bookingId, status: { $in: ['confirmed', 'partiallyPaid', 'pendingPayment', 'open'] } }, { $set: { status: 'completed' }, $unset: { holdExpiresAt: 1 } });
  await refreshVisitSummary(patient._id);
  res.status(201).json({ visitId: visit._id });
}));

async function editableVisit(req) {
  const visit = await Visit.findOne({ _id: req.params.id, ...LIVE });
  if (!visit) throw ApiError.notFound('This entry was already removed.');
  const mine = String(visit.createdBy?.staffId) === String(req.auth.staff._id) && istToday(visit.createdAt.getTime()) === istToday();
  if (!mine && !can(req, SENIOR)) throw ApiError.forbidden('cases.manage', 'Only a doctor or manager can change an older entry.');
  return visit;
}

router.patch('/desk/visits/:id', ...allow(VIEW), asyncHandler(async (req, res) => {
  const visit = await editableVisit(req);
  const { bookingId, ...body } = req.body || {};
  const fields = await visitFields(req, body, visit.patientId);
  if (visit.bookingId) delete fields.chargeInPaise;
  visit.set({ ...fields, editedBy: signed(req) });
  await visit.save();
  await refreshVisitSummary(visit.patientId);
  res.json({ ok: true });
}));

router.post('/desk/visits/:id/remove', ...allow(VIEW), asyncHandler(async (req, res) => {
  const visit = await editableVisit(req);
  visit.removed = { ...signed(req), reason: text(req.body?.reason, 300) };
  await visit.save();
  await refreshVisitSummary(visit.patientId);
  res.json({ ok: true });
}));

/** A website booking made without signing in has no file yet. */
router.post('/desk/bookings/:id/file', ...allow(DESK), asyncHandler(async (req, res) => {
  const booking = await Booking.findById(req.params.id);
  if (!booking) throw ApiError.notFound('Booking not found.');
  if (!booking.patientId) {
    const { name, phone } = booking.patientSnapshot || {};
    if (!name) throw ApiError.validation(['name'], 'This booking has no name.');
    const patient = await findOrStartFile({ name, phone: normalizePhone(phone) }, req.auth.staff.name);
    await patient.save();
    booking.patientId = patient._id;
    await booking.save();
  }
  res.json({ patientId: booking.patientId });
}));

/* ─── Money ───────────────────────────────────────────────────────────── */

function receiptFields(req, b) {
  if (!can(req, ['payments.collect'])) throw ApiError.forbidden('payments.collect', 'You cannot record payments.');
  const amountInPaise = paise(b.amountInPaise, 'amountInPaise');
  if (!amountInPaise) throw ApiError.validation(['amountInPaise'], 'Enter the amount received.');
  if (!METHODS.includes(b.method)) throw ApiError.validation(['method'], 'Choose how it was paid.');
  return { amountInPaise, method: b.method, particulars: text(b.particulars, 300), date: day(b.date || istToday(), 'date', { future: false }) };
}

router.post('/desk/patients/:id/receipts', ...allow(['payments.collect']), asyncHandler(async (req, res) => {
  const patient = await findPatient(req.params.id);
  const receipt = await createOnce(Receipt, { ...receiptFields(req, req.body || {}), patientId: patient._id, createdBy: signed(req) }, requestId(req.body?.requestId));
  res.status(201).json({ receiptId: receipt._id });
}));

router.post('/desk/receipts/:id/remove', ...allow(['payments.collect']), asyncHandler(async (req, res) => {
  const reason = text(req.body?.reason, 300);
  if (!reason) throw ApiError.validation(['reason'], 'Write why this payment is being removed.');
  const receipt = await Receipt.findOne({ _id: req.params.id, ...LIVE });
  if (!receipt) throw ApiError.notFound('This payment was already removed.');
  receipt.removed = { ...signed(req), reason };
  await receipt.save();
  res.json({ ok: true });
}));

/* ─── Case sheet and papers ───────────────────────────────────────────── */

router.post('/desk/patients/:id/case-sheet', ...allow(['cases.manage']), asyncHandler(async (req, res) => {
  const p = await findPatient(req.params.id);
  const sheet = await CaseSheet.create({
    patientNo: await nextPatientNo(), patientId: p._id, name: p.name, phone: p.phone || 'not given', age: p.age, gender: p.gender, address: p.address,
    occupation: p.occupation, email: p.email, dateOfAdmission: istToday(), consentAccepted: false, source: 'frontDesk',
  });
  res.status(201).json({ caseSheetId: sheet._id });
}));

const isPhoto = (b) => Buffer.isBuffer(b) && b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

router.post('/desk/patients/:id/papers', ...allow(DESK), express.raw({ type: 'image/jpeg', limit: '3mb' }), asyncHandler(async (req, res) => {
  const patient = await findPatient(req.params.id);
  if (!isPhoto(req.body)) throw ApiError.validation(['photo'], 'This photo could not be read.');
  const paper = await createOnce(Paper, {
    patientId: patient._id, label: text(req.query.label, 120), data: req.body, bytes: req.body.length, createdBy: signed(req),
  }, requestId(req.query.requestId));
  res.status(201).json({ paperId: paper._id });
}));

router.get('/desk/papers/:id', ...allow(DESK), asyncHandler(async (req, res) => {
  const paper = await Paper.findOne({ _id: req.params.id, ...LIVE });
  if (!paper) throw ApiError.notFound('Page not found.');
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }).send(paper.data);
}));

router.post('/desk/papers/:id/remove', ...allow(DESK), asyncHandler(async (req, res) => {
  await Paper.updateOne({ _id: req.params.id, ...LIVE }, { $set: { removed: signed(req) } });
  res.json({ ok: true });
}));

/* ─── The day's register ──────────────────────────────────────────────── */

router.get('/desk/treatments', ...allow(VIEW), asyncHandler(async (_req, res) => {
  const rows = await Service.find({ active: true }).sort({ kind: -1, name: 1 }).lean();
  res.json({ treatments: rows.map((s) => ({ _id: s._id, name: s.name, kind: s.kind || 'service', priceInPaise: s.priceInPaise, priceLabel: s.priceLabel || '' })) });
}));

router.get('/desk/day', ...allow(VIEW), asyncHandler(async (req, res) => {
  const date = req.query.date ? day(req.query.date, 'date') : istToday();
  const start = new Date(`${date}T00:00:00+05:30`);
  const money = can(req, SEE_MONEY);
  const [visits, receipts, bookings, followUps, forms] = await Promise.all([
    Visit.find({ date, ...LIVE }).sort({ createdAt: -1 }).populate('patientId', 'name phone fileNo').lean(),
    money ? Receipt.find({ date, ...LIVE }).select('method amountInPaise').lean() : [],
    Booking.find({ date, status: { $in: ['confirmed', 'partiallyPaid', 'pendingPayment'] } }).sort({ startTime: 1 }).lean(),
    Visit.find({ nextVisitDate: date, ...LIVE }).populate('patientId', 'name phone fileNo lastVisitDate').lean(),
    can(req, DESK) ? CaseSheet.find({ createdAt: { $gte: start, $lt: new Date(start.getTime() + 864e5) }, source: 'qr' }).select('name phone patientId patientNo createdAt').sort({ createdAt: -1 }).lean() : [],
  ]);
  const came = new Set(visits.map((v) => String(v.patientId?._id)));
  const seen = new Set();
  const received = {};
  for (const r of receipts) received[r.method] = (received[r.method] || 0) + r.amountInPaise;
  res.json({
    date,
    visits: visits.filter((v) => v.patientId).map((v) => ({ _id: v._id, patientId: v.patientId._id, name: v.patientId.name, fileNo: v.patientId.fileNo, treatments: v.treatments.map((t) => t.name), seenBy: v.seenBy, ...(money ? { chargeInPaise: v.chargeInPaise } : {}) })),
    expected: [
      ...bookings.map((b) => ({ kind: 'booking', _id: b._id, patientId: b.patientId, name: b.patientSnapshot?.name || '', phone: b.patientSnapshot?.phone || '', time: b.startTime, what: b.serviceSnapshot?.name })),
      ...followUps.filter((v) => {
        const id = String(v.patientId?._id);
        if (!v.patientId || came.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      }).map((v) => ({ kind: 'followUp', _id: v._id, patientId: v.patientId._id, name: v.patientId.name, phone: v.patientId.phone || '', what: v.treatments.map((t) => t.name).join(', ') })),
    ],
    forms: forms.map((f) => ({ _id: f._id, patientId: f.patientId, name: f.name, phone: f.phone, at: f.createdAt })),
    ...(money ? { received } : {}),
  });
}));

export default router;
