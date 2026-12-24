import mongoose from 'mongoose';

const who = { _id: false, staffId: mongoose.Schema.Types.ObjectId, name: String, at: Date };

/** One line in the patient's file: what was done on one day, by whom, and what it cost. */
const visitSchema = new mongoose.Schema(
  {
    patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true },
    date: { type: String, required: true, index: true }, // YYYY-MM-DD, centre time
    treatments: [{ _id: false, serviceId: mongoose.Schema.Types.ObjectId, name: String, priceInPaise: Number }],
    notes: { type: String, trim: true, maxlength: 4000, default: '' },
    vitals: {
      bp: { type: String, trim: true, maxlength: 20 },
      pulse: { type: String, trim: true, maxlength: 20 },
      weight: { type: String, trim: true, maxlength: 20 },
      sugar: { type: String, trim: true, maxlength: 20 },
    },
    seenBy: { type: String, trim: true, maxlength: 120, default: '' },
    chargeInPaise: { type: Number, default: 0, min: 0 },
    nextVisitDate: { type: String, index: true },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking' },
    requestId: { type: String }, // makes a repeated tap or a retry on slow internet save only once
    createdBy: who,
    editedBy: who,
    removed: { ...who, reason: String }, // entries are struck out, never erased
  },
  { timestamps: true }
);

visitSchema.index({ patientId: 1, date: -1 });
visitSchema.index({ requestId: 1 }, { unique: true, sparse: true });

export default mongoose.model('Visit', visitSchema);
