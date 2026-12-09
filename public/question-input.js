export function asyncQuestions(item) {
  if (item.type !== 'agentMessage') return [];
  if (item.questions?.length) return item.questions.map((question, index) => ({
    id: String(index), question: question.title,
    options: (question.options || []).map((label) => ({ label })),
  }));
  if (item.delivery === 'async' && item.text) return [{ id: '0', question: item.text, options: [] }];
  return [];
}

export function questionClientId(item) { return `panel-question:${item.id}`; }

export function questionReply(questions, answers) {
  return questions.map((question) => `> ${question.question.replaceAll('\n', '\n> ')}\n\n${answers[question.id].answers.join('\n')}`).join('\n\n');
}

export function readQuestionDraft(key) {
  try { return JSON.parse(sessionStorage.getItem(`codex-panel-question:${key}`) || '{}'); }
  catch { return {}; }
}

const ignoredQuestions = new Map();
const ignorePrefix = 'codex-panel-question-ignored:';

function questionVisibility(key, questions, turnId = null) {
  const storageKey = ignorePrefix + key;
  const signature = JSON.stringify({ turnId, questions });
  let stored = ignoredQuestions.get(storageKey);
  if (!ignoredQuestions.has(storageKey)) {
    try { stored = localStorage.getItem(storageKey); } catch { /* Browser storage may be unavailable. */ }
  }
  return stored === signature ? 'ignored' : stored === `dismissed:${signature}` ? 'dismissed' : 'visible';
}

export function isQuestionDismissed(key, questions) {
  return questionVisibility(key, questions) === 'dismissed';
}

export function refreshIgnoredQuestions(container) {
  ignoredQuestions.clear();
  for (const form of container.querySelectorAll('.question-card')) form.refreshIgnored?.();
}

export function questionForm({ key, title, questions, onSubmit, onDismiss, native = false, turnId = null }) {
  const form = document.createElement('form');
  form.className = 'request-card question-card';
  form.dataset.questionKey = key;
  const heading = document.createElement('strong');
  heading.textContent = title;
  const header = document.createElement('div');
  header.className = 'question-header';
  const ignore = document.createElement('button');
  ignore.type = 'button';
  ignore.className = 'secondary';
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'secondary';
  dismiss.textContent = 'Dismiss';
  dismiss.title = native ? 'Close this request without an answer; Codex can continue' : 'Remove this outdated question from this browser';
  const headerActions = document.createElement('div');
  headerActions.className = 'question-header-actions';
  headerActions.append(ignore, dismiss);
  const ignoredNote = document.createElement('small');
  ignoredNote.className = 'question-ignored-note';
  ignoredNote.textContent = native ? 'No answer sent. Codex may still be waiting.' : 'Hidden in this browser. No answer sent.';
  header.append(heading, headerActions);
  form.append(header, ignoredNote);
  const storageKey = ignorePrefix + key;
  const signature = JSON.stringify({ turnId, questions });
  let ignored = false;
  form.refreshIgnored = () => {
    ignored = questionVisibility(key, questions, turnId) === 'ignored';
    form.classList.toggle('is-ignored', ignored);
    heading.textContent = ignored ? 'Question ignored' : title;
    ignore.textContent = ignored ? 'Show question' : 'Ignore';
    ignore.title = ignored ? 'Restore this question and its draft' : 'Hide this question without sending an answer';
    ignoredNote.hidden = !ignored;
  };
  ignore.addEventListener('click', () => {
    ignoredQuestions.set(storageKey, ignored ? null : signature);
    try {
      if (ignored) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, signature);
    } catch { /* Keep ignoring usable without browser storage. */ }
    form.refreshIgnored();
  });
  form.refreshIgnored();
  const draft = readQuestionDraft(key);
  draft.answers ||= {};
  const save = () => {
    const saved = { ...draft, answers: { ...draft.answers } };
    for (const question of questions) if (question.isSecret) delete saved.answers[question.id];
    try { sessionStorage.setItem(`codex-panel-question:${key}`, JSON.stringify(saved)); } catch { /* Keep the live form usable. */ }
  };
  const fields = [];
  for (const question of questions) {
    const field = document.createElement('fieldset');
    field.className = 'question';
    const legend = document.createElement('legend');
    legend.textContent = question.question;
    field.append(legend);
    const options = document.createElement('div');
    options.className = 'question-options';
    const typed = document.createElement(question.isSecret ? 'input' : 'textarea');
    if (question.isSecret) typed.type = 'password';
    else typed.rows = 2;
    typed.setAttribute('aria-label', `${question.question} — typed answer`);
    typed.placeholder = question.options?.length ? 'Or type another answer…' : 'Your answer…';
    typed.autocomplete = 'off';
    typed.value = draft.answers[question.id]?.text || '';
    let selected = draft.answers[question.id]?.selected ?? (question.options?.[0]?.label || '');
    const store = () => { draft.answers[question.id] = { selected, text: typed.value }; save(); };
    const update = () => {
      for (const button of options.children) button.setAttribute('aria-pressed', String(!typed.value.trim() && button.dataset.value === selected));
      typed.required = !selected;
    };
    for (const option of question.options || []) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'question-option secondary';
      button.dataset.value = option.label;
      const name = document.createElement('span');
      name.textContent = option.label;
      button.append(name);
      if (option.description) {
        const description = document.createElement('small');
        description.textContent = option.description;
        button.append(description);
      }
      button.addEventListener('click', () => { selected = option.label; typed.value = ''; update(); store(); });
      options.append(button);
    }
    typed.addEventListener('input', () => { update(); store(); });
    update();
    field.append(options, typed);
    form.append(field);
    fields.push({ question, answer: () => typed.value.trim() || selected, typed });
  }
  const actions = document.createElement('div');
  actions.className = 'button-row';
  const submit = document.createElement('button');
  submit.className = 'primary';
  submit.type = 'submit';
  submit.textContent = 'Send answer';
  const status = document.createElement('span');
  status.className = 'question-status small';
  status.setAttribute('role', 'status');
  if (draft.status === 'sending' || draft.status === 'unknown') {
    draft.status = 'unknown';
    status.textContent = 'Delivery unknown. Check the conversation before retrying.';
  }
  actions.append(submit, status);
  form.append(actions);
  dismiss.addEventListener('click', async () => {
    if (dismiss.disabled || !window.confirm(native
      ? 'Dismiss this question without answering? Codex can continue with no answer. This does not stop the task.'
      : 'Remove this outdated question from this browser? No message will be sent to Codex.')) return;
    dismiss.disabled = ignore.disabled = submit.disabled = true;
    try {
      if (onDismiss) await onDismiss();
      else {
        const value = `dismissed:${signature}`;
        ignoredQuestions.set(storageKey, value);
        try { localStorage.setItem(storageKey, value); } catch { /* Keep dismissal usable in this tab. */ }
      }
      form.dispatchEvent(new CustomEvent('question-state-changed', { bubbles: true }));
    } catch (error) {
      // Keep failures visible even when the question was collapsed.
      ignoredNote.hidden = false;
      ignoredNote.textContent = error.uncertain ? 'Dismissal not confirmed. Reconnect before retrying.' : error.message;
    } finally {
      dismiss.disabled = ignore.disabled = submit.disabled = false;
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled || ignored) return;
    if (draft.status === 'unknown' && !window.confirm('The previous answer could not be confirmed. Retry? It may be duplicated.')) return;
    const answers = {};
    for (const { question, answer, typed } of fields) {
      if (!answer()) { typed.focus(); return; }
      answers[question.id] = { answers: [answer()] };
    }
    draft.status = 'sending';
    save();
    for (const field of form.querySelectorAll('fieldset')) field.disabled = true;
    submit.disabled = true;
    ignore.disabled = true;
    dismiss.disabled = true;
    status.textContent = 'Sending answer…';
    try {
      await onSubmit(answers);
      draft.status = 'answered';
      status.textContent = 'Answer submitted';
    } catch (error) {
      draft.status = error.uncertain ? 'unknown' : 'draft';
      status.textContent = error.uncertain ? 'Delivery unknown. Check the conversation before retrying.' : error.message;
      for (const field of form.querySelectorAll('fieldset')) field.disabled = false;
      submit.disabled = false;
    }
    ignore.disabled = false;
    dismiss.disabled = false;
    save();
    form.dispatchEvent(new CustomEvent('question-state-changed', { bubbles: true }));
  });
  return form;
}
