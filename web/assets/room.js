import { $, action, api, avatar, bindForm, button, closeDialog, display, icon, modal,
  node, notice, roles, sceneImage, scenePicker, scenes, show, toast } from './ui.js';
import { describeMediaError, describeStreamError, formatTime, hashFile, loadMediaSource, propose,
  releaseMediaSource, reviewPreview, waitMedia, waitVideoInfo } from './sources.js?v=9';

const statuses = { ready:'已准备', playing:'播放已同步', buffering:'正在缓冲', away:'暂离', loading:'加载中', blocked:'等待手动播放', error:'片源异常' };
let room, socket, routeVersion = 0, guestView = false, tab, sourceRequest = 0;
let proposals = [];
let reconnect, reconnectAttempts = 0, clockTimer, offset, samples = [], epoch;
let mediaChoice, sourceURL, fileTask = 0, prepared = false, armed = false, away = false, buffering = false, seeking = false;
let correction, disconnectedAt, commandTimer, commandFlight, commandQueue = [], lastReport, drag, present, op = 0, lastSeek = 0;
let preparing = false;
let lastPlaybackError = '';
let opening, resumeOnline = false;
const video = $('video');
const bindLocal = $('bindLocal');
// Keep only the verified file for the current room, never its contents in storage.
let localFile;

function roomAPI(path = '', current = room) {
  return '/rooms/' + current.id + path + (guestView ? '?guest=1' : '');
}
function canControl() { return room?.identity.role === 'owner' || room?.identity.role === 'admin'; }
export function clearRoom() {
  routeVersion++;
  sourceRequest++;
  proposals = [];
  clearTimeout(commandTimer);
  commandTimer = undefined;
  commandFlight = undefined;
  commandQueue = [];
  clearTimeout(reconnect);
  clearInterval(clockTimer);
  if (socket) { const old = socket; socket = null; old.close(); }
  reconnectAttempts = 0;
  room = null;
  offset = undefined;
  samples = [];
  epoch = undefined;
  disconnectedAt = undefined;
  mediaChoice = undefined;
  localFile = undefined;
  if (document.fullscreenElement === $('frame')) document.exitFullscreen().catch(() => {});
  resetMedia();
  $('chatInput').value = '';
  $('membersList').replaceChildren();
  $('sourceList').replaceChildren();
  $('chatLines').replaceChildren();
  $('chatLines').dataset.last = '';
  $('sourceCount').textContent = '';
  delete document.querySelector('[data-tab="chat"]').dataset.unread;
}

export async function enterRoom(id, guest) {
  guestView = guest;
  const version = routeVersion;
  const snapshot = await api(roomAPI('', {id}));
  if (version !== routeVersion) return;
  display('theater',snapshot.name);
  renderRoom(snapshot);
  connect(id,version);
}

function backToRooms() {
  location.hash = guestView ? 'home' : 'rooms';
}
$('backToRooms').onclick = backToRooms;

function connect(id, version) {
  const endpoint = new URL('/api/v1/ws',location.href);
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  endpoint.searchParams.set('roomId',id);
  if (guestView) endpoint.searchParams.set('guest','1');
  const ws = new WebSocket(endpoint);
  socket = ws;
  ws.onopen = () => {
    if (socket !== ws) return;
    if (reconnectAttempts) refreshSources();
    reconnectAttempts = 0;
    offset = undefined;
    samples = [];
    for (let index=0; index<5; index++) setTimeout(() => {
      if (socket === ws) send({type:'clock',t0:performance.now()});
    },index*140);
    clearInterval(clockTimer);
    clockTimer = setInterval(() => send({type:'clock',t0:performance.now()}),10000);
  };
  ws.onmessage = event => {
    if (socket !== ws) return;
    const packet = JSON.parse(event.data);
    if (packet.type === 'state') {
      if (epoch && packet.clockEpoch !== epoch) { offset=undefined; samples=[]; }
      epoch=packet.clockEpoch;
      disconnectedAt=undefined;
      renderRoom(packet);
      report(present);
      settleControlQueue();
    }
    if (packet.type === 'clock' && (!epoch || epoch === packet.epoch)) {
      const t3=performance.now();
      samples.push({rtt:t3-packet.t0-(packet.t2-packet.t1),offset:(packet.t1-packet.t0+packet.t2-t3)/2});
      if (samples.length>8) samples.shift();
      const offsets=[...samples].sort((a,b)=>a.rtt-b.rtt).slice(0,3).map(item=>item.offset).sort((a,b)=>a-b);
      offset=offsets[Math.floor(offsets.length/2)];
    }
    if (packet.type === 'error') {
      toast(packet.error);
      if (commandFlight?.id === packet.commandId) {
        clearTimeout(commandTimer);
        commandTimer=undefined;
        commandFlight=undefined;
        commandQueue=[];
      }
    }
    if (packet.type === 'ack' && commandFlight?.id === packet.commandId) {
      commandFlight.ackRevision=packet.revision;
      settleControlQueue();
    }
    if (packet.type === 'sources') refreshSources();
  };
  ws.onclose = () => {
    if (socket !== ws || version !== routeVersion) return;
    socket = null;
    clearInterval(clockTimer);
    lastReport = '';
    disconnectedAt ??= performance.now();
    reconnect = setTimeout(async () => {
      if (version !== routeVersion) return;
      try {
        await api(roomAPI('',{id}));
        if (version === routeVersion) connect(id,version);
      } catch (error) {
        if (version !== routeVersion) return;
        if (error.status === 403) { toast(error.message); backToRooms(); }
        else connect(id,version);
      }
    },Math.min(10000,750 * 2**reconnectAttempts++));
  };
}
function send(packet) {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(packet));
  return true;
}
function report(state) {
  if (state) present=state;
  if (!present || !room?.currentDevice || !room.media) return;
  if (lastReport===present) return;
  if (send({type:'presence',mediaId:room.media.id,state:present})) lastReport=present;
}


function renderRoom(next) {
  const first = !room;
  const changed = room?.media?.id !== next.media?.id;
  const roleChanged = room?.identity.role !== next.identity.role;
  const regained = !room?.currentDevice && next.currentDevice;
  room = next;
  if (changed || first) {
    if (changed && $('fileProgress')) closeDialog();
    clearTimeout(commandTimer);
    commandTimer = undefined;
    commandFlight = undefined;
    commandQueue = [];
    loadMedia(next.media);
  }
  if (regained) { lastReport = ''; lastSeek = 0; }
  const guest = next.identity.role === 'guest';
  const owner = next.identity.role === 'owner';
  $('roomTitle').textContent = next.name;
  $('roomDetails').textContent = roles[next.identity.role] + ' · ' + next.online + ' 人在线 · ' + (next.waitAll ? '等大家' : '流畅优先');
  $('memberCount').textContent = next.online;
  $('videoPoster').style.backgroundImage = 'url(' + sceneImage(next.scene) + ')';
  $('waitingTitle').textContent = owner ? '今天看点什么？' : '等待房主选片';
  const title = owner ? '添加片源' : '提交片源';
  for (const id of ['sourceButton','emptyAddSource']) {
    if ($(id).textContent !== title) $(id).replaceChildren(icon('plus'), document.createTextNode(title));
  }
  show($('roomInvite'),canControl());
  show($('emptyRoom'),!next.media);
  for (const id of ['controls','readyButton','sourceButton']) show($(id),!!next.media);
  if (!next.media) {
    show($('bigPlay'),false);
    show($('videoPoster'),true);
    $('mediaTitle').textContent = scenes[next.scene];
    $('mediaDetails').textContent = owner ? '支持本地视频和 HTTPS 视频直链' : '你可以提交片源，由房主审核后播放';
  }
  $('seekBar').disabled = !canControl() || !next.currentDevice;
  show(document.querySelector('[data-tab="chat"]'),!guest);
  show(document.querySelector('[data-tab="members"]'),!guest);
  if (roleChanged) {
    closeDialog();
    proposals = [];
    document.querySelector('.rail').classList.toggle('guest',guest);
    selectTab(guest ? 'sources' : 'chat');
    refreshSources();
  }
  if (roleChanged || changed) renderSources();
  if (!guest) {
    renderPeople(next.members || []);
    renderChat(next.chat || [],first);
  }
  synchronize();
}

function renderPeople(members) {
  const ready = members.filter(member => ['ready','playing'].includes(member.state));
  $('memberSummary').textContent = ready.length + ' / ' + members.length + ' 人已准备';
  const rank = { owner:0, admin:1, member:2, guest:3 };
  members.sort((a,b) => rank[a.role] - rank[b.role] || a.id.localeCompare(b.id));
  $('membersList').replaceChildren(...members.map(member => {
    const line = node('div','','row person');
    const meta = node('div','','grow');
    const mine = member.id === room.identity.id;
    const name = node('b', member.name + (mine ? '（我）' : ''));
    const status = statuses[member.state] || '尚未准备';
    meta.append(name, node('p', roles[member.role] + ' · ' + status + (member.muted ? ' · 已禁言' : '')));
    line.append(avatar(member.name),meta);
    if (!mine && canControl() && member.role !== 'owner' && (room.identity.role === 'owner' || member.role !== 'admin')) {
      line.append(button('管理', () => memberOptions(member), 'button compact'));
    }
    return line;
  }));
}

function renderChat(messages, first) {
  const lines = $('chatLines');
  $('chatInput').placeholder = room.identity.muted ? '你在本房间已被禁言' : '聊聊这部影片…';
  for (const control of $('chatForm').elements) control.disabled = room.identity.muted;
  const last = messages.at(-1)?.id || '';
  if (!first && lines.dataset.last === last) return;
  const bottom = lines.scrollHeight - lines.clientHeight - lines.scrollTop < 60;
  lines.dataset.last = last;
  lines.replaceChildren();
  if (!messages.length) {
    const empty = node('div','','empty');
    empty.append(icon('chat'),node('p','和大家打个招呼吧'));
    lines.append(empty);
  }
  if (!first && tab !== 'chat') document.querySelector('[data-tab="chat"]').dataset.unread = 'true';
  for (const item of messages) {
    const line = node('div','','row message');
    const meta = node('div','','grow');
    const time = new Date(item.at).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
    meta.append(node('small',item.name + '  ·  ' + time),node('p',item.text));
    line.append(avatar(item.name),meta);
    lines.append(line);
  }
  if (bottom || first) lines.scrollTop = lines.scrollHeight;
}

function selectTab(name) {
  tab = name;
  for (const item of document.querySelectorAll('[data-tab]')) {
    const active = item.dataset.tab === name;
    item.setAttribute('aria-pressed',active);
    show($(item.dataset.tab + 'Panel'),active);
    if (active) delete item.dataset.unread;
  }
  if (name === 'chat') $('chatLines').scrollTop = $('chatLines').scrollHeight;
}

for (const item of document.querySelectorAll('[data-tab]')) item.onclick = () => selectTab(item.dataset.tab);
$('chatForm').onsubmit = event => {
  event.preventDefault();
  const text = $('chatInput').value.trim();
  if (!text) return;
  if (send({type:'chat',text})) {
    event.currentTarget.reset();
    $('chatLines').scrollTop = $('chatLines').scrollHeight;
  } else toast('正在重新连接，请稍后再发');
};

$('roomInvite').onclick = async () => {
  const path = roomAPI('/invites');
  const choices = node('div','','row');
  const list = node('div','','invite-list');
  const signal = modal('邀请朋友','成员用账号加入，游客只需填写昵称。链接有效期为 24 小时。',choices,list);
  async function refresh() {
    const invites = await api(path);
    if (signal.aborted) return;
    list.replaceChildren();
    for (const invite of invites) {
      const item = node('div','','invite');
      const input = node('input');
      input.readOnly = true;
      input.value = location.origin + '/#invite=' + invite.token;
      input.setAttribute('aria-label','邀请链接');
      input.onclick = () => input.select();
      const controls = node('div','','row');
      controls.append(action('复制链接',async () => {
        try {
          await navigator.clipboard.writeText(input.value);
          toast('邀请链接已复制');
        } catch {
          input.select();
          toast('链接已选中，请手动复制');
        }
      },'button compact','copy'), action('撤销',async () => {
        await api(path + '/' + invite.token,'DELETE');
        await refresh();
      },'text-action danger'));
      const time = new Date(invite.expires * 1000).toLocaleString('zh-CN');
      item.append(node('b',roles[invite.role] + '邀请'),node('p','有效至 ' + time,'hint'),input,controls);
      list.append(item);
    }
  }
  const kinds = room.identity.role === 'owner' ? ['member','guest'] : ['guest'];
  for (const role of kinds) choices.append(action('生成' + roles[role] + '邀请',async () => {
    await api(path,'POST',{role});
    await refresh();
  },'button primary'));
  try { await refresh(); } catch (error) { if (!signal.aborted) notice(list,error.message,true); }
};

function confirmAction(title, description, label, handler, danger = false) {
  const controls = node('div','','row');
  controls.append(button('取消',closeDialog),action(label,handler,danger ? 'button danger' : 'button primary'));
  modal(title,description,controls);
}

function memberOptions(member) {
  const actions = node('div','','row');
  const path = roomAPI('/members/' + member.id);
  const choices = [['remove','移出房间']];
  if (member.role !== 'guest') {
    choices.unshift(member.muted ? ['unmute','取消禁言'] : ['mute','禁言']);
    if (room.identity.role === 'owner') {
      choices.unshift(member.role === 'admin' ? ['demote','降为成员'] : ['promote','设为管理员']);
      choices.push(['transfer','转让房主']);
    }
  }
  for (const [operation,label] of choices) {
    async function change() {
      await api(path,'PATCH',{action:operation});
      closeDialog();
    }
    const confirm = operation === 'remove' || operation === 'transfer';
    actions.append(action(label,() => {
      if (confirm) confirmAction(label,'确认对「' + member.name + '」执行此操作？',label,change,true);
      else return change();
    }, confirm ? 'button danger' : 'button'));
  }
  modal(member.name,roles[member.role],actions);
}

$('roomSettings').onclick = () => {
  const owner = room.identity.role === 'owner';
  const path = roomAPI();
  const leave = roomAPI('/leave');
  const label = owner ? '关闭房间' : '退出房间';
  const danger = button(label, () => {
    const description = owner ? '关闭后所有人都将失去访问权限，此操作无法撤销。' : '退出后需要重新接受邀请才能加入。';
    confirmAction(label,description,label,async () => {
      if (owner) await api(path,'DELETE');
      else await api(leave,'POST');
      closeDialog();
      backToRooms();
    },true);
  },'text-action danger');
  const form = node('form');
  if (!owner) {
    modal('房间设置',roles[room.identity.role] + ' · ' + scenes[room.scene] + ' · ' + (room.waitAll ? '等大家' : '流畅优先'),form);
    form.className = 'form';
  } else {
    const picker = scenePicker(room.scene);
    const option = node('label','','row toggle');
    const check = node('input');
    check.type = 'checkbox';
    check.checked = room.waitAll;
    const copy = node('div');
    copy.append(node('b','等大家'),node('p','等所有在场成员准备好后开播。关闭时优先保证流畅。','hint'));
    option.append(copy,check);
    form.append(option);
    bindForm(form,'保存设置', async () => {
      await api(path,'PATCH',{scene:picker.value(),waitAll:check.checked});
      closeDialog();
      toast('房间设置已更新');
    });
    modal('房间设置','',picker.options,form);
    $('dialogContent').prepend(picker.cover);
  }
  form.append(danger);
};

function addSource() {
  const id = room.id;
  const path = roomAPI('/source-proposals');
  const owner = room.identity.role === 'owner';
  const current = room.media?.id;
  propose(owner, !!current, async (payload,file,signal,switchNow) => {
    if (id !== room?.id || signal.aborted) return;
    const media = await api(path,'POST',payload);
    if (id !== room?.id) return;
    if (file) localFile = {hash:media.sha256,file};
    if (signal.aborted) return;
    selectTab('sources');
    const select = owner && switchNow && current === room.media?.id;
    if (owner) {
      try {
        await api(path + '/' + media.id,'PATCH',{action:select ? 'accept-and-select' : 'accept'});
      } catch (error) {
        if (signal.aborted) return;
        closeDialog();
        toast('已提交，请在片源列表中手动处理。' + error.message);
        refreshSources();
        return;
      }
    }
    if (signal.aborted) return;
    closeDialog();
    toast(owner ? (select ? '已切换片源' : '已加入片单') : '已提交，等待房主审核');
    refreshSources();
    $('sourceList').scrollTop = 0;
  });
}
for (const id of ['emptyAddSource','sourceButton']) $(id).onclick = addSource;

async function refreshSources() {
  if (!room) return;
  const request = ++sourceRequest;
  try {
    const results = await api(roomAPI('/source-proposals'));
    if (request !== sourceRequest || !room) return;
    proposals = results;
    renderSources();
  } catch (error) {
    if (request !== sourceRequest) return;
    renderSources(error.message);
  }
}

function renderSources(error) {
  const list = $('sourceList');
  const expanded = list.querySelector('details')?.open;
  const content = document.createDocumentFragment();
  // Viewers only receive their own proposals. The room snapshot always has the active source.
  const current = room.media;
  const history = [];
  let waiting = 0;
  if (current) content.append(sourceItem(current,true));
  for (const media of proposals) {
    if (media.id === current?.id) continue;
    if (media.status === 'pending') waiting++;
    if (media.status === 'withdrawn' || media.status === 'rejected') history.push(media);
    else content.append(sourceItem(media));
  }
  $('sourceCount').textContent = waiting || '';
  if (history.length) {
    const details = node('details','','source-history');
    details.open = !!expanded;
    details.append(node('summary','已处理记录 · ' + history.length));
    for (const media of history) details.append(sourceItem(media));
    content.append(details);
  }
  if (error) {
    const retry = node('div','','row source-retry');
    retry.append(node('span',error,'grow'),action('重试',refreshSources,'text-action','refresh'));
    content.append(retry);
  } else if (!content.childElementCount) {
    const empty = node('div','','empty');
    empty.append(icon('clapper'),node('p',room.identity.role === 'owner' ? '片单是空的' : '等待房主选片'));
    content.append(empty);
  }
  list.replaceChildren(content);
}

function sourceItem(media, current = false) {
  const item = node('article','',current ? 'source-item current' : 'source-item');
  const owner = room.identity.role === 'owner';
  const mine = room.identity.id === media.author;
  const states = {pending:'待审核',accepted:'已接受',withdrawn:'已撤回',rejected:'已拒绝'};
  const kind = media.kind === 'url' ? new URL(media.url).hostname : '本地文件';
  const line = node('div','','row source-meta');
  const state = node('small',current ? '当前片源' : states[media.status],media.status);
  state.prepend(icon(current ? 'screen' : media.kind === 'url' ? 'link' : 'folder'));
  line.append(state,node('time',formatTime(media.duration/1000)));
  const credit = mine ? '我提交的' : media.authorName;
  item.append(line,node('b',media.title),node('p',[credit,kind].filter(Boolean).join(' · ')));

  const path = roomAPI('/source-proposals/' + media.id);
  function control(label, operation, prompt, style = 'text-action', previewSignal) {
    const version = routeVersion;
    async function change() {
      await api(path,'PATCH',{action:operation});
      if (version !== routeVersion) return;
      if (prompt || (previewSignal && !previewSignal.aborted)) closeDialog();
      const feedback = {accept:'已加入片单',reject:'已拒绝',withdraw:'已撤回',select:'已切换片源','accept-and-select':'已切换片源'};
      toast(feedback[operation]);
      await refreshSources();
    }
    return action(label,() => {
      if (prompt) confirmAction(label,prompt,label,change,operation === 'withdraw');
      else return change();
    },style);
  }
  const actions = node('div','','row source-actions');
  if (media.status === 'pending' && owner) {
    const decisions = (row,signal) => {
      row.append(control('接受并切换','accept-and-select','将为所有人切换到「' + media.title + '」','button primary compact'),
        control('接受','accept',null,'text-action',signal),
        control('拒绝','reject',null,'text-action danger',signal));
    };
    if (media.kind === 'url') {
      actions.append(button('试播',() => reviewPreview(media,decisions),'button compact','play'));
    }
    decisions(actions);
  }
  if (media.status === 'accepted' && !current && canControl()) {
    actions.append(control('切换播放','select','将为所有人切换到「' + media.title + '」','button compact'));
  }
  if ((media.status === 'pending' && (mine || owner)) || (media.status === 'accepted' && owner)) {
    const prompt = current ? '撤回「' + media.title + '」后，房间将停止播放。' : '确认撤回「' + media.title + '」？';
    line.append(control('撤回','withdraw',prompt));
  }
  if (actions.childElementCount) item.append(actions);
  return item;
}

function unload(element) {
  element.pause();
  releaseMediaSource(element);
  element.removeAttribute('src');
  element.load();
}
function cancelPlayback() {
  op++;
  opening?.abort();
  opening=undefined;
  preparing=false;
  seeking=false;
  buffering=false;
  prepared=false;
  armed=false;
  correction=undefined;
  lastSeek=0;
  video.pause();
  video.playbackRate=1;
}
function resetMedia() {
  cancelPlayback();
  fileTask++;
  away=false; drag=false;
  present=undefined; lastReport=undefined;
  resumeOnline=false;
  lastPlaybackError='';
  $('mediaDetails').removeAttribute('data-error');
  unload(video);
  if (sourceURL?.startsWith('blob:')) URL.revokeObjectURL(sourceURL);
  sourceURL=undefined;
}
function loadMedia(media) {
  resetMedia();
  mediaChoice=media;
  if (!media) return;
  $('mediaTitle').textContent=media.title;
  report('loading');
  if (media.kind==='url') setVideoSource(media.url);
  else if (localFile?.hash === media.sha256) setVideoSource(URL.createObjectURL(localFile.file));
  else $('mediaDetails').textContent='本地文件 · 请选择同一文件';
}
function setVideoSource(url) {
  sourceURL=url;
  lastPlaybackError='';
  resumeOnline=false;
  const details=$('mediaDetails');
  details.removeAttribute('data-error');
  if (mediaChoice.kind==='local') details.textContent='本地文件 · 已核验';
  else details.textContent=/\.m3u8$/i.test(new URL(url).pathname)?'HLS 视频流 · 每台设备直接连接片源':'HTTPS 视频直链';
  const now=offset===undefined ? room.clock : performance.now()+offset;
  const target=targetAt(currentPlay(now),now);
  try {
    loadMediaSource(video,url,Math.min(target,mediaChoice.duration/1000-.25));
  } catch (error) {
    showPlaybackError(error.message);
  }
}

bindLocal.onchange = async () => {
  const file = bindLocal.files[0];
  bindLocal.value = '';
  if (!file || mediaChoice?.kind !== 'local') return;
  const selected = mediaChoice;
  const task = ++fileTask;
  if (file.size !== selected.bytes) {
    toast('文件大小不同，请选择同一版本');
    return;
  }
  const progress = node('div');
  progress.id = 'fileProgress';
  const signal = modal('核对本地文件','正在比对文件指纹，关闭窗口可取消。',progress);
  report('loading');
  try {
    const hash = await hashFile(file,signal,percent => notice(progress,percent + '%'));
    if (fileTask !== task || selected !== mediaChoice || signal.aborted) return;
    if (hash !== selected.sha256) {
      notice(progress,'文件指纹不匹配，请重新选择。',true);
      report('error');
      return;
    }
    localFile = {hash,file};
    loadMedia(selected);
    closeDialog();
    toast('文件一致，点击播放按钮加入同步');
    synchronize();
  } catch(error) {
    if (!signal.aborted) notice(progress,error.message,true);
  }
};

function targetAt(state, at) {
  return Math.min((mediaChoice?.duration||0)/1000,Math.max(0,(state.position+(state.playing?Math.max(0,at-state.effectiveAt):0))/1000));
}
function currentPlay(now) {
  return room?.pending && room.pending.effectiveAt<=now ? room.pending : room?.playback;
}
function sendControlRequest(request) {
  if (!canControl() || !room?.currentDevice || !mediaChoice) {
    commandQueue=[];
    return;
  }
  const commandId=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
  if (!send({type:'control',...request,mediaId:mediaChoice.id,commandId,revision:room.pending?.revision??room.playback.revision})) {
    commandQueue=[];
    toast('正在重新连接');
    return;
  }
  commandFlight={...request,id:commandId};
  commandTimer=setTimeout(()=>{
    commandTimer=undefined;
    commandFlight=undefined;
    commandQueue=[];
    toast('房间控制请求超时，请检查连接后再试');
  },8000);
}
function emitControl(command, position) {
  if (!canControl() || !room?.currentDevice || !mediaChoice) return;
  const request={command,position};
  if (commandFlight) {
    const last=commandQueue.at(-1);
    if (command==='seek' && last?.command==='seek') commandQueue[commandQueue.length-1]=request;
    else commandQueue.push(request);
    return;
  }
  sendControlRequest(request);
}
function settleControlQueue() {
  if (!commandFlight?.ackRevision || !room) return;
  const revision=room.pending?.revision??room.playback.revision;
  if (revision<commandFlight.ackRevision) return;
  clearTimeout(commandTimer);
  commandTimer=undefined;
  commandFlight=undefined;
  const next=commandQueue.shift();
  if (next) sendControlRequest(next);
}
function playbackIntent(now) {
  const state={...(room?.pending??currentPlay(now))};
  for (const request of [commandFlight,...commandQueue]) {
    if (request?.command==='play') state.playing=true;
    if (request?.command==='pause') state.playing=false;
    if (request?.command==='seek') state.position=request.position;
  }
  return state;
}
async function armPlayback(startRoom = false) {
  if (!room?.currentDevice) { send({type:'takeover'}); toast('已在此设备请求接管，稍后准备播放器'); return; }
  if (mediaChoice?.kind==='local' && !sourceURL) { bindLocal.click(); return; }
  if (!sourceURL || seeking || preparing) return;
  if (lastPlaybackError || video.error) {
    setVideoSource(sourceURL);
    if (lastPlaybackError) return;
  }
  if (away) { away=false; lastSeek=0; }
  const generation=++op;
  opening=new AbortController();
  preparing=true;
  const now=offset===undefined ? room.clock : performance.now()+offset;
  const play=currentPlay(now);
  const target=targetAt(play,now);
  try {
    report('loading');
    if (video.readyState>0 && Math.abs(video.currentTime-target)>.35) video.currentTime=target;
    await waitMedia(video,'playing',opening.signal);
    if (generation!==op) return;
    if (!currentPlay(offset===undefined ? room.clock : performance.now()+offset).playing) video.pause();
    await waitVideoInfo(video,opening.signal,mediaChoice.duration/1000);
    if (generation!==op) return;
    const liveClock=offset===undefined ? room.clock : performance.now()+offset;
    const live=currentPlay(liveClock);
    if (!live.playing || !room.currentDevice) video.pause();
    armed=true; prepared=true; buffering=false;
    report('ready');
    if (startRoom && !play.playing && play.revision===live.revision && !room.pending) emitControl('play',0);
  } catch(error) {
    if (generation!==op) return;
    if (error.name==='NotAllowedError' || error.name==='AbortError') {
      cancelPlayback();
      report('blocked');
      toast('请再次点击播放，跟上房间进度');
    } else {
      showPlaybackError(error.name==='Error' ? error.message : describeMediaError(video),!navigator.onLine);
    }
  } finally {
    if (generation===op) {
      opening=undefined;
      preparing=false;
    }
  }
}
$('readyButton').addEventListener('click',()=>{
  if (prepared && armed && !away && room?.currentDevice) {
    away=true;
    video.pause();
    report('away');
  } else armPlayback();
});
function playButtonAction() {
  if (!prepared || !armed || away || !room?.currentDevice) { armPlayback(canControl()); return; }
  if (!canControl()) {
    toast('由房主或管理员控制播放');
    return;
  }
  const now=offset===undefined ? room.clock : performance.now()+offset;
  emitControl(playbackIntent(now).playing?'pause':'play',0);
}
$('playPause').addEventListener('click',playButtonAction);
$('bigPlay').addEventListener('click',playButtonAction);
$('seekBar').addEventListener('input',()=>{drag=true;});
$('seekBar').addEventListener('change',event=>{
  drag=false;
  emitControl('seek',Math.round(Number(event.target.value)*(mediaChoice?.duration||0)/1000));
});
$('volumeButton').onclick = () => {
  if (video.volume === 0) {
    video.volume = .5;
    video.muted = false;
  } else video.muted = !video.muted;
};
$('volume').oninput = event => {
  video.muted = false;
  video.volume = Number(event.target.value);
};
video.onvolumechange = () => {
  const muted = video.muted || !video.volume;
  $('volumeButton').replaceChildren(icon(muted ? 'muted' : 'volume'));
  $('volumeButton').setAttribute('aria-label',muted ? '取消静音' : '静音');
  $('volume').value = video.muted ? 0 : video.volume;
};
$('frame').onkeydown = event => {
  if (event.target !== $('frame') || !mediaChoice) return;
  if (event.code === 'Space') {
    event.preventDefault();
    playButtonAction();
  }
  if (event.key === 'f') $('fullscreenButton').click();
  if (event.key === 'm') $('volumeButton').click();
};
let idleTimer;
function revealControls() {
  $('frame').classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!video.paused) $('frame').classList.add('idle');
  },2800);
}
$('frame').onpointermove = revealControls;
$('frame').onpointerdown = revealControls;
video.onplay = revealControls;
video.onpause = revealControls;
$('fullscreenButton').addEventListener('click',async()=>{
  try {
    const frame=video.parentElement;
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (frame.requestFullscreen) await frame.requestFullscreen();
    else video.webkitEnterFullscreen?.();
  } catch { toast('设备暂时无法进入全屏'); }
});
video.addEventListener('waiting',()=>{
  if (prepared && armed && !seeking && !video.seeking && !video.paused) { buffering=true; report('buffering'); }
});
video.addEventListener('playing',()=>{buffering=false;});
video.addEventListener('canplay',()=>{buffering=false;});
video.addEventListener('seeked',()=>{
  buffering=false;
  lastSeek=performance.now();
  synchronize();
});
function showPlaybackError(message, disconnected=false) {
  if (!sourceURL || lastPlaybackError) return;
  resumeOnline=disconnected && (preparing || armed) && !away;
  cancelPlayback();
  lastPlaybackError=message;
  $('mediaDetails').textContent=message;
  $('mediaDetails').setAttribute('data-error','');
  report('error');
  if (document.fullscreenElement===$('frame')) document.exitFullscreen().catch(()=>{});
}
video.addEventListener('hlsfatal',event=>{
  const error=event.detail;
  showPlaybackError(describeStreamError(error),!error.status && error.type==='networkError' && !navigator.onLine);
});
video.addEventListener('error',()=>{
  if (!sourceURL || !video.error) return;
  if (/\.m3u8$/i.test(new URL(sourceURL).pathname) && window.Hls?.isSupported()) return;
  showPlaybackError(describeMediaError(video),video.error.code===2 && !navigator.onLine);
});
window.addEventListener('online',()=>{
  if (room && socket?.readyState===WebSocket.OPEN) send({type:'clock',t0:performance.now()});
});
function synchronize() {
  if (!room || !mediaChoice) return;
  const clock=offset===undefined ? room.clock : performance.now()+offset;
  const state=currentPlay(clock);
  const target=targetAt(state,clock);
  const offline=socket?.readyState!==WebSocket.OPEN;
  const stalled=offline && disconnectedAt!==undefined && performance.now()-disconnectedAt>10000;
  const currentDevice=room.currentDevice;
  if (resumeOnline && navigator.onLine && currentDevice && !offline && offset!==undefined) {
    resumeOnline=false;
    armPlayback();
  }
  const canPlay=prepared && armed && currentDevice && !away && !stalled;
  const playbackReady=canPlay && !offline && offset!==undefined;
  if (away || !currentDevice || stalled || (!state.playing && !preparing)) video.pause();
  if (buffering && video.readyState>=3 && !video.seeking) buffering=false;
  if (playbackReady && !seeking && !buffering && video.readyState>=2) {
    const drift=target-video.currentTime;
    const changed=correction?.revision!==state.revision;
    if (changed) {
      correction={revision:state.revision,since:performance.now(),mismatch:0,force:true};
      video.playbackRate=1;
    }
    if (Math.abs(drift)<=.18) correction.force=false;
    const seekCooldown=changed || !state.playing ? 450 : 3000;
    if (!video.seeking && (Math.abs(drift)>.8 || (changed || !state.playing) && Math.abs(drift)>.18) && (correction.force || performance.now()-lastSeek>seekCooldown)) {
      try { video.currentTime=target; lastSeek=performance.now(); correction.force=false; }
      catch { report('error'); }
    } else if (state.playing && Math.abs(drift)>.2 && !video.seeking) {
      correction.mismatch++;
      if (correction.mismatch>=2) video.playbackRate=drift>0?1.04:.96;
      if (performance.now()-correction.since>15000 && performance.now()-lastSeek>3000) {
        video.currentTime=target;
        lastSeek=performance.now();
        correction.since=performance.now();
      }
    } else {
      if (Math.abs(drift)<.15 || !state.playing) video.playbackRate=1;
      correction.mismatch=0;
      correction.since=performance.now();
    }
    if (state.playing && video.paused && !video.seeking) {
      const generation=op;
      seeking=true;
      video.play().catch(error=>{
        if (generation!==op || away || error.name==='AbortError') return;
        if (error.name==='NotAllowedError') { armed=false; report('blocked'); }
        else showPlaybackError(describeMediaError(video),!navigator.onLine);
      }).finally(()=>{ if (generation===op) seeking=false; });
    }
    if (!video.paused && !video.seeking && !buffering && Math.abs(drift)<=.5) report('playing');
    else if (!state.playing) report('ready');
  }
  const status=!navigator.onLine?'等待网络':offline?'重新连接':away?'已暂离':present==='error'?'片源异常':present==='blocked'?'点一下跟上进度':buffering?'正在缓冲':preparing?'正在加载片源':
    present==='playing'&&!video.paused&&Math.abs(target-video.currentTime)<=.5 ? '播放已同步':prepared?'已准备':'等待准备';
  $('syncLabel').textContent=status;
  $('syncLabel').dataset.ready = status === '播放已同步';
  const position = $('seekBar');
  if (!drag) position.value = Math.round(target * 1000000 / mediaChoice.duration);
  position.style.setProperty('--pct', position.value / 10 + '%');
  const seconds = drag ? position.value * mediaChoice.duration / 1000000 : target;
  $('timecode').textContent = formatTime(seconds) + ' / ' + formatTime(mediaChoice.duration/1000);
  const active = prepared && armed && !away && currentDevice;
  const paused = !state.playing || !active;
  const label = paused ? '播放' : '暂停';
  if ($('playPause').getAttribute('aria-label') !== label) {
    $('playPause').replaceChildren(icon(paused ? 'play' : 'pause'));
    $('playPause').setAttribute('aria-label',label);
  }
  $('playPause').disabled = (!canControl() && active) || offline || preparing;
  show($('bigPlay'),!active || (paused && canControl()));
  $('bigPlay').disabled = offline || preparing;
  show($('videoPoster'),video.readyState < 2);
  let ready = active ? '暂离' : '准备播放';
  if (!navigator.onLine) ready = '等待网络';
  else if (offline) ready = '连接中…';
  else if (!currentDevice) ready = '在此观看';
  else if (preparing) ready = '准备中…';
  else if (!sourceURL && mediaChoice.kind === 'local') ready = '选择同一文件';
  else if (away) ready = '回到同步';
  else if (present === 'error') ready = '重新加载';
  else if (state.playing && !active) ready = '跟上进度';
  $('readyButton').disabled = !navigator.onLine || offline || preparing;
  $('readyButton').classList.toggle('primary',!active);
  $('readyButton').textContent = ready;
  $('bigPlay').setAttribute('aria-label',active ? '开始播放' : ready);
}
setInterval(synchronize,250);
document.addEventListener('visibilitychange',()=>{
  if (!document.hidden && socket?.readyState===WebSocket.OPEN) {
    lastSeek=0;
    send({type:'clock',t0:performance.now()});
  }
});
