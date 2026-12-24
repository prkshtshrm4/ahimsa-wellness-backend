import mongoose from 'mongoose';

const who = { _id: false, staffId: mongoose.Schema.Types.ObjectId, name: String, at: Date };

/** A photographed page from the paper file, or a report the patient brought. */
const paperSchema = new mongoose.Schema(
  {
    patientId: { type: mongoose.Schema.Types.ObjectId, ref: 'Patient', required: true, index: true },
    label: { type: String, trim: true, maxlength: 120, default: '' },
    data: { type: Buffer, required: true },
    bytes: Number,
    requestId: { type: String },
    createdBy: who,
    removed: who,
  },
  { timestamps: true }
);

paperSchema.index({ requestId: 1 }, { unique: true, sparse: true });

export default mongoose.model('Paper', paperSchema);
