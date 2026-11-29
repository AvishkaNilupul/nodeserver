const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  requestKey: {type: String, required: true, unique: true, maxlength: 100},
  requestedServer: {type: String, required: true},
  requestedCountry: {type: String, required: true},
  autoSubmit: {type: Boolean, default: false, immutable: true},
  queueSlot: {type: Number, required: true, min: 0, max: 19},
  state: {type: String, enum: ['queued', 'running', 'waiting-for-user', 'failed', 'completed'], default: 'queued', index: true},
  workerId: {type: String, default: ''},
  leaseToken: {type: String, default: '', select: false},
  localId: {type: String, default: ''},
  message: {type: String, default: '', maxlength: 300},
  claimedAt: {type: Date, default: null},
  finishedAt: {type: Date, default: null},
}, {timestamps: true});
schema.index({workerId: 1}, {name: 'active_worker_unique', unique: true, partialFilterExpression: {state: {$in: ['running', 'waiting-for-user']}}});
schema.index({queueSlot: 1}, {unique: true, partialFilterExpression: {state: {$in: ['queued', 'running', 'waiting-for-user']}}});
module.exports = mongoose.models.LeagueSignupJob || mongoose.model('LeagueSignupJob', schema);
