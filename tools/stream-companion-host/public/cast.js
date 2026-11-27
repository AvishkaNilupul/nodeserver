// Fixed, public browser module. Each mount holds its own short-lived conversation.
const fieldSets = {
  split: [
    ['label', 'Checkpoint', 'Bridge checkpoint'],
    ['previous', 'Previous time (seconds)', 12.5],
    ['current', 'Current time (seconds)', 12],
  ],
  score: [
    ['home', 'Home team', 'Comet'], ['away', 'Away team', 'Mako'],
    ['homeScore', 'Home points', 3], ['awayScore', 'Away points', 2],
  ],
  decision: [
    ['topic', 'Decision', 'Next route'], ['optionA', 'First option', 'Bridge'],
    ['optionB', 'Second option', 'Tunnel'], ['detail', 'Shared detail (optional)', 'Both routes lead to the finish.'],
    ['caseA', 'Reason for the first option (optional pair)', 'The bridge saves half a lap.'],
    ['caseB', 'Reason for the second option (optional pair)', 'The tunnel is already open.'],
  ],
  note: [
    ['topic', 'Topic', 'Next heat'], ['detail', 'Known fact', 'The next heat starts at the river.'],
  ],
};

export function mountCast(document, createCastDialogue) {
  const find = id => document.getElementById(id);
  const kind = find('cast-kind'), fields = find('cast-fields'), transcript = find('cast-transcript');
  const question = find('cast-question'), ask = find('cast-ask'), clear = find('cast-clear'), state = find('cast-state');
  const savedFields = new Map();
  let dialogue = createCastDialogue();

  function showFields() {
    const group = kind.value;
    const labels = fieldSets[group].map(([key, title, example]) => {
      const label = document.createElement('label'), input = document.createElement('input');
      label.textContent = title;
      input.name = key;
      input.required = !(group === 'decision' && ['detail', 'caseA', 'caseB'].includes(key));
      if (typeof example === 'number') {
        input.type = 'number'; input.min = '0'; input.max = '1000000'; input.step = group === 'score' ? '1' : 'any';
      } else {
        input.type = 'text'; input.maxLength = key === 'detail' ? 170 : ['caseA', 'caseB'].includes(key) ? 130 : 60;
      }
      const draftKey = group + '.' + key;
      input.value = savedFields.get(draftKey) ?? String(example);
      input.addEventListener('input', () => savedFields.set(draftKey, input.value));
      label.append(input);
      return label;
    });
    fields.replaceChildren(...labels);
  }

  function show(event) {
    let lines;
    try { lines = dialogue.discuss(event); }
    catch (error) { state.textContent = error.message; return; }
    const rows = event.type === 'question' ? [{ speaker: 'You', text: event.text }, ...lines] : lines;
    for (const [index, { speaker, text }] of rows.entries()) {
      const row = document.createElement('li'), name = document.createElement('strong'), body = document.createElement('span');
      if (!index) row.className = 'cast-first';
      row.dataset.speaker = speaker;
      name.textContent = speaker; body.textContent = text;
      row.append(name, body); transcript.append(row);
    }
    while (transcript.children.length > 60) transcript.firstElementChild.remove();
    transcript.scrollTop = transcript.scrollHeight;
    if (lines.length) {
      find('cast-empty').hidden = true;
      question.disabled = false; ask.disabled = false; clear.disabled = false;
      state.textContent = lines.length === 1 ? 'One cast line added.' : lines.length + ' cast lines added.';
      if (event.type !== 'question' && document.defaultView?.matchMedia?.('(max-width: 760px)').matches)
        transcript.scrollIntoView({ block: 'nearest' });
    } else {
      state.textContent = event.type === 'question' ? 'The cast has nothing to add.' : 'This moment is already in the conversation.';
    }
  }

  showFields();
  find('cast-add').disabled = false;
  kind.addEventListener('change', showFields);
  find('cast-moment').addEventListener('submit', event => {
    event.preventDefault();
    const fact = { type: kind.value };
    for (const input of fields.querySelectorAll('input')) {
      if (input.required || input.value.trim()) fact[input.name] = input.type === 'number' ? input.valueAsNumber : input.value;
    }
    show(fact);
  });
  find('cast-followup').addEventListener('submit', event => {
    event.preventDefault();
    if (question.disabled || !question.value.trim()) return;
    show({ type: 'question', text: question.value.trim() });
    question.value = '';
  });
  clear.addEventListener('click', () => {
    dialogue = createCastDialogue();
    transcript.replaceChildren();
    find('cast-empty').hidden = false;
    question.value = ''; question.disabled = true; ask.disabled = true; clear.disabled = true;
    state.textContent = 'Rehearsal reset.';
  });
}

if (globalThis.document?.querySelector('[data-cast-rehearsal]')) {
  try {
    const { createCastDialogue } = await import('./cast-dialogue.js');
    mountCast(document, createCastDialogue);
  } catch {
    document.getElementById('cast-state').textContent = 'The rehearsal could not load. Refresh to try again.';
  }
}
