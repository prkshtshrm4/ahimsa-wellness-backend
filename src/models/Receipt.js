import mongoose from 'mongoose';

export const METHODS = ['cash', 'upi', 'cheque', 'card', 'bank'];
const who = { _id: false, staffId: mongoose.Schema.Types.ObjectId, name: String, at: Date };

/** Money received at the desk: the "Details of payment received" table on the paper case sheet. */
const receiptSchema = new mongoose.Schema(
  {
    patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    visitId: { type: mongoose.Schema.Types.ObjectId, ref: 'Visit' },
    date: { type: String, required: true, index: true },
    amountInPaise: { type: Number, required: true, min: 1 },
    method: { type: String, enum: METHODS, required: true },
    particulars: { type: String, trim: true, maxlength: 300, default: '' },
    requestId: { type: String },
    createdBy: who,
    removed: { ...who, reason: String },
  },
  { timestamps: true }
);

receiptSchema.index({ requestId: 1 }, { unique: true, sparse: true });

export default mongoose.model('Receipt', receiptSchema);
