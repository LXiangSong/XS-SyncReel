const get = id => document.getElementById(id);
const roles = { owner: '房主', admin: '管理员', member: '成员', guest: '游客' };
const accounts = [
  { id: 'lin', name: '林先生', email: 'lin@example.com' },
  { id: 'yu', name: '小雨', email: 'yu@example.com' },
];
const rooms = [
  { id: 'movie', name: '周五电影夜', media: '月下回声', people: 4, members: { lin: 'owner', yu: 'admin' } },
  { id: 'anime', name: '周末动漫补完', people: 0, members: { lin: 'owner' } },
  { id: 'series', name: '老友剧集时间', media: '深夜列车 · 第 3 集', people: 2, members: { lin: 'member' } },
  { id: 'rain', name: '雨天动画社', media: '天台来信 · 第 1 集', people: 2, members: { yu: 'owner', lin: 'admin' } },
  { id: 'shorts', name: '深夜短片会', media: '灯塔来信', people: 1, members: { yu: 'owner' } },
];
const invites = {
  'NIGHT-27': { room: 'shorts', role: 'member' },
  'GUEST-27': { room: 'movie', role: 'guest' },
};
const dialog = get('demoDialog');
const form = get('dialogForm');
const fields = get('dialogFields');
const actions = get('dialogActions');
const filterButtons = document.querySelectorAll('[data-filter]');
let account = accounts[0];
let currentRoom;
let currentRole;
let filter = 'all';
let toastTimer;
let onSubmit;

function showToast(message) {
  const toast = get('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}

function textElement(tag, className, value) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = value;
  return element;
}

function renderRooms() {
  const list = get('roomList');
  const myRooms = account ? rooms.filter(room => room.members[account.id]) : [];
  const visible = myRooms.filter(room => {
    const isOwner = room.members[account.id] === 'owner';
    return filter === 'all' || isOwner === (filter === 'owned');
  });
  get('roomListCount').textContent = account ? visible.length + ' 个房间' : '';
  filterButtons.forEach(button => {
    const selected = button.dataset.filter === filter;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  const cards = visible.map(room => {
    const card = textElement('button', 'room-row', '');
    card.type = 'button';
    const meta = textElement('span', 'room-meta', '');
    meta.append(
      textElement('span', 'room-name', room.name),
      textElement('span', 'room-desc', room.people + ' 人在线 · ' + (room.media || '等待片源')),
    );
    card.append(
      textElement('span', 'room-thumb', ''), meta,
      textElement('span', 'room-kind', roles[room.members[account.id]]),
    );
    card.addEventListener('click', () => openRoom(room, room.members[account.id]));
    return card;
  });
  if (!cards.length) {
    cards.push(textElement('p', 'list-empty', account ? '这里还没有房间。' : '登录后查看你的房间。'));
  }
  list.replaceChildren(...cards);
}

function showView(name) {
  get('homeView').classList.toggle('active', name === 'home');
  get('roomView').classList.toggle('active', name === 'room');
  document.querySelectorAll('.nav [data-view]').forEach(button => {
    const selected = button.dataset.view === name;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  get('crumb').textContent = '私人观影空间 / ' + (name === 'home' ? '我的观影室' : currentRoom.name);
  window.scrollTo(0, 0);
}

function selectAccount(nextAccount) {
  account = nextAccount;
  currentRoom = null;
  currentRole = null;
  filter = 'all';
  get('inviteCode').value = '';
  get('accountName').textContent = account ? account.name : '登录 / 注册';
  get('accountAvatar').hidden = !account;
  get('profileButton').hidden = !account;
  if (account) {
    get('accountAvatar').textContent = account.name[0];
    get('profileAvatar').textContent = account.name[0];
    get('profileButton').querySelector('.profile-name').textContent = account.name;
    get('profileButton').querySelector('.profile-email').textContent = account.email;
  }
  showView('home');
  renderRooms();
}

function openRoom(room, role) {
  currentRoom = room;
  currentRole = role;
  const canControl = role === 'owner' || role === 'admin';
  get('currentRoomTitle').textContent = room.name;
  get('currentRoomDetails').textContent = '你的角色 · ' + roles[role] + '　　' + room.people + ' 人在线';
  get('copyInvite').hidden = !canControl;
  get('roomSettings').hidden = role !== 'owner';
  get('roomEmpty').hidden = Boolean(room.media);
  get('emptySource').hidden = role === 'guest';
  get('emptySource').textContent = role === 'owner' ? '添加片源' : '提交片源';
  get('watchGrid').hidden = !room.media;
  get('watchGrid').querySelector('aside').hidden = role === 'guest';
  get('roomView').querySelector('.activity').hidden = room.id !== 'movie' || role === 'guest';
  get('roomView').querySelector('.media-title').textContent = room.media || '等待片源';
  get('roomView').querySelector('.video-caption strong').textContent = room.media || '';
  get('roomView').querySelector('.seek').disabled = !canControl;
  get('bigPlay').hidden = !canControl;
  get('smallPlay').hidden = !canControl;
  get('bigPlay').dataset.playing = 'false';
  get('bigPlay').style.opacity = '';
  get('sourceBtn').textContent = role === 'owner' ? '选择片源' : '提交片源';
  get('readyBtn').textContent = '准备并测试';
  const roster = get('membersPane').querySelector('.member-list');
  roster.replaceChildren(...Object.entries(room.members).map(([id, memberRole]) => {
    const person = accounts.find(candidate => candidate.id === id);
    const row = textElement('div', 'member', '');
    row.append(textElement('span', 'avatar', person.name[0]),
      textElement('span', 'member-name', person.name),
      textElement('span', 'role-tag', roles[memberRole]));
    return row;
  }));
  get('membersPane').querySelector('.sync-summary strong').textContent = '成员';
  get('membersPane').querySelector('.sync-summary span').textContent = room.people + ' 人在线';
  get('membersPane').querySelector('.ready-count').textContent = '';
  document.querySelector('[data-tab="members"]').textContent = '成员';
  document.querySelector('[data-tab="members"]').click();
  get('chatPane').querySelectorAll('.activity-item').forEach(item => { item.hidden = room.id !== 'movie'; });
  showView('room');
}

function field(label, name, type, attributes = {}) {
  const wrapper = textElement('label', 'auth-field', label);
  const input = document.createElement('input');
  input.name = name;
  input.type = type;
  input.required = true;
  Object.entries(attributes).forEach(([key, value]) => input.setAttribute(key, value));
  wrapper.append(input);
  return wrapper;
}

function action(label, callback) {
  const button = textElement('button', 'quiet-btn', label);
  button.type = 'button';
  button.addEventListener('click', callback);
  actions.append(button);
}

function openDialog({ title, description, inputs = [], submit, callback, authMode }) {
  get('dialogTitle').textContent = title;
  get('dialogDescription').textContent = description;
  get('authTabs').hidden = !authMode;
  document.querySelectorAll('[data-auth]').forEach(button => {
    const selected = button.dataset.auth === authMode;
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  fields.replaceChildren(...inputs);
  actions.replaceChildren();
  get('dialogNotice').hidden = true;
  get('dialogSubmit').textContent = submit || '';
  get('dialogSubmit').hidden = !submit;
  onSubmit = callback;
  if (!dialog.open) dialog.showModal();
  (fields.querySelector('input') || get('dialogSubmit')).focus();
}

function notice(message) {
  get('dialogNotice').textContent = message;
  get('dialogNotice').hidden = false;
}

function authenticate(nextAccount, resume) {
  dialog.close();
  selectAccount(nextAccount);
  resume?.();
}

function showVerification(draft, resume) {
  openDialog({
    title: '验证邮箱',
    description: '验证 ' + draft.email + '。样稿使用验证码 246810，页面不会发送邮件。',
    inputs: [field('邮箱验证码', 'code', 'text', { inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6' })],
    submit: '验证并进入',
    callback: data => {
      if (data.get('code').trim() !== '246810') {
        notice('验证码不正确，请输入演示验证码 246810。');
        return;
      }
      const newAccount = { ...draft, id: 'demo-' + accounts.length };
      accounts.push(newAccount);
      authenticate(newAccount, resume);
    },
  });
  action('重发验证码', () => notice('演示验证码为 246810。'));
}

function showAuth(mode = 'login', resume) {
  const registering = mode === 'register';
  const inputs = [
    field('邮箱', 'email', 'email', { placeholder: 'name@example.com', autocomplete: 'email' }),
    field('演示密码', 'password', 'password', { autocomplete: 'off', placeholder: '请勿输入真实密码' }),
  ];
  if (registering) inputs.push(field('昵称', 'name', 'text', { maxlength: '24', autocomplete: 'nickname' }));
  openDialog({
    title: registering ? '创建账号' : '邮箱登录',
    description: '交互样稿。请使用示例邮箱和演示密码。',
    authMode: mode,
    inputs,
    submit: registering ? '获取邮箱验证码' : '登录',
    callback: data => {
      const email = data.get('email').trim().toLowerCase();
      const existing = accounts.find(candidate => candidate.email === email);
      if (registering) {
        const name = data.get('name').trim();
        if (existing || !name) {
          notice(existing ? '这个演示邮箱可以直接登录。' : '请输入昵称。');
          return;
        }
        showVerification({ name, email }, resume);
      } else if (existing) {
        authenticate(existing, resume);
      } else {
        notice('请输入示例账号的邮箱，或先预览注册流程。');
      }
    },
  });
  document.querySelectorAll('[data-auth]').forEach(button => {
    button.onclick = () => showAuth(button.dataset.auth, resume);
  });
  if (!registering) {
    action('使用林先生账号', () => authenticate(accounts[0], resume));
    action('使用小雨账号', () => authenticate(accounts[1], resume));
    action('忘记密码', () => showReset(resume));
  }
}

function showReset(resume) {
  openDialog({
    title: '找回密码',
    description: '输入注册时使用的邮箱，预览重置邮件的反馈。',
    inputs: [field('邮箱', 'email', 'email', { autocomplete: 'email' })],
    submit: '请求重置链接',
    callback: () => notice('如果邮箱已注册，正式网站会发送重置链接。样稿不发送邮件。'),
  });
  action('返回登录', () => showAuth('login', resume));
}

function openAccount() {
  if (!account) {
    showAuth();
    return;
  }
  openDialog({ title: account.name, description: account.email + ' · 演示账号' });
  action('切换账号', () => showAuth());
  action('退出登录', () => authenticate(null));
}

function createRoom() {
  if (!account) {
    showAuth('login', createRoom);
    return;
  }
  openDialog({
    title: '创建观影室',
    description: '创建后，你将成为该房间的房主。',
    inputs: [field('房间名称', 'name', 'text', { maxlength: '40', placeholder: '例如 周五电影夜' })],
    submit: '创建房间',
    callback: data => {
      const name = data.get('name').trim();
      if (!name) {
        notice('请输入房间名称。');
        return;
      }
      const room = { id: 'room-' + rooms.length, name, people: 0, members: { [account.id]: 'owner' } };
      rooms.unshift(room);
      filter = 'all';
      renderRooms();
      dialog.close();
      openRoom(room, 'owner');
    },
  });
}

function confirmInvite(invite) {
  const room = rooms.find(candidate => candidate.id === invite.room);
  const guest = invite.role === 'guest';
  const needsLogin = !guest && !account;
  openDialog({
    title: room.name,
    description: guest ? '游客邀请 · 输入昵称临时加入。' : '成员邀请 · ' + (needsLogin ? '登录后确认加入。' : '使用 ' + account.name + ' 的账号加入。'),
    inputs: guest ? [field('游客昵称', 'name', 'text', { maxlength: '24' })] : [],
    submit: needsLogin ? '登录或注册' : '加入观影室',
    callback: data => {
      if (needsLogin) {
        showAuth('login', () => confirmInvite(invite));
        return;
      }
      if (guest && !data.get('name').trim()) {
        notice('请输入游客昵称。');
        return;
      }
      if (!guest) {
        room.members[account.id] ??= 'member';
        filter = 'all';
        renderRooms();
      }
      dialog.close();
      openRoom(room, guest ? 'guest' : room.members[account.id]);
    },
  });
}

form.addEventListener('submit', event => {
  event.preventDefault();
  onSubmit?.(new FormData(form));
});
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  fields.replaceChildren();
  onSubmit = undefined;
});
filterButtons.forEach(button => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  renderRooms();
}));
document.querySelectorAll('[data-view]').forEach(button => button.addEventListener('click', () => {
  if (button.dataset.view === 'room' && currentRoom) showView('room');
  else {
    showView('home');
    if (button.dataset.view === 'room') get('roomListHeading').scrollIntoView({ block: 'center' });
  }
}));
get('accountButton').addEventListener('click', openAccount);
get('profileButton').addEventListener('click', openAccount);
get('createRoom').addEventListener('click', createRoom);
get('scrollJoin').addEventListener('click', () => get('inviteCode').focus());
get('joinForm').addEventListener('submit', event => {
  event.preventDefault();
  const code = get('inviteCode').value.trim().toUpperCase();
  if (Object.hasOwn(invites, code)) confirmInvite(invites[code]);
  else showToast('请输入演示口令 NIGHT-27 或 GUEST-27。');
});
get('copyInvite').addEventListener('click', () => showToast('样稿邀请 · 成员 NIGHT-27 · 游客 GUEST-27'));
get('roomSettings').addEventListener('click', () => showToast('房主设置 · 房间名称、等待策略和成员管理'));
get('emptySource').addEventListener('click', () => showToast('片源入口 · 视频直链或本地文件'));
get('sourceBtn').addEventListener('click', () => showToast('片源入口 · 视频直链或本地文件'));
get('readyBtn').addEventListener('click', () => { get('readyBtn').textContent = '已准备好'; });
get('chatForm').addEventListener('submit', event => {
  event.preventDefault();
  if (event.currentTarget.querySelector('input').value.trim()) {
    showToast('演示消息已提交');
    event.currentTarget.reset();
  }
});
document.querySelectorAll('.tabs [data-tab]').forEach(button => button.addEventListener('click', () => {
  const chat = button.dataset.tab === 'chat';
  document.querySelectorAll('.tabs [data-tab]').forEach(tab => tab.classList.toggle('active', tab === button));
  get('membersPane').hidden = chat;
  get('chatPane').hidden = !chat;
}));
function togglePlay() {
  const playButton = get('bigPlay');
  const playing = playButton.dataset.playing !== 'true';
  playButton.dataset.playing = String(playing);
  playButton.style.opacity = playing ? '.35' : '1';
  showToast(playing ? '演示 · 播放' : '演示 · 暂停');
}
get('bigPlay').addEventListener('click', togglePlay);
get('smallPlay').addEventListener('click', togglePlay);

selectAccount(account);
