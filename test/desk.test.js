import { before, after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

// The token is the staff member's uid; only the Google signature check is replaced.
mock.module('../src/utils/firebaseVerify.js', {
  namedExports: { verifyFirebaseToken: async (token) => ({ uid: token, phone: token.startsWith('+') ? token : null }) },
});
const { default: deskRoutes } = await import('../src/routes/desk.js');
const { default: intakeRoutes } = await import('../src/routes/intake.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
const { default: Staff, ROLE_PRESETS } = await import('../src/models/Staff.js');
const { default: Patient } = await import('../src/models/Patient.js');
const { default: CaseSheet } = await import('../src/models/CaseSheet.js');
const { default: Service } = await import('../src/models/Service.js');
const { default: Visit } = await import('../src/models/Visit.js');
const { default: Booking } = await import('../src/models/Booking.js');
const { default: Receipt } = await import('../src/models/Receipt.js');
const { linkOldRecords, sameName } = await import('../src/services/patientFiles.js');
const { errorHandler } = await import('../src/middleware/error.js');
const { istToday } = await import('../src/utils/ist.js');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/v1', authRoutes, intakeRoutes, deskRoutes);
app.use(errorHandler);
const as = (uid) => ({
  get: (p) => request(app).get(`/v1${p}`).set('Authorization', `Bearer ${uid}`),
  post: (p, b) => request(app).post(`/v1${p}`).set('Authorization', `Bearer ${uid}`).send(b),
  patch: (p, b) => request(app).patch(`/v1${p}`).set('Authorization', `Bearer ${uid}`).send(b),
});
const reception = as('reception');
const doctor = as('doctor');
const therapist = as('therapist');
const sheet = (name, phone) => ({ name, phone, consentAccepted: true, consentSignedName: name, complaintSexual: 'private detail' });
let mongo;
let mud;

before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  await Promise.all([Patient.init(), Visit.init(), Receipt.init()]);
  let n = 0;
  for (const [uid, role] of [['reception', 'Receptionist'], ['doctor', 'Doctor'], ['therapist', 'Therapist']]) {
    n += 1;
    await Staff.create({ firebaseUid: uid, name: uid, email: `${uid}@x.in`, phone: `+91900000000${n}`, ...ROLE_PRESETS[role] });
  }
  mud = await Service.create({ name: 'Mud Therapy Packs', category: 'HYDRO & MUD THERAPY', priceInPaise: 50000, durationMin: 45, capacity: 1, enquiryOnly: true });
});
after(async () => { await mongoose.disconnect(); await mongo?.stop(); });

test('a new file, a visit and a part payment leave the right balance', async () => {
  const made = await reception.post('/desk/patients', { name: 'Asha Rao', phone: '9811111111', paperFileNo: '117', openingDueInPaise: 20000 }).expect(201);
  const { _id, fileNo } = made.body.patient;
  assert.match(fileNo, /^P-\d{4}$/);
  const visit = { serviceIds: [mud._id], notes: 'Felt lighter', chargeInPaise: 50000, received: { amountInPaise: 30000, method: 'upi' }, requestId: 'tap-000001' };
  await reception.post(`/desk/patients/${_id}/visits`, visit).expect(201);
  await reception.post(`/desk/patients/${_id}/visits`, visit).expect(201); // tapped twice
  const { body } = await reception.get(`/desk/patients/${_id}`).expect(200);
  assert.equal(body.visits.length, 1);
  assert.equal(body.receipts.length, 1);
  assert.equal(body.receipts[0].particulars, 'Mud Therapy Packs');
  assert.equal(body.patient.dueInPaise, 40000);
  assert.equal(body.patient.lastVisitDate, istToday());
  for (const q of ['asha', 'RAO ash', '98111 11111', '117', fileNo.toLowerCase()]) {
    const found = await reception.get(`/desk/patients?q=${encodeURIComponent(q)}`).expect(200);
    assert.equal(found.body.patients[0]?.name, 'Asha Rao', q);
  }
  const today = await reception.get('/desk/day').expect(200);
  assert.deepEqual(today.body.received, { upi: 30000 });
  assert.equal(today.body.visits[0].name, 'Asha Rao');
});

test('a removed payment stays on record but no longer counts', async () => {
  const { body: made } = await reception.post('/desk/patients', { name: 'Ravi', phone: '9822222222' }).expect(201);
  const url = `/desk/patients/${made.patient._id}`;
  const { body: r } = await reception.post(`${url}/receipts`, { amountInPaise: 10000, method: 'cash' }).expect(201);
  await reception.post(`/desk/receipts/${r.receiptId}/remove`, {}).expect(422);
  await reception.post(`/desk/receipts/${r.receiptId}/remove`, { reason: 'Wrong patient' }).expect(200);
  const { body } = await reception.get(url).expect(200);
  assert.equal(body.patient.dueInPaise, 0);
  assert.equal(body.receipts[0].removed.reason, 'Wrong patient');
});

test('a shared family phone never merges two people', async () => {
  await request(app).post('/v1/intake').send(sheet('Meena Gupta', '9833333333')).expect(201);
  await request(app).post('/v1/intake').send(sheet('Mrs. meena  gupta', '9833333333')).expect(201);
  await request(app).post('/v1/intake').send(sheet('Rohan Gupta', '9833333333')).expect(201);
  const files = await Patient.find({ phone: '+919833333333' }).sort({ name: 1 });
  assert.deepEqual(files.map((p) => p.name), ['Meena Gupta', 'Rohan Gupta']);
  assert.equal(await CaseSheet.countDocuments({ patientId: files[0]._id }), 2);
  const clash = await reception.post('/desk/patients', { name: 'Kiran Gupta', phone: '9833333333' }).expect(409);
  assert.equal(clash.body.error.details.patients.length, 2);
  await reception.post('/desk/patients', { name: 'Kiran Gupta', phone: '9833333333', sameNumberOk: true }).expect(201);
  assert.ok(sameName('अनीता देवी', 'अनीता  देवी'));
  assert.ok(!sameName('', ''));
});

test('only clinical staff see case sheet answers, and therapists see no money', async () => {
  const p = await Patient.findOne({ name: 'Rohan Gupta' });
  const forDoctor = await doctor.get(`/desk/patients/${p._id}`).expect(200);
  assert.equal(forDoctor.body.caseSheets[0].complaintSexual, 'private detail');
  const forDesk = await reception.get(`/desk/patients/${p._id}`).expect(200);
  assert.equal(forDesk.body.caseSheets[0].limited, true);
  assert.ok(!JSON.stringify(forDesk.body).includes('private detail'));
  await therapist.post(`/desk/patients/${p._id}/visits`, { serviceIds: [mud._id], chargeInPaise: 1 }).expect(201);
  assert.equal((await Visit.findOne({ patientId: p._id })).chargeInPaise, 50000);
  const forTherapist = await therapist.get(`/desk/patients/${p._id}`).expect(200);
  assert.ok(!/InPaise/.test(JSON.stringify(forTherapist.body)));
  await therapist.post(`/desk/patients/${p._id}/receipts`, { amountInPaise: 100, method: 'cash' }).expect(403);
  await as('stranger').get('/desk/patients').expect(401);
  await as('+919833333333').get(`/desk/patients/${p._id}`).expect(403);
});

test('photographed pages are stored, private and removable', async () => {
  const p = await Patient.findOne({ name: 'Rohan Gupta' });
  const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7)]);
  const send = (body) => request(app).post(`/v1/desk/patients/${p._id}/papers?label=Old%20file`).set('Authorization', 'Bearer reception').set('Content-Type', 'image/jpeg').send(body);
  await send(Buffer.from('<script>not a photo</script>'.repeat(9))).expect(422);
  const { body } = await send(photo).expect(201);
  const got = await reception.get(`/desk/papers/${body.paperId}`).expect(200);
  assert.ok(got.body.equals(photo));
  await therapist.get(`/desk/papers/${body.paperId}`).expect(403);
  await reception.post(`/desk/papers/${body.paperId}/remove`, {}).expect(200);
  await reception.get(`/desk/papers/${body.paperId}`).expect(404);
});

test('a website booking gets a file, and its visit is not charged twice', async () => {
  const booking = await Booking.create({ reference: 'AWC-1', serviceId: mud._id, date: istToday(), startTime: '09:00', status: 'confirmed', serviceSnapshot: { name: 'Mud' }, patientSnapshot: { name: 'Leela', phone: '9866666666' }, amounts: { totalInPaise: 50000, balanceInPaise: 50000 } });
  const day = await reception.get('/desk/day').expect(200);
  assert.ok(day.body.expected.some((e) => e.name === 'Leela'));
  const { body: { patientId } } = await reception.post(`/desk/bookings/${booking._id}/file`, {}).expect(200);
  await reception.post(`/desk/patients/${patientId}/visits`, { bookingId: booking._id, serviceIds: [mud._id], chargeInPaise: 50000 }).expect(201);
  const { body } = await reception.get(`/desk/patients/${patientId}`).expect(200);
  assert.equal(body.patient.dueInPaise, 50000);
  assert.equal(body.bookings[0].status, 'completed');
});

test('older records are filed once, and running it again changes nothing', async () => {
  await CaseSheet.collection.insertOne({ patientNo: 'OLD-1', name: 'Sunil', phone: '+919844444444', consentAccepted: true, patientId: null, createdAt: new Date() });
  await Patient.collection.insertOne({ name: 'From before', phone: '+919855555555' });
  assert.deepEqual(await linkOldRecords(), { sheets: 1, numbered: 1 });
  assert.deepEqual(await linkOldRecords(), { sheets: 0, numbered: 0 });
  assert.match((await Patient.findOne({ name: 'From before' })).fileNo, /^P-\d{4}$/);
});

test('typing someone else’s number at sign-in does not open their file', async () => {
  const before = await Patient.countDocuments();
  await as('google-user').get('/me').expect(200); // the app always asks this first
  await as('google-user').post('/auth/session', { name: 'Stranger', phone: '9811111111' }).expect(200);
  assert.equal((await Patient.findOne({ name: 'Asha Rao' })).firebaseUid, undefined);
  assert.equal(await Patient.countDocuments(), before + 1);
});
