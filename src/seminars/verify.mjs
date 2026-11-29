import { childAnswers } from '../concepts/verify.mjs';

export function verifySeminar(record, config, options = {}) {
  return childAnswers({ runId: record.seminarId, createdAt: record.createdAt,
    agents: (record.discussion || record.result).selected.map(s => ({ codexName: s.agent })) }, config, { ...options, markerPrefix: '研讨' });
}
