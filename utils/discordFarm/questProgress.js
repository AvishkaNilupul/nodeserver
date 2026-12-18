// Read-only presentation of progress already reported by Discord.
function questProgress(q) {
  const status = q.userStatus || {};
  const complete = Boolean(status.completed_at || status.claimed_at);
  const tasks = Object.entries(q.taskConfig?.tasks || {}).map(([event, task]) => {
    const target = Number(task?.target);
    const raw = status.progress?.[event]?.value ??
      ((event === 'PLAY_ON_DESKTOP' || event === 'STREAM_ON_DESKTOP') ? status.stream_progress_seconds : null);
    const measured = raw != null && Number.isFinite(Number(raw)) && Number(raw) >= 0;
    const known = Number.isFinite(target) && target > 0;
    const taskComplete = Boolean(status.progress?.[event]?.completed_at) || complete && Object.keys(q.taskConfig?.tasks || {}).length === 1;
    const value = taskComplete && known ? target : measured && known ? Math.min(target, Number(raw)) : measured ? Number(raw) : null;
    return { event, target: known ? target : null, value,
      percent: known && value != null ? Math.floor(value / target * 100) : null };
  });
  return { id: q.id, name: q.name, expiresAt: q.expiresAt,
    state: status.claimed_at ? 'claimed' : status.completed_at ? 'ready to claim' : status.enrolled_at ? 'in progress' : 'not started',
    tasks };
}
module.exports = { questProgress };
