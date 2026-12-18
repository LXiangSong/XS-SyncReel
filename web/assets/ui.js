export const $ = id => document.getElementById(id);
export const roles = {owner:'房主', admin:'管理员', member:'成员', guest:'游客'};
export const scenes = {comet:'星落山野', cabin:'暖炉小屋', coast:'夏日列车', neon:'霓虹之城', camp:'月下营地'};
export const sceneImage = key => '/assets/' + (Object.hasOwn(scenes, key) ? key : 'comet') + '.webp?v=13';
export const show = (element, visible) => { element.hidden = !visible; };

export async function api(path, method = 'GET', data, { signal, keepalive } = {}) {
  let response;
  try {
    response = await fetch('/api/v1' + path, {
      method, credentials:'same-origin',
      signal, keepalive,
      headers: data === undefined ? undefined : {'Content-Type':'application/json'},
      body: JSON.stringify(data),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new Error('连接中断，请检查网络后重试');
  }
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const error = new Error(result?.error || '服务暂时不可用，请稍后重试');
    error.status = response.status;
    if (result?.origin?.startsWith('https://')) error.origin = result.origin;
    throw error;
  }
  return result;
}

export function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class','icon');
  svg.setAttribute('aria-hidden','true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '/assets/icons.svg#' + name);
  svg.append(use);
  return svg;
}

export function picture(scene, lazy = false) {
  const image = node('img');
  image.decoding = 'async';
  if (lazy) image.loading = 'lazy';
  image.src = sceneImage(scene);
  image.alt = '';
  return image;
}

export function avatar(name) {
  return node('span', Array.from(name)[0], 'avatar tone-' + (name.codePointAt(0) % 4));
}

export function button(label, handler, className = 'button', symbol) {
  const control = node('button', label, className);
  control.type = 'button';
  if (symbol) control.prepend(icon(symbol));
  control.addEventListener('click', handler);
  return control;
}

export function action(label, handler, className, symbol) {
  const control = button(label, async () => {
    control.disabled = true;
    try {
      await handler();
    } catch (error) {
      if (control.isConnected) toast(error.message);
    } finally {
      control.disabled = false;
    }
  }, className, symbol);
  return control;
}

export function field(label, name, type = 'text', attrs = {}) {
  const wrapper = node('label', label, 'field');
  const input = node('input');
  Object.assign(input, {name, type, required:true}, attrs);
  if (type === 'password') {
    const box = node('span', '', 'input-box');
    const toggle = button('', () => {
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      toggle.setAttribute('aria-label', hidden ? '隐藏密码' : '显示密码');
      toggle.replaceChildren(icon(hidden ? 'hide' : 'eye'));
    }, '', 'eye');
    toggle.setAttribute('aria-label','显示密码');
    box.append(input, toggle);
    wrapper.append(box);
  } else {
    wrapper.append(input);
  }
  return wrapper;
}

export function bindForm(form, label, handler, pending = '正在提交…') {
  const submit = node('button', label, 'button primary');
  submit.type = 'submit';
  form.classList.add('form');
  form.append(submit);
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    form.querySelector('.notice')?.remove();
    submit.disabled = true;
    submit.textContent = pending;
    try {
      await handler(Object.fromEntries(new FormData(form)));
    } catch (error) {
      if (form.isConnected) notice(form, error.message, true, error.origin);
    } finally {
      submit.disabled = false;
      submit.textContent = label;
    }
  };
  return submit;
}

let toastTimer;
export function toast(message) {
  const status = $('toast');
  ($('dialog').open ? $('dialog') : document.body).append(status);
  status.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { status.textContent = ''; }, 3600);
}

export function notice(container, message, error = false, origin) {
  let item = container.querySelector('.notice');
  if (!item) {
    item = node('p', '', 'notice');
    item.setAttribute('role', 'status');
    container.append(item);
  }
  item.classList.toggle('error', error);
  item.textContent = message;
  if (origin) {
    const link = node('a', '打开正式站点');
    link.href = origin + '/' + location.hash;
    item.append(link);
  }
}

let dialogTask;
export function modal(title, copy, ...content) {
  dialogTask?.abort();
  dialogTask = new AbortController();
  const dialog = $('dialog');
  const body = $('dialogContent');
  const heading = node('h2', title);
  heading.id = 'dialogTitle';
  body.replaceChildren(heading);
  if (copy) body.append(node('p', copy));
  body.append(...content);
  $('toast').textContent = '';
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  const first = body.querySelector('input:not([type="file"])');
  if (first && matchMedia('(pointer:fine)').matches) first.focus({preventScroll:true});
  else $('dismiss').focus({preventScroll:true});
  return dialogTask.signal;
}

export function closeDialog() {
  dialogTask?.abort();
  $('dialog').close();
}

$('dismiss').onclick = closeDialog;
$('dialog').onclose = () => {
  if ($('dialog').open) return;
  dialogTask?.abort();
  $('dialogContent').replaceChildren();
};
$('dialog').onclick = event => {
  if (event.target !== $('dialog')) return;
  const bounds = $('dialog').getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right ||
      event.clientY < bounds.top || event.clientY > bounds.bottom) closeDialog();
};

export function scenePicker(initial) {
  const cover = node('div', '', 'scene-preview');
  const options = node('div', '', 'scene-options');
  let selected;
  function select(key) {
    selected = key;
    cover.replaceChildren(picture(key), node('b', scenes[key]));
    for (const item of options.children) item.setAttribute('aria-pressed', item.dataset.scene === key);
  }
  for (const [key, name] of Object.entries(scenes)) {
    const item = button('', () => select(key), '');
    item.title = name;
    item.setAttribute('aria-label', name);
    item.dataset.scene = key;
    item.append(picture(key));
    options.append(item);
  }
  select(initial);
  return {cover, options, value: () => selected};
}

export function display(view, title) {
  for (const id of ['lobby','theater','library']) show($(id), id === view);
  for (const link of document.querySelectorAll('nav a')) link.removeAttribute('aria-current');
  if (view !== 'theater') $(view + 'Nav').setAttribute('aria-current','page');
  document.body.dataset.view = view;
  document.title = title + ' · XS-SyncReel';
  window.scrollTo(0,0);
}
