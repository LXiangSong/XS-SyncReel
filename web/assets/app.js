import { $, action, api, avatar, bindForm, button, closeDialog, display, field, icon, modal,
  node, notice, picture, roles, scenePicker, scenes, show, toast } from './ui.js?v=16';

let account;
let routeVersion = 0;
let roomQuery = 0;
let filter = 'all';
let page = 1;
let scene = 'comet';
let roomModule;
const keys = Object.keys(scenes);

function showScene(key) {
  if (scene === key && $('landscape').firstElementChild) return;
  scene = key;
  const art = picture(key);
  art.fetchPriority = 'high';
  art.className = 'hero-art ' + key;
  const applyImage = () => {
    if (scene !== key) return;
    $('landscape').replaceChildren(art);
    $('sceneName').textContent = scenes[key];
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      art.animate([{opacity:.4}, {opacity:1}], {duration:400});
    }
  };
  if (art.complete && art.naturalWidth) applyImage();
  else art.onload = applyImage;
}

function moveScene(step) {
  showScene(keys[(keys.indexOf(scene) + step + keys.length) % keys.length]);
}
$('prevScene').onclick = () => moveScene(-1);
$('nextScene').onclick = () => moveScene(1);
$('randomScene').onclick = () => moveScene(1 + Math.floor(Math.random() * (keys.length - 1)));

function loadLobbyArt() {
  showScene(scene);
  if ($('sceneList').childElementCount) return;
  for (const key of keys.slice(1)) {
    const card = button('', () => createRoom(key), 'tile');
    card.setAttribute('aria-label', '用「' + scenes[key] + '」创建房间');
    const label = node('span', '', 'tile-label');
    const arrow = node('span', '', 'round');
    arrow.append(icon('expand'));
    label.append(node('b', scenes[key]), arrow);
    card.append(picture(key,true), label);
    $('sceneList').append(card);
  }
}

$('helpButton').onclick = () => {
  const faq = node('div', '', 'details');
  const topics = [
    ['怎么邀请朋友一起看？','登录后创建房间，点击「邀请朋友」生成链接。成员使用邮箱账号加入，游客只需填写昵称。每间房可同时容纳 8 人。'],
    ['可以播放哪些视频？','支持 HTTPS 视频直链、HLS 点播和本地 MP4、WebM。点播放器的「添加片源」或「提交片源」，每行粘贴一条视频链接，可一次添加最多 100 集，并逐集检测播放。房主可整批导入，其他人提交后由房主逐集或整批审核。网盘需提供浏览器可访问的视频直链。'],
    ['谁能选片和控制播放？','所有人都能提交片源。房主审核后，房主和管理员可以选片、播放、暂停、拖动进度和调节全房倍速。成员可以聊天，游客可以跟随观看。'],
    ['中途进房如何同步？','在播放器中点击「跟上进度」，浏览器会对齐房间当前时间。暂离后可点击「回到同步」。房主也可以在设置里选择「等大家」。'],
    ['朋友打不开片源怎么办？','房主在电脑 Chrome 或 Edge 播放片源后，可以点击「共享画面」。观众点「观看共享」接收房主的画面和声音。请保持房主的房间页面打开。共享需要双方网络能建立直连。'],
    ['没有收到验证码？','先核对邮箱和垃圾邮件。验证码在 10 分钟内有效，60 秒后可以重发。已有账号可直接登录或找回密码。'],
  ];
  for (const [question, answer] of topics) {
    const details = node('details');
    details.open = !faq.childElementCount;
    details.append(node('summary',question), node('p',answer));
    faq.append(details);
  }
  modal('使用帮助', '', faq);
};

function setAccount(user) {
  account = user;
  $('topAction').replaceChildren(user ? avatar(user.name) : icon('user'), node('span', user?.name || '登录 / 注册'));
}
$('topAction').onclick = () => {
  if (!account) return auth();
  const controls = node('div','','row');
  controls.append(button('我的房间', () => {
    closeDialog();
    location.hash = 'rooms';
  }), action('退出登录', async () => {
    await api('/auth/logout','POST');
    setAccount(null);
    closeDialog();
    if (location.hash !== '#home') location.hash = 'home';
    else route();
  }, 'button danger'));
  modal(account.name, account.email, controls);
};

function auth(mode = 'login', resume, draft = {}) {
  const titles = {login:'邮箱登录', register:'创建账号', verify:'验证邮箱', request:'找回密码', reset:'重置密码'};
  const copy = {
    verify:'请填写 ' + draft.email + ' 收到的 6 位验证码，10 分钟内有效。已有账号请直接登录。',
    request:'输入注册邮箱，获取密码重置链接。',
    login:draft.reason,
  };
  const form = node('form');
  const links = node('div','','links');
  const email = () => field('邮箱','email','email',{value:draft.email || '', autocomplete:'email', maxLength:254, placeholder:'请输入邮箱地址'});
  const password = fresh => field(fresh ? '设置密码' : '密码','password','password',{
    autocomplete:fresh ? 'new-password':'current-password', minLength:fresh ? 8 : 1,
    maxLength:256, placeholder:fresh ? '至少 8 个字符' : '请输入密码',
  });
  function switchTo(label, next) {
    links.append(button(label, () => auth(next, resume, {
      email:form.elements.email?.value ?? draft.email,
      name:form.elements.namedItem('name')?.value ?? draft.name,
      reason:draft.reason,
    }), ''));
  }
  async function signIn(result) {
    setAccount(result);
    if (!form.isConnected) return;
    closeDialog();
    resume?.();
  }
  if (mode === 'login') {
    form.append(email(), password(false));
    bindForm(form,'登录', async data => signIn(await api('/auth/login','POST',data)), '登录中…');
    switchTo('注册新账号','register');
    switchTo('忘记密码？','request');
  } else if (mode === 'register') {
    form.append(email(), field('昵称','name','text',{autocomplete:'nickname',placeholder:'房间里怎么称呼你',maxLength:24,value:draft.name || ''}), password(true));
    bindForm(form,'获取验证码', async data => {
      const result = await api('/auth/register','POST',data);
      if (form.isConnected) auth('verify', resume, {challenge:result.challenge,email:data.email,name:data.name});
    }, '正在发送验证码…');
    switchTo('已有账号，返回登录','login');
  } else if (mode === 'verify') {
    form.append(field('邮箱验证码','code','text',{inputMode:'numeric',autocomplete:'one-time-code',maxLength:6,pattern:'[0-9]{6}', placeholder:'000000'}));
    bindForm(form,'验证并登录', async data => signIn(await api('/auth/verify-email','POST',{...data,challenge:draft.challenge})), '正在验证…');
    const resend = button('', async () => {
      resend.disabled = true;
      resend.textContent = '发送中…';
      try {
        await api('/auth/resend-verification','POST',{challenge:draft.challenge});
        form.reset();
        notice(form,'请使用最新的验证码。若仍未收到，请检查垃圾邮件或稍后重试。');
        countdown();
      } catch (error) {
        notice(form,error.message,true,error.origin);
        if (error.status === 503) countdown();
        else {
          resend.textContent = '重新发送';
          resend.disabled = false;
        }
      }
    }, '');
    function countdown() {
      const end = Date.now() + 60000;
      resend.disabled = true;
      resend.textContent = '60 秒后重发';
      const timer = setInterval(() => {
        const seconds = Math.ceil((end - Date.now()) / 1000);
        if (!resend.isConnected || seconds <= 0) clearInterval(timer);
        resend.disabled = seconds > 0;
        resend.textContent = seconds > 0 ? seconds + ' 秒后重发' : '重新发送';
      }, 1000);
    }
    countdown();
    links.append(resend);
    switchTo('更换邮箱','register');
    switchTo('直接登录','login');
  } else if (mode === 'request') {
    form.append(email());
    bindForm(form,'发送重置链接',async data => {
      await api('/auth/password-reset','POST',data);
      notice(form,'如果邮箱已注册，请查收重置链接。');
    },'正在发送…');
    switchTo('返回登录','login');
  } else {
    form.append(password(true));
    bindForm(form,'保存新密码',async data => {
      await api('/auth/password-reset/confirm','POST',{...data,token:draft.token});
      setAccount(null);
      if (form.isConnected) auth('login', null, {reason:'密码已更新，请重新登录。'});
    });
  }
  modal(titles[mode],copy[mode],form,links);
}

function createRoom(key = scene, draftName = '') {
  const picker = scenePicker(key);
  const form = node('form');
  form.append(field('房间名称','name','text',{maxLength:40,placeholder:'给你的放映厅起个名字',value:draftName}));
  bindForm(form,account ? '创建并进入' : '登录后创建', async data => {
    const selected = picker.value();
    if (!account) {
      auth('login', () => createRoom(selected,data.name), {reason:'登录后继续创建「' + data.name + '」。'});
      return;
    }
    const result = await api('/rooms','POST',{...data,scene:selected});
    if (form.isConnected) openRoom(result);
  },'正在创建…');
  modal('创建房间','选择放映场景，好友通过邀请链接加入。',picker.options,form);
  $('dialogContent').prepend(picker.cover);
}

function openRoom(room) {
  closeDialog();
  location.hash = 'room=' + room.id + (room.role === 'guest' ? '&guest=1' : '');
}

function joinRoom() {
  const form = node('form');
  form.append(field('邀请链接或口令','invite','text',{maxLength:2048,autocomplete:'off',placeholder:'粘贴朋友发来的邀请'}));
  bindForm(form,'查看邀请',async ({invite}) => {
    const raw = invite.trim();
    const token = raw.includes('#') ? new URLSearchParams(raw.split('#')[1]).get('invite') : raw;
    if (!/^[a-f0-9]{48}$/.test(token)) throw new Error('邀请格式有误，请粘贴完整链接或 48 位口令');
    await inspect(token, form);
  },'正在查找…');
  modal('加入房间','',form);
}

async function inspect(token, parent) {
  const version = routeVersion;
  const info = await api('/invites/inspect','POST',{token});
  const guest = info.invite.role === 'guest';
  if (!guest) await initialSession;
  if (version !== routeVersion || parent && !parent.isConnected) return;
  const form = node('form');
  if (guest) form.append(field('游客昵称','name','text',{maxLength:24,placeholder:'填写你的昵称'}));
  bindForm(form, !guest && !account ? '登录后加入' : '加入房间', async data => {
    if (!guest && !account) {
      auth('login', () => inspect(token).catch(error => toast(error.message)), {reason:'使用邮箱账号接受成员邀请。'});
      return;
    }
    const joined = await api('/rooms/' + info.room.id + '/join','POST',{...data,token});
    if (form.isConnected) openRoom(joined);
  },'正在加入…');
  modal(info.room.name,guest ? '游客邀请 · 填写昵称即可临时观看。' : '成员邀请 · 接受后将保存到「我的房间」。',form);
  const cover = node('div','','scene-preview');
  cover.append(picture(info.room.scene));
  $('dialogContent').prepend(cover);
}

for (const id of ['libraryJoin','joinRoomButton']) $(id).onclick = joinRoom;
for (const id of ['libraryCreate','createRoomButton']) $(id).onclick = () => createRoom();
for (const item of document.querySelectorAll('[data-filter]')) {
  item.onclick = () => loadRooms(item.dataset.filter);
}
$('refreshRooms').onclick = () => loadRooms(filter);
$('loadMore').onclick = () => loadRooms(filter,page + 1);

async function loadRooms(requested = 'all', number = 1) {
  const query = ++roomQuery;
  const list = $('roomsList');
  const more = $('loadMore');
  more.disabled = true;
  filter = requested;
  for (const item of document.querySelectorAll('[data-filter]')) {
    item.setAttribute('aria-pressed',item.dataset.filter === filter);
  }
  if (number === 1) {
    show(more,false);
    list.replaceChildren(node('p','正在加载…','empty'));
  }
  try {
    const result = await api('/me/rooms?filter=' + filter + '&page=' + number);
    if (query !== roomQuery) return;
    page = number;
    if (number === 1) list.replaceChildren();
    for (const room of result.rooms) {
      const card = button('', () => openRoom(room), 'tile room-card');
      card.append(picture(room.scene,true), node('b',room.name),
        node('small',roles[room.role] + '  ·  ' + room.online + ' 人在线  ·  ' + new Date(room.updated * 1000).toLocaleDateString('zh-CN')));
      list.append(card);
    }
    if (!list.childElementCount) {
      const empty = node('div','','empty');
      empty.append(icon('screen'),node('p',filter === 'joined' ? '粘贴朋友的邀请，加入第一间放映厅。' : '还没有房间，选个场景开始吧。'));
      list.append(empty);
    }
    show(more,result.more);
  } catch (error) {
    if (query !== roomQuery) return;
    if (error.status === 401) {
      setAccount(null);
      route();
    } else if (number === 1) list.replaceChildren(node('p',error.message,'empty'));
    else toast(error.message);
  } finally {
    if (query === roomQuery) more.disabled = false;
  }
}

async function route() {
  const version = ++routeVersion;
  roomQuery++;
  roomModule?.clearRoom();
  closeDialog();
  const params = new URLSearchParams(location.hash.slice(1));
  const id = params.get('room');
  if (id && /^[a-f0-9]{48}$/.test(id)) {
    try {
      const guest = params.get('guest') === '1';
      const [module,snapshot] = await Promise.all([
        roomModule ?? import('./room.js?v=16'),
        api('/rooms/' + id + (guest ? '?guest=1' : '')),
      ]);
      if (version !== routeVersion) return;
      roomModule = module;
      module.enterRoom(snapshot,guest);
      return;
    } catch (error) {
      if (version !== routeVersion) return;
      history.replaceState(null,'','/');
      toast(error.message);
    }
  }
  $('roomsList').replaceChildren();
  if (location.hash === '#rooms') {
    await initialSession;
    if (version !== routeVersion) return;
  }
  if (location.hash === '#rooms' && account) {
    display('library','我的房间');
    loadRooms();
    return;
  }
  display('lobby','观影大厅');
  if (!params.has('invite')) loadLobbyArt();
  if (location.hash === '#rooms') {
    history.replaceState(null,'','/');
    auth('login', () => { location.hash = 'rooms'; }, {reason:'登录后查看你创建和加入的房间。'});
  } else if (params.has('reset')) {
    history.replaceState(null,'','/');
    auth('reset', null, {token:params.get('reset')});
  } else if (params.has('invite')) {
    try {
      await inspect(params.get('invite'));
    } catch (error) {
      if (version === routeVersion) {
        loadLobbyArt();
        modal('邀请不可用',error.message,button('重新输入',joinRoom));
      }
    }
  }
}

const initialSession = api('/me').then(setAccount).catch(error => {
  if (error.status !== 401) toast(error.message);
});
window.addEventListener('hashchange',route);
route();
