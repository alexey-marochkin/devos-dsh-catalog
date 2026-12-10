const search = document.querySelector('#search');
const cards = [...document.querySelectorAll('[data-search]')];
const groupButtons = [...document.querySelectorAll('[data-filter-group]')];
let activeGroup = 'all';

// Фильтрует карточки по выбранной группе и словам поискового запроса.
function filterPlugins() {
  const terms = (search?.value ?? '').toLocaleLowerCase('ru').trim().split(/\s+/).filter(Boolean);
  let count = 0;
  for (const card of cards) {
    const groupMatch = activeGroup === 'all' || card.dataset.group === activeGroup;
    const textMatch = terms.every(term => card.dataset.search.includes(term));
    card.hidden = !(groupMatch && textMatch);
    if (!card.hidden) count++;
  }
  const counter = document.querySelector('#result-count');
  if (counter) counter.textContent = `Найдено: ${count}`;
  const empty = document.querySelector('#empty');
  if (empty) empty.hidden = count !== 0;
}

search?.addEventListener('input', filterPlugins);
for (const btn of groupButtons) {
  btn.addEventListener('click', () => {
    activeGroup = btn.dataset.filterGroup || 'all';
    for (const b of groupButtons) {
      b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
      b.classList.toggle('active', b === btn);
    }
    filterPlugins();
  });
}

// Копирует URL источника по data-copy-target; при недоступном clipboard выделяет текст для ручного копирования.
async function handleCopyButton(button) {
  const targetSel = button.dataset.copyTarget;
  const statusSel = button.dataset.copyStatus;
  const field = targetSel ? document.querySelector(targetSel) : null;
  const status = statusSel ? document.querySelector(statusSel) : null;
  if (!field || !status) return;
  try {
    await navigator.clipboard.writeText(field.value ?? field.textContent.trim());
    status.textContent = button.dataset.copyMsg || 'Ссылка скопирована.';
  } catch {
    if (typeof field.select === 'function') {
      field.focus();
      field.select();
      status.textContent = 'Ссылка выделена — скопируйте её сочетанием Ctrl+C.';
    } else {
      status.textContent = 'Не удалось скопировать автоматически. Выделите текст вручную.';
    }
  }
}
document.querySelectorAll('[data-copy-target]').forEach((btn) => {
  btn.addEventListener('click', () => handleCopyButton(btn));
});

// Копирует точную CLI-команду, показывая понятный результат при запрете clipboard.
async function copyCliCommand() {
  const status = document.querySelector('#cli-status');
  const cmd = document.querySelector('#cli-command');
  if (!cmd || !status) return;
  try {
    await navigator.clipboard.writeText(cmd.textContent.trim());
    status.textContent = 'Команда скопирована.';
  } catch {
    status.textContent = 'Не удалось скопировать автоматически. Выделите команду и скопируйте её вручную.';
  }
}
document.querySelector('#copy-cli')?.addEventListener('click', copyCliCommand);

const viewer = document.querySelector('#screenshot-viewer');
// Показывает скриншот в диалоге с нативным управлением фокусом и закрытием по Escape.
function openScreenshot(event) {
  if (!viewer?.showModal || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const source = event.currentTarget.querySelector('img');
  viewer.querySelector('img').src = event.currentTarget.href;
  viewer.querySelector('img').alt = source.alt;
  const title = document.querySelector('#screenshot-title');
  if (title) title.textContent = source.alt;
  viewer.showModal();
}
document.querySelectorAll('[data-screenshot]').forEach(link => link.addEventListener('click', openScreenshot));
document.querySelector('#close-screenshot')?.addEventListener('click', () => viewer.close());
