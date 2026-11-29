// A pending check belongs to one exact draft. Editing or leaving it invalidates late replies.
export function roomClarifier(room, api, emit) {
  const state = { enabled: room === 'consult', loading: false, questions: [], error: '', pending: false };
  let generation = 0, loaded = false, settingsWork = Promise.resolve();
  function reset() { generation++; Object.assign(state, { loading: false, questions: [], error: '', pending: false }); }
  return {
    state, reset,
    async load() {
      if (loaded) return; loaded = true;
      const version = generation;
      try { const settings = await api('/api/settings'); if (version === generation && typeof settings.clarify?.[room] === 'boolean') state.enabled = settings.clarify[room]; }
      catch { /* Defaults also work before settings have ever been saved. */ }
    },
    async setEnabled(enabled) {
      reset(); state.enabled = enabled; emit();
      const save = settingsWork.then(() => api('/api/settings', { clarify: { [room]: enabled } }, 'PUT'));
      settingsWork = save.catch(() => {});
      try { await save; } catch (error) { state.error = error.message; }
      emit();
    },
    answer(index, answer) { if (state.questions[index]) state.questions[index].answer = answer; },
    answers(skip = false) { return state.questions.map(q => ({ question: q.question, answer: skip ? '' : q.answer || '' })); },
    async check(input, options) {
      if (!state.enabled) return true;
      if (state.loading) return false;
      const version = ++generation;
      Object.assign(state, { loading: true, pending: true, questions: [], error: '' }); emit();
      try {
        const result = await api('/api/rooms/clarify', { room, input, ...(options ? { options } : {}) });
        if (version !== generation) return false;
        if (typeof result?.enough !== 'boolean' || !Array.isArray(result.questions)) throw new Error('澄清响应无效');
        if (result.enough || !result.questions.length) { state.pending = false; return true; }
        state.questions = result.questions.map(q => ({ ...q, answer: '' })); return false;
      } catch (error) { if (version === generation) state.error = error.message; return false; }
      finally { if (version === generation) { state.loading = false; emit(); } }
    },
  };
}
