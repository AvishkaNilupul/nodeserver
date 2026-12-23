const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  account: { type: String, required: true, unique: true },
  steamAccountId: { type: mongoose.Schema.Types.ObjectId, ref: 'SteamAccount', required: true, unique: true },
  steamID: { type: String, required: true, unique: true },
  holdTag: { type: String, required: true, select: false },
  enabled: { type: Boolean, default: false },
  gen: { type: Number, default: 1 },
  refreshToken: { type: String, default: '', select: false },
  inventory: { type: [mongoose.Schema.Types.Mixed], default: [] },
  inventoryAt: { type: Date, default: null },
  command: { type: mongoose.Schema.Types.Mixed, default: null },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  recent: { type: [mongoose.Schema.Types.Mixed], default: [] },
  phase: { type: String, default: 'idle' },
  workerId: { type: String, default: '' },
  leaseUntil: { type: Date, default: null },
  lastSeenAt: { type: Date, default: null },
  lastError: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.models.AlienwareSteamBinding || mongoose.model('AlienwareSteamBinding', schema);
