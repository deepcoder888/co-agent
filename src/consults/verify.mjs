import { childAnswers } from '../concepts/verify.mjs';

export function verifyConsult(record, config, options = {}) {
  return childAnswers({ runId: record.consultId, createdAt: record.createdAt,
    agents: (record.discussion || record.result).lenses.map(s => ({ codexName: s.agent })) }, config, { ...options, markerPrefix: '会诊' });
}
