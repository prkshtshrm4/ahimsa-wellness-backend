import mongoose from 'mongoose';
import { nextFileNo } from './Counter.js';

/** One person, one file. Case sheets, visits, payments and papers all point here. */
const patientSchema = new mongoose.Schema(
  {
    firebaseUid: { type: String, unique: true, sparse: true },
    fileNo: { type: String, unique: true, sparse: true }, // P-0001
    paperFileNo: { type: String, trim: true, maxlength: 60 }, // number written on the old paper folder
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true, index: true }, // families often share one, so this is not unique
    email: { type: String, trim: true, lowercase: true },
    age: { type: Number, min: 0, max: 120 },
    gender: { type: String, trim: true, maxlength: 40 },
    address: { type: String, trim: true, maxlength: 500 },
    occupation: { type: String, trim: true, maxlength: 120 },
    alert: { type: String, trim: true, maxlength: 300 }, // allergy, pregnancy, blood thinner...
    openingDueInPaise: { type: Number, default: 0, min: 0 }, // unpaid amount carried over from paper
    lastVisitDate: { type: String, index: true },
    visitCount: { type: Number, default: 0 },
    createdBy: { type: String },
  },
  { timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' } }
);

patientSchema.index({ name: 'text', phone: 'text' });

patientSchema.pre('save', async function giveFileNumber() {
  if (!this.fileNo) this.fileNo = await nextFileNo();
});

export default mongoose.model('Patient', patientSchema);
