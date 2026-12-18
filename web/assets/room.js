import { $, action, api, avatar, bindForm, button, closeDialog, display, icon, modal,
  node, notice, roles, sceneImage, scenePicker, scenes, show, toast } from './ui.js?v=16';
import { describeMediaError, describeStreamError, formatTime, loadMediaSource, propose,
  releaseMediaSource, reviewPreview, usesHlsJS, waitMedia, waitVideoInfo } from './sources.js?v=16';
import { PlayerShare } from './share.js?v=16';

const statuses = { ready:'已准备', playing:'播放已同步', buffering:'正在缓冲', away:'暂离', loading:'加载中', blocked:'等待手动播放', error:'片源异常' };
let room, socket, routeVersion = 0, guestView = false, tab, sourceRequest = 0;
let proposals = [];
let sourceView = 'library';
const collapsedSeries = new Set();
const expandedSeries = new Set();
let recentUpload;
let reconnect, reconnectAttempts = 0, clockTimer, offset, samples = [], epoch;
let mediaChoice, sourceURL, sourceLoading, prepared = false, armed = false, away = false, seeking = false;
let appliedPlayback, correctionSince, transitionTimer, disconnectedAt, commandTimer, commandFlight, commandQueue = [], lastReport, drag, present, op = 0, lastSeek = 0;
let preparing = false, recovery;
let lastPlaybackError = '';
let opening, resumeOnline = false;
const video = $('video');
const sharedVideo = $('sharedVideo');
const frame = $('frame');
const rateButton = $('rateButton');
const rateMenu = $('rateMenu');
const share = new PlayerShare(video,sharedVideo,send,(message,wasWatching) => {
  if (wasWatching) restoreDirectPlayback();
  toast(message);
});
function roomAPI(path = '', current = room) {
  return '/rooms/' + current.id + path + (guestView ? '?guest=1' : '');
}
function canControl() { return room?.identity.role === 'owner' || room?.identity.role === 'admin'; }
export function clearRoom() {
  routeVersion++;
  sourceRequest++;
  proposals = [];
  sourceView = 'library';
  collapsedSeries.clear();
  expandedSeries.clear();
  resetSearch();
  recentUpload = undefined;
  clearTimeout(commandTimer);
  clearTimeout(transitionTimer);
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
  share.reset();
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

export function enterRoom(snapshot, guest) {
  guestView = guest;
  const version = routeVersion;
  display('theater',snapshot.name);
  renderRoom(snapshot);
  connect(snapshot.id,version);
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
      scheduleTransition();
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
    if (packet.type === 'share') share.handle(packet);
  };
  ws.onclose = () => {
    if (socket !== ws || version !== routeVersion) return;
    socket = null;
    const wasWatching = share.watching;
    share.reset();
    if (wasWatching) restoreDirectPlayback();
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
  const wasWatching = share.watching;
  share.update(next.media?.id,next.shareId,next.currentDevice,next.identity.role === 'owner');
  if (changed || first) {
    clearTimeout(commandTimer);
    commandTimer = undefined;
    commandFlight = undefined;
    commandQueue = [];
    loadMedia(next.media);
  } else if (wasWatching && !share.watching) {
    restoreDirectPlayback();
    if (next.currentDevice) toast('房主已结束共享');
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
    const label = id === 'sourceButton' && owner && next.media?.kind === 'local' && !next.media.uploaded ? '重新上传' : title;
    if ($(id).textContent !== label) $(id).replaceChildren(icon('plus'), document.createTextNode(label));
  }
  show($('roomInvite'),canControl());
  show($('emptyRoom'),!next.media);
  for (const id of ['controls','readyButton','sourceButton']) show($(id),!!next.media);
  if (!next.media) {
    show(video,true);
    show(sharedVideo,false);
    show($('shareButton'),false);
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
    sourceView = 'library';
    resetSearch();
    document.querySelector('.rail').classList.toggle('guest',guest);
    selectTab(guest ? 'sources' : 'chat');
    refreshSources();
  }
  if (changed && next.media?.series) collapsedSeries.delete(next.media.series);
  if (roleChanged || changed) renderSources();
  if (!guest) {
    renderPeople(next.members || []);
    renderChat(next.chat || [],first);
  }
  scheduleTransition();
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

function addSource(initialMode) {
  const version = routeVersion;
  const path = roomAPI('/source-proposals');
  const owner = room.identity.role === 'owner';
  const current = room.media?.id;
  const replacingLegacy = initialMode === 'local' && room.media?.kind === 'local' && !room.media.uploaded;
  const series = {
    author:room.identity.id, existing:()=>proposals,
    async submit(data,signal) {
      const result = await api(roomAPI('/series'),'POST',data,{signal});
      if (signal.aborted || version!==routeVersion) return;
      closeDialog();
      selectTab('sources');
      collapsedSeries.delete(data.series);
      changeView(owner ? 'library' : 'pending');
      const count = data.episodes.length;
      toast(result.alreadyImported ? '这批剧集已提交' : owner ? '已导入 '+count+' 集' : '已提交 '+count+' 集，等待房主审核');
      await refreshSources();
    },
  };
  propose({series,owner,hasCurrent:!!current && !replacingLegacy,initialMode,sourcePath:path,uploadPath:id => roomAPI('/uploads/' + id)}, async (media,signal,switchNow,file) => {
    if (version !== routeVersion || signal.aborted) return;
    if (file) recentUpload = {id:media.id,file};
    selectTab('sources');
    const select = owner && switchNow && current === room.media?.id;
    if (owner) {
      try {
        await api(roomAPI('/source-proposals/' + media.id),'PATCH',{action:select ? 'accept-and-select' : 'accept'});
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
    changeView(owner ? 'library' : 'pending');
    toast(owner ? (select ? '已切换片源' : '已加入片单') : '已提交，等待房主审核');
    refreshSources();
    $('sourceList').scrollTop = 0;
  });
}
for (const id of ['emptyAddSource','sourceButton']) $(id).onclick = () => {
  const legacy = room.media?.kind === 'local' && !room.media.uploaded;
  addSource(legacy && room.identity.role === 'owner' ? 'local' : 'url');
};

async function refreshSources() {
  if (!room) return;
  const request = ++sourceRequest;
  try {
    const path = roomAPI('/source-proposals');
    const results = await api(path+(guestView?'&':'?')+'catalog=1');
    if (request !== sourceRequest || !room) return;
    proposals = results;
    if (sourceView==='pending' && !results.some(item=>item.status==='pending')) sourceView = 'library';
    if (recentUpload && results.some(item=>item.id===recentUpload.id && !item.uploaded)) recentUpload=undefined;
    renderSources();
  } catch (error) {
    if (request !== sourceRequest) return;
    renderSources(error.message);
  }
}

function resetSearch() {
  $('sourceSearch').value = '';
  $('toggleSearch').setAttribute('aria-expanded','false');
}
$('toggleSearch').onclick = () => {
  const open = $('sourceSearch').hidden;
  resetSearch();
  $('toggleSearch').setAttribute('aria-expanded',String(open));
  renderSources();
  if (open) $('sourceSearch').focus();
};
$('sourceSearch').oninput = () => {
  $('sourceList').scrollTop = 0;
  renderSources();
};
$('sourceSearch').onkeydown = event => {
  if (event.key==='Escape') {
    changeView('library');
    $('toggleSearch').focus();
  }
};
for (const view of $('sourceViews').children) view.onclick = () => changeView(view.dataset.view);
$('sourceHistory').onclick = () => changeView(sourceView==='history' ? 'library' : 'history');

function changeView(view) {
  sourceView = view;
  resetSearch();
  $('sourceList').scrollTop = 0;
  renderSources();
}

function episodeTitle(media) {
  if (!media.series) return media.title;
  const number = '第 '+media.episode+' 集';
  const label = media.title===number ? number : number+' · '+media.title;
  return media.series+' · '+label;
}

function groupSources(items, pending) {
  const groups = new Map();
  for (const item of items) {
    const key = item.series ? (pending ? item.batchId : item.series) : item;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(item);
  }
  for (const episodes of groups.values()) episodes.sort((a,b)=>a.episode-b.episode);
  return [...groups.values()];
}

function renderSources(error) {
  const list = $('sourceList');
  const content = document.createDocumentFragment();
  const current = room.media;
  const accepted = proposals.filter(item=>item.status==='accepted' && item.id!==current?.id);
  if (current) accepted.unshift(current);
  const library = groupSources(accepted,false);
  const pending = groupSources(proposals.filter(item=>item.status==='pending'),true);
  const history = proposals.filter(item=>['withdrawn','rejected'].includes(item.status));
  const groups = {library,pending,history};
  const waiting = pending.length;
  $('sourceCount').textContent = waiting || '';
  const views = $('sourceViews');
  const review = views.querySelector('[data-view="pending"]');
  show(review,waiting>0 || sourceView==='pending');
  review.textContent = '待审 '+waiting;
  for (const view of views.children) view.setAttribute('aria-pressed',view.dataset.view===sourceView);
  const historyButton = $('sourceHistory');
  show(historyButton,history.length>0);
  historyButton.setAttribute('aria-pressed',sourceView==='history');
  const search = $('sourceSearch');
  const searchable = sourceView==='library' && (accepted.length>=8 || search.value);
  show($('toggleSearch'),searchable);
  show(search,searchable && $('toggleSearch').getAttribute('aria-expanded')==='true');
  show(views.parentElement,waiting || history.length || searchable || sourceView==='pending');
  const query = search.value.trim().toLowerCase();
  if (sourceView==='history') {
    content.append(node('b','处理记录','history-heading'));
    for (const media of history) content.append(sourceItem(media));
  } else {
    for (const group of groups[sourceView]) {
      const number = query.match(/^(?:第\s*)?(\d+)\s*[集期话]?$/);
      const matches = group.filter(item=>number && item.series ? item.episode===Number(number[1]) :
        episodeTitle(item).toLowerCase().includes(query));
      if (!matches.length) continue;
      if (group[0].series) content.append(seriesCard(group,matches,!!query));
      else content.append(sourceItem(group[0]));
    }
  }
  if (error) {
    const retry = node('div','','row source-retry');
    retry.append(node('span',error,'grow'),action('重试',refreshSources,'text-action','refresh'));
    content.append(retry);
  } else if (!content.childElementCount) {
    const empty = node('div','','empty source-empty');
    if (query) {
      empty.append(icon('list'),node('b','没有匹配的片源'),button('清除搜索',()=>changeView('library'),'text-action'));
    } else {
      empty.append(icon('clapper'),node('b',waiting ? '有片源等待审核' : '暂无片源'));
    }
    content.append(empty);
  }
  list.replaceChildren(content);
}

function sourceAction(media,label,operation,{prompt,style='text-action',symbol,signal,batch=false}={}) {
  const path = roomAPI('/source-proposals/'+media.id);
  const version = routeVersion;
  async function change() {
    await api(path,'PATCH',{action:operation,batch});
    if (version!==routeVersion) return;
    if (prompt || (signal && !signal.aborted)) closeDialog();
    const feedback = {accept:'已加入片单',reject:'已拒绝',withdraw:'已撤回',select:'已切换片源','accept-and-select':'已切换片源'};
    toast(feedback[operation]);
    await refreshSources();
  }
  return action(label,() => {
    if (prompt) confirmAction(label,prompt,label,change,operation==='withdraw' || operation==='reject');
    else return change();
  },style,symbol);
}

function selectSource(media,label,style,symbol) {
  const prompt = room.media && room.playback.playing ? '切换到「'+episodeTitle(media)+'」后，全房将重新准备播放。' : '';
  const control = sourceAction(media,label,'select',{style,symbol,prompt});
  control.title = '全房切换到 '+episodeTitle(media);
  return control;
}

function seriesCard(group,matches,searching) {
  const first = group[0];
  const pending = first.status==='pending';
  const owner = room.identity.role==='owner';
  const index = group.findIndex(item=>item.id===room.media?.id);
  const current = group[index];
  const key = pending ? first.batchId : first.series;
  const card = node('article','',current?'series-card current':'series-card');
  const head = node('div','','series-head');
  const toggle = button('',() => {
    if (collapsedSeries.has(key)) collapsedSeries.delete(key);
    else collapsedSeries.add(key);
    renderSources();
  },'series-toggle');
  const details = node('span','','grow');
  const meta = node('span','','episode-meta');
  if (current) {
    const active = node('span','当前 · 第 '+current.episode+' 集');
    active.prepend(icon('play'));
    meta.append(active);
  }
  if (pending) meta.append(node('span',first.author===room.identity.id?'我提交的':first.authorName));
  meta.append(node('span',group.length+' 集'));
  details.append(node('b',first.series),meta);
  const open = searching || !collapsedSeries.has(key);
  toggle.disabled = searching;
  toggle.append(details,icon('next'));
  toggle.setAttribute('aria-expanded',open);
  head.append(toggle);
  card.append(head);
  if (!open) return card;
  if (pending) {
    const controls = node('div','','row source-actions batch-decisions');
    if (owner) {
      controls.append(sourceAction(first,'全部接受','accept',{batch:true,style:'button primary compact'}),
        sourceAction(first,'全部拒绝','reject',{batch:true,prompt:'确认拒绝这批待审的 '+group.length+' 集？',style:'text-action danger'}));
    } else {
      controls.append(sourceAction(first,'撤回整批','withdraw',{batch:true,prompt:'撤回这批尚未审核的 '+group.length+' 集？'}));
    }
    card.append(controls);
    for (const media of matches) card.append(sourceItem(media,true));
    return card;
  }
  const listMode = expandedSeries.has(key);
  const toolbar = node('div','','row episode-tools');
  const count = node('span',searching?'匹配 '+matches.length+' 集':'选集','grow');
  toolbar.append(count,button(listMode?'网格':'列表',() => {
    if (listMode) expandedSeries.delete(key);
    else expandedSeries.add(key);
    renderSources();
  },'text-action',listMode?'rooms':'list'));
  card.append(toolbar);
  const grid = node('div','',listMode?'episode-list':'episode-grid');
  for (const media of matches) {
    const active = media===current;
    const label = listMode ? media.title : String(media.episode).padStart(2,'0');
    const line = node('div','','episode-line');
    const choice = canControl() && !active ? selectSource(media,label,'episode') : node('span',label,'episode');
    choice.title = episodeTitle(media);
    choice.setAttribute('aria-label',episodeTitle(media));
    if (active) choice.setAttribute('aria-current','true');
    if (listMode) {
      if (media.title!=='第 '+media.episode+' 集') choice.prepend(node('small',String(media.episode).padStart(2,'0')));
      line.append(choice,node('time',formatTime(media.duration/1000)));
      if (owner) line.append(withdraw(media));
    } else line.append(choice);
    grid.append(line);
  }
  card.append(grid);
  if (current && canControl() && group.length>1 && !searching) {
    const steps = node('div','','row step-episode');
    if (index>0) steps.append(selectSource(group[index-1],'上一集','button compact','prev'));
    if (index<group.length-1) {
      const nextButton = selectSource(group[index+1],'下一集','button compact');
      nextButton.append(icon('next'));
      steps.append(nextButton);
    }
    card.append(steps);
  }
  return card;
}

function withdraw(media) {
  const current = room.media?.id===media.id;
  const title = episodeTitle(media);
  const prompt = current ? '撤回「'+title+'」后，房间将停止播放。' : '确认撤回「'+title+'」？';
  return sourceAction(media,'撤回','withdraw',{prompt});
}

function sourceItem(media,inSeries=false) {
  const current = room.media?.id===media.id;
  const item = node('article','',current ? 'source-item current' : 'source-item');
  const owner = room.identity.role === 'owner';
  const mine = room.identity.id === media.author;
  const states = {pending:'待审核',accepted:'已入片单',withdrawn:'已撤回',rejected:'已拒绝'};
  const playable = media.kind === 'url' || media.uploaded;
  const kind = media.kind === 'url' ? (media.url ? new URL(media.url).hostname : '视频直链') :
    !playable && ['pending','accepted'].includes(media.status) ? '本地文件 · 待重新上传' : '房间上传';
  const line = node('div','','row source-meta');
  const state = node('small',current ? '当前片源' : states[media.status],media.status);
  state.prepend(icon(current ? 'screen' : media.kind === 'url' ? 'link' : 'folder'));
  line.append(state,node('time',formatTime(media.duration/1000)));
  const credit = mine ? '我提交的' : media.authorName;
  const title = inSeries ? episodeTitle(media).slice(media.series.length+3) : episodeTitle(media);
  item.append(line,node('b',title),node('p',[inSeries?'':credit,kind].filter(Boolean).join(' · ')));
  const actions = node('div','','row source-actions');
  if (media.status === 'pending' && owner) {
    const decisions = (row,signal) => {
      if (playable) {
        if (!inSeries || signal) row.append(sourceAction(media,'接受并切换','accept-and-select',{
          prompt:'将为所有人切换到「'+episodeTitle(media)+'」',style:'button primary compact'}));
        row.append(sourceAction(media,'接受','accept',{signal}));
      }
      row.append(sourceAction(media,'拒绝','reject',{style:'text-action danger',signal}));
    };
    if (playable) actions.append(button('试播',() => reviewPreview(media,playbackURL(media),decisions),'button compact','play'));
    decisions(actions);
  }
  if (playable && media.status==='accepted' && !current && canControl()) {
    actions.append(selectSource(media,'切换播放','button compact','play'));
  }
  if ((media.status==='pending' && mine) || (media.status==='accepted' && owner)) line.append(withdraw(media));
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
  recovery=undefined;
  prepared=false;
  armed=false;
  correctionSince=undefined;
  appliedPlayback=undefined;
  lastSeek=0;
  video.pause();
  video.playbackRate=1;
}
function resetMedia() {
  cancelPlayback();
  away=false; drag=false;
  toggleRateMenu(false);
  clearTimeout(idleTimer);
  frame.classList.remove('idle');
  $('seekBar').style.removeProperty('--buffered');
  present=undefined; lastReport=undefined;
  resumeOnline=false;
  lastPlaybackError='';
  $('mediaDetails').removeAttribute('data-error');
  unload(video);
  if (sourceURL?.startsWith('blob:')) URL.revokeObjectURL(sourceURL);
  sourceURL=undefined;
  sourceLoading=undefined;
}
function playbackURL(media) {
  return media.kind === 'url' ? media.url : location.origin + '/api/v1' + roomAPI('/media/' + media.id);
}
function loadMedia(media) {
  resetMedia();
  mediaChoice=media;
  if (!media) return;
  $('mediaTitle').textContent=episodeTitle(media);
  if (media.kind === 'url' || media.uploaded) {
    report('loading');
    // The uploader already has the exact file. Other devices, including
    // this one after a reload, use the room's authenticated range endpoint.
    if (media.uploaded && recentUpload?.id===media.id) {
      setVideoSource(URL.createObjectURL(recentUpload.file));
      recentUpload=undefined;
    } else setVideoSource(playbackURL(media));
  } else {
    $('mediaDetails').textContent = '请房主重新上传这部视频';
    report('error');
  }
}
function setVideoSource(url) {
  sourceURL=url;
  lastPlaybackError='';
  resumeOnline=false;
  const details=$('mediaDetails');
  details.removeAttribute('data-error');
  if (mediaChoice.kind==='local') details.textContent='房间上传';
  else details.textContent=/\.m3u8$/i.test(new URL(url).pathname)?'HLS 视频流 · 每台设备直接连接片源':'HTTPS 视频直链';
  const now=offset===undefined ? room.clock : performance.now()+offset;
  appliedPlayback=currentPlay(now);
  const target=targetAt(appliedPlayback,now);
  try {
    const loading = loadMediaSource(video,url,Math.min(target,mediaChoice.duration/1000-.25));
    sourceLoading = loading;
    loading?.catch(error => {
      if (sourceLoading === loading) showPlaybackError(error.message);
    }).finally(() => {
      if (sourceLoading === loading) sourceLoading = undefined;
    });
  } catch (error) {
    showPlaybackError(error.message);
  }
}

function restoreDirectPlayback() {
  if (!sourceURL) return;
  report('loading');
  setVideoSource(sourceURL);
  updateVolume();
  synchronize();
}

$('shareButton').onclick = () => {
  if (!room?.currentDevice || socket?.readyState !== WebSocket.OPEN) return;
  try {
    if (share.publishing) {
      share.stop();
    } else if (share.watching) {
      share.leave();
      restoreDirectPlayback();
    } else if (room.identity.role === 'owner') {
      if (!prepared || !armed) throw new Error('请先播放片源，再共享画面和声音。');
      share.start();
      toast('共享已开启，请保持播放器页面打开。');
    } else if (share.shareId) {
      share.join();
      cancelPlayback();
      away=false;
      resumeOnline=false;
      unload(video);
      $('mediaDetails').removeAttribute('data-error');
      $('mediaDetails').textContent='正在接收房主播放器的画面和声音';
      report('loading');
      updateVolume();
    }
    synchronize();
  } catch (error) {
    toast(error.message);
  }
};

function playShared() {
  const session = share.watching;
  if (!session || !sharedVideo.srcObject) return;
  sharedVideo.muted = false;
  sharedVideo.play().catch(() => {
    if (share.watching !== session) return;
    sharedVideo.muted = true;
    sharedVideo.play().catch(() => {});
    toast('浏览器暂时无法开启声音，请再次点击播放。');
  });
}

function targetAt(state, at) {
  const elapsed = state.playing ? Math.max(0,at-state.effectiveAt) : 0;
  return Math.min(mediaChoice.duration,state.position + elapsed * state.rate) / 1000;
}
function currentPlay(now) {
  return room?.pending && room.pending.effectiveAt<=now ? room.pending : room?.playback;
}
function scheduleTransition() {
  clearTimeout(transitionTimer);
  if (!room?.pending || offset===undefined) return;
  const remaining = room.pending.effectiveAt - (performance.now()+offset);
  transitionTimer = setTimeout(synchronize,Math.max(0,Math.ceil(remaining)+1));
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
function emitControl(command, value) {
  if (!canControl() || !room?.currentDevice || !mediaChoice) return;
  const request = command === 'rate' ? {command,rate:value} : {command,position:value};
  if (commandFlight) {
    const last=commandQueue.at(-1);
    if ((command==='seek' || command==='rate') && last?.command===command) commandQueue[commandQueue.length-1]=request;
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
  const state = currentPlay(now);
  const pending = room.pending ?? state;
  const intent = {playing:pending.playing, rate:pending.rate};
  if (pending!==state && Math.abs(targetAt(state,pending.effectiveAt)-pending.position/1000)>.04) {
    intent.seek = pending.position/1000;
  }
  for (const request of [commandFlight,...commandQueue]) {
    if (request?.command==='play') intent.playing=true;
    if (request?.command==='pause') intent.playing=false;
    if (request?.command==='seek') intent.seek=request.position/1000;
    if (request?.command==='rate') intent.rate=request.rate;
  }
  return intent;
}
async function armPlayback(startRoom = false) {
  if (!room?.currentDevice) { send({type:'takeover'}); toast('已在此设备请求接管，稍后准备播放器'); return; }
  if (!sourceURL || sourceLoading || seeking || preparing) return;
  if (lastPlaybackError || video.error) {
    setVideoSource(sourceURL);
    if (lastPlaybackError || sourceLoading) return;
  }
  if (away) { away=false; lastSeek=0; }
  const generation=++op;
  opening=new AbortController();
  preparing=true;
  const now=offset===undefined ? room.clock : performance.now()+offset;
  const play=currentPlay(now);
  const startRevision=(room.pending ?? play).revision;
  const target=targetAt(play,now);
  try {
    report('loading');
    video.playbackRate=play.rate;
    if (!video.seeking && video.readyState>0 && Math.abs(video.currentTime-target)>.35) {
      seekVideo(target);
    }
    await waitMedia(video,'playing',opening.signal);
    if (generation!==op) return;
    if (!currentPlay(offset===undefined ? room.clock : performance.now()+offset).playing) video.pause();
    await waitVideoInfo(video,opening.signal,mediaChoice.duration/1000);
    if (generation!==op) return;
    const liveClock=offset===undefined ? room.clock : performance.now()+offset;
    const live=currentPlay(liveClock);
    if (!live.playing || !room.currentDevice) video.pause();
    armed=true; prepared=true; recovery=undefined;
    report('ready');
    const planned = room.pending ?? live;
    if (startRoom && !play.playing && !planned.playing && planned.revision===startRevision) emitControl('play');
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
  if (share.watching) playShared();
  else if (prepared && armed && !away && room?.currentDevice) {
    away=true;
    recovery=undefined;
    video.pause();
    report('away');
  } else armPlayback();
});
function playButtonAction() {
  if (share.watching) { playShared(); return; }
  if (!prepared || !armed || away || !room?.currentDevice) { armPlayback(canControl()); return; }
  if (!canControl()) {
    toast('由房主或管理员控制播放');
    return;
  }
  const now=offset===undefined ? room.clock : performance.now()+offset;
  emitControl(playbackIntent(now).playing?'pause':'play');
}
$('playPause').addEventListener('click',playButtonAction);
$('bigPlay').addEventListener('click',playButtonAction);
$('seekBar').addEventListener('input',()=>{
  drag=true;
  revealControls();
  synchronize();
});
$('seekBar').addEventListener('change',event=>{
  drag=false;
  emitControl('seek',Math.round(Number(event.target.value)*(mediaChoice?.duration||0)/1000));
  revealControls();
});
for (const name of ['pointerup','pointercancel','blur']) {
  $('seekBar').addEventListener(name,()=>{drag=false;});
}

function toggleRateMenu(open) {
  rateMenu.hidden = !open;
  rateButton.setAttribute('aria-expanded',String(open));
  revealControls();
}
for (const rate of [.5,.75,1,1.25,1.5,1.75,2]) {
  const option = button(rate+'×',() => {
    emitControl('rate',rate);
    toggleRateMenu(false);
    rateButton.focus({preventScroll:true});
    synchronize();
  },'');
  option.value = String(rate);
  rateMenu.append(option);
}
rateButton.onclick = () => toggleRateMenu(rateMenu.hidden);
function closeRateMenuOutside(event) {
  if (!rateMenu.hidden && !rateButton.contains(event.target) && !rateMenu.contains(event.target)) toggleRateMenu(false);
}
document.addEventListener('pointerdown',closeRateMenuOutside);
document.addEventListener('focusin',closeRateMenuOutside);
function renderRate(rate, enabled) {
  rateButton.disabled = !enabled;
  if (!enabled && !rateMenu.hidden) toggleRateMenu(false);
  if (rateButton.dataset.rate === String(rate)) return;
  rateButton.dataset.rate = rate;
  rateButton.textContent = rate+'×';
  rateButton.setAttribute('aria-label','全房倍速 '+rate+' 倍');
  for (const option of rateMenu.querySelectorAll('button')) {
    option.setAttribute('aria-pressed',String(Number(option.value)===rate));
  }
}
$('volumeButton').onclick = () => {
  const element = share.watching ? sharedVideo : video;
  if (element.volume === 0) {
    element.volume = .5;
    element.muted = false;
  } else if (share.watching && element.muted) playShared();
  else element.muted = !element.muted;
};
$('volume').oninput = event => {
  const element = share.watching ? sharedVideo : video;
  element.muted = false;
  element.volume = Number(event.target.value);
};
function updateVolume() {
  const element = share.watching ? sharedVideo : video;
  const muted = element.muted || !element.volume;
  $('volumeButton').replaceChildren(icon(muted ? 'muted' : 'volume'));
  $('volumeButton').setAttribute('aria-label',muted ? '取消静音' : '静音');
  $('volume').value = element.muted ? 0 : element.volume;
}
video.onvolumechange = sharedVideo.onvolumechange = updateVolume;
frame.onkeydown = event => {
  revealControls();
  if (event.key === 'Escape' && !rateMenu.hidden) {
    event.preventDefault();
    toggleRateMenu(false);
    rateButton.focus({preventScroll:true});
    return;
  }
  if (event.target !== frame || !mediaChoice) return;
  if (event.code === 'Space') {
    event.preventDefault();
    playButtonAction();
  }
  if (event.key === 'f') $('fullscreenButton').click();
  if (event.key === 'm') $('volumeButton').click();
};
let idleTimer;
function revealControls() {
  frame.classList.remove('idle');
  clearTimeout(idleTimer);
  if (!mediaChoice || !rateMenu.hidden || drag) return;
  idleTimer = setTimeout(() => {
    const player = share.watching ? sharedVideo : video;
    if (drag || !rateMenu.hidden || frame.querySelector('input:active')) return;
    if (!player.paused || document.fullscreenElement === frame) frame.classList.add('idle');
  },2800);
}
for (const name of ['pointermove','pointerdown','pointerup','pointercancel','focusin']) {
  frame.addEventListener(name,revealControls);
}
document.addEventListener('fullscreenchange',()=>{
  $('fullscreenButton').setAttribute('aria-label',document.fullscreenElement === frame ? '退出全屏' : '全屏');
  revealControls();
});
video.onplay = video.onpause = sharedVideo.onplay = sharedVideo.onpause = revealControls;
$('fullscreenButton').addEventListener('click',async()=>{
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (frame.requestFullscreen) await frame.requestFullscreen();
    else (share.watching ? sharedVideo : video).webkitEnterFullscreen?.();
  } catch { toast('设备暂时无法进入全屏'); }
});
function holdForSync(roomSeek=false) {
  // Pause on starvation itself. Otherwise the decoder resumes old audio and
  // video as soon as the next fragment arrives, before the next clock tick.
  video.pause();
  if (recovery && !roomSeek) return;
  recovery={since:performance.now(), rebased:false, positioned:roomSeek};
  correctionSince=undefined;
  report('buffering');
}
video.addEventListener('waiting',()=>{
  if (!prepared || !armed || preparing || away || share.watching || !room?.currentDevice ||
      video.paused || video.seeking || video.readyState>=3) return;
  holdForSync();
});
for (const name of ['canplay','progress']) {
  video.addEventListener(name,()=>{ if (recovery) synchronize(); });
}
video.addEventListener('loadedmetadata',()=>{
  if (!mediaChoice || !room || share.watching || usesHlsJS(video) || away) return;
  // Use the latest clock after the container header has arrived, especially
  // when a slow connection spends several seconds downloading the index.
  const now = offset===undefined ? room.clock : performance.now()+offset;
  appliedPlayback = currentPlay(now);
  video.playbackRate = appliedPlayback.rate;
  const target = Math.min(targetAt(appliedPlayback,now),mediaChoice.duration/1000-.25);
  if (Math.abs(video.currentTime-target)>.12) seekVideo(target);
});
video.addEventListener('seeked',()=>{
  lastSeek=performance.now();
  synchronize();
});
function showPlaybackError(message, disconnected=false) {
  if (!sourceURL || lastPlaybackError || share.watching) return;
  share.stop();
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
  if (!sourceURL || !video.error || usesHlsJS(video)) return;
  if (sourceURL.startsWith('blob:')) {
    // A local file may have been moved or removed after upload.
    const resume = (armed || preparing) && !away;
    cancelPlayback();
    URL.revokeObjectURL(sourceURL);
    report('loading');
    setVideoSource(playbackURL(mediaChoice));
    if (resume) armPlayback();
    return;
  }
  const message = mediaChoice.kind === 'local' && video.error.code === 4 ?
    '无法加载房间视频，请确认片源仍可用，或请房主上传 H.264 MP4。' : describeMediaError(video);
  showPlaybackError(message,video.error.code===2 && !navigator.onLine);
});
window.addEventListener('online',()=>{
  if (room && socket?.readyState===WebSocket.OPEN) send({type:'clock',t0:performance.now()});
});
function seekVideo(target) {
  // Keep the existing source, decoder and buffered ranges on a room seek.
  video.currentTime = target;
  lastSeek = performance.now();
  correctionSince = undefined;
}
function bufferedEndAt(target) {
  const ranges = video.buffered;
  for (let i=0; i<ranges.length; i++) {
    if (ranges.start(i)<=target && target<=ranges.end(i)) return ranges.end(i);
  }
  return 0;
}
function renderBuffer() {
  const bar = $('seekBar');
  const ranges = video.buffered;
  if (!mediaChoice || !ranges.length || share.watching) {
    bar.style.removeProperty('--buffered');
    return;
  }
  const percent = time => Math.min(100,time*100000/mediaChoice.duration).toFixed(2)+'%';
  const stops = [];
  for (let i=0; i<ranges.length; i++) {
    const start = percent(ranges.start(i));
    const end = percent(ranges.end(i));
    stops.push('transparent '+start,'#ffffff80 '+start,'#ffffff80 '+end,'transparent '+end);
  }
  bar.style.setProperty('--buffered','linear-gradient(to right,'+stops.join(',')+')');
}
for (const name of ['progress','loadeddata','seeked','emptied','timeupdate']) {
  video.addEventListener(name,renderBuffer);
}

function applyTimeline(state, target) {
  if (appliedPlayback?.revision === state.revision) return;
  if (!video.readyState) return;
  const previous = appliedPlayback;
  appliedPlayback = state;
  correctionSince = undefined;
  video.playbackRate = state.rate;
  // A real room jump supersedes even an unfinished seek. A rate change or
  // pause on the same timeline should not cancel a download in progress.
  const jumped = previous && Math.abs(targetAt(previous,state.effectiveAt)-state.position/1000)>.04;
  if (jumped && Math.abs(video.currentTime-target)>.04) {
    if (state.playing && prepared && armed && (recovery || !bufferedEndAt(target))) holdForSync(true);
    seekVideo(target);
  }
}

function canCatchUp(target, rate) {
  const duration = mediaChoice.duration/1000;
  const end = bufferedEndAt(target);
  const reserve = usesHlsJS(video) ? 4 : 1;
  return end>=target+reserve*rate || (end>target && end>=duration-.1);
}

function recoverPlayback(state, target) {
  const elapsed = performance.now()-recovery.since;
  if (elapsed>90000) {
    showPlaybackError('缓冲超时，暂时无法跟上房间进度。请重新加载或更换片源。',!navigator.onLine);
    return;
  }
  if (video.seeking) return;
  const distance = Math.abs(target-video.currentTime);
  if (!state.playing) {
    // A room pause (including wait-all) fixes the target even on a slow link.
    if (distance>.12 && performance.now()-lastSeek>450) return seekVideo(target);
    if (distance>.12 || video.readyState<2) return;
  } else {
    video.playbackRate=state.rate;
    // An explicit room seek already primed the decoder at the new position.
    // A quick seeked event need not wait for a second range download.
    const aligned = distance<=.3;
    if (!(recovery.positioned && aligned) && !canCatchUp(target,state.rate)) {
      // A paused player has a finite prefetch window. Rebase once after a
      // prolonged stall, never on each new clock sample or on every segment.
      if (!recovery.rebased && elapsed>20000 && !bufferedEndAt(target)) {
        recovery.rebased=true;
        recovery.positioned=false;
        seekVideo(target);
      }
      return;
    }
    // Keep the gate closed through seeked and check the moving clock again.
    if (!aligned) {
      recovery.positioned=true;
      return seekVideo(target);
    }
    if (video.readyState<3) return;
  }
  recovery=undefined;
  report('ready');
}

function correctDrift(state, target, drift) {
  if (video.seeking) return;
  const distance = Math.abs(drift);
  const now = performance.now();
  if (!state.playing) {
    video.playbackRate = state.rate;
    if (distance>.12 && now-lastSeek>450) seekVideo(target);
    return;
  }
  if (distance<=.2) {
    correctionSince = undefined;
    if (distance<.15) video.playbackRate = state.rate;
    return;
  }
  if (!canCatchUp(target,state.rate)) {
    correctionSince = undefined;
    video.playbackRate = state.rate;
    if (distance>.5) holdForSync();
    return;
  }
  const firstMismatch = correctionSince === undefined;
  correctionSince ??= now;
  const waiting = now-correctionSince;
  if ((distance>.8 || waiting>15000) && now-lastSeek>1000) {
    video.playbackRate = state.rate;
    seekVideo(target);
    return;
  }
  if (!firstMismatch) video.playbackRate = state.rate * (drift>0 ? 1.04 : .96);
}

function synchronize() {
  if (!room || !mediaChoice) return;
  const clock=offset===undefined ? room.clock : performance.now()+offset;
  const state=currentPlay(clock);
  const target=targetAt(state,clock);
  const offline=socket?.readyState!==WebSocket.OPEN;
  const stalled=offline && disconnectedAt!==undefined && performance.now()-disconnectedAt>10000;
  const currentDevice=room.currentDevice;
  const watching=share.watching;
  const shareConnected=watching?.peer.pc.connectionState === 'connected';
  if (!watching && resumeOnline && navigator.onLine && currentDevice && !offline && offset!==undefined) {
    resumeOnline=false;
    armPlayback();
  }
  const canPlay=!watching && prepared && armed && currentDevice && !away && !stalled;
  const playbackReady=canPlay && !offline && offset!==undefined;
  if (away || !currentDevice || stalled || (!state.playing && !preparing)) video.pause();
  if (!watching && currentDevice && !away && !offline && sourceURL && !sourceLoading && !lastPlaybackError) {
    applyTimeline(state,target);
  }
  if (playbackReady && recovery) recoverPlayback(state,target);
  if (playbackReady && armed && !seeking && !recovery && video.readyState>=2) {
    const drift=target-video.currentTime;
    correctDrift(state,target,drift);
    if (!recovery && state.playing && video.paused && !video.seeking && !video.ended) {
      const generation=op;
      seeking=true;
      video.play().catch(error=>{
        if (generation!==op || away || error.name==='AbortError') return;
        if (error.name==='NotAllowedError') { armed=false; report('blocked'); }
        else showPlaybackError(describeMediaError(video),!navigator.onLine);
      }).finally(()=>{ if (generation===op) seeking=false; });
    }
    if (!video.paused && !video.seeking && !recovery && video.readyState>=3 && Math.abs(drift)<=.5) report('playing');
    else if (!state.playing) report('ready');
  }
  if (watching) report(!shareConnected || !sharedVideo.srcObject ? 'loading' :
    sharedVideo.paused ? 'blocked' : state.playing && sharedVideo.readyState >= 2 ? 'playing' : 'ready');
  const catchingUp = playbackReady && state.playing && Math.abs(target-video.currentTime)>.5;
  const status=!navigator.onLine?'等待网络':offline?'重新连接':watching ?
    (!shareConnected ? '连接共享中' : !state.playing ? '房主已暂停' : '观看共享') :
    away?'已暂离':present==='error'?'片源异常':present==='blocked'?'点一下跟上进度':preparing || sourceLoading?'正在加载片源':
    recovery || video.seeking?'正在缓冲':catchingUp?'正在跟上进度':
    present==='playing'&&!video.paused&&Math.abs(target-video.currentTime)<=.5 ? '播放已同步':prepared?'已准备':'等待准备';
  $('syncLabel').textContent=status;
  $('syncLabel').dataset.ready = status === '播放已同步' || status === '观看共享';
  const position = $('seekBar');
  const controller = canControl() && currentDevice && !offline;
  const intent = controller ? playbackIntent(clock) : state;
  renderRate(intent.rate,controller);
  const seconds = drag ? position.value * mediaChoice.duration / 1000000 : intent.seek ?? target;
  if (!drag) position.value = Math.round(seconds * 1000000 / mediaChoice.duration);
  position.style.setProperty('--pct', position.value / 10 + '%');
  $('timecode').textContent = formatTime(seconds) + ' / ' + formatTime(mediaChoice.duration/1000);
  position.disabled = !sourceURL || !!watching || !currentDevice || !canControl();
  const ownURL = room.identity.role === 'owner' && mediaChoice.kind === 'url';
  const shareButton = $('shareButton');
  show(shareButton,currentDevice && (ownURL || !!share.shareId));
  shareButton.disabled = offline || preparing;
  shareButton.textContent = share.publishing ? '停止共享' : ownURL ? '共享画面' : watching ? '返回直连' : '观看共享';
  if (lastPlaybackError && !watching) {
    const detail = lastPlaybackError + (share.shareId && !ownURL ? ' 房主已开启共享，点击「观看共享」。' : '');
    if ($('mediaDetails').textContent !== detail) $('mediaDetails').textContent = detail;
  }
  show(video,!watching);
  show(sharedVideo,!!watching);
  show($('videoPoster'),(watching ? sharedVideo : video).readyState<2);
  if (watching) {
    const canStart = shareConnected && !!sharedVideo.srcObject && !offline;
    const needsPlay = canStart && sharedVideo.paused;
    const needsSound = canStart && sharedVideo.muted;
    show($('bigPlay'),needsPlay);
    $('bigPlay').disabled = !canStart;
    $('bigPlay').setAttribute('aria-label','播放共享');
    if ($('playPause').getAttribute('aria-label') !== '播放共享') {
      $('playPause').replaceChildren(icon('play'));
      $('playPause').setAttribute('aria-label','播放共享');
    }
    $('playPause').disabled = !needsPlay;
    show($('readyButton'),needsPlay || needsSound);
    $('readyButton').disabled = !canStart;
    $('readyButton').classList.add('primary');
    $('readyButton').textContent = needsPlay ? '播放共享' : '开启声音';
    return;
  }
  const active = prepared && armed && !away && currentDevice;
  const paused = !state.playing || !active;
  const label = paused ? '播放' : '暂停';
  if ($('playPause').getAttribute('aria-label') !== label) {
    $('playPause').replaceChildren(icon(paused ? 'play' : 'pause'));
    $('playPause').setAttribute('aria-label',label);
  }
  $('playPause').disabled = !sourceURL || (!canControl() && active) || offline || preparing || !!sourceLoading;
  show($('bigPlay'),!!sourceURL && (!active || (paused && canControl())));
  $('bigPlay').disabled = offline || preparing || !!sourceLoading;
  let ready = active ? '暂离' : '准备播放';
  if (!navigator.onLine) ready = '等待网络';
  else if (offline) ready = '连接中…';
  else if (!currentDevice) ready = '在此观看';
  else if (preparing || sourceLoading) ready = '准备中…';
  else if (away) ready = '回到同步';
  else if (present === 'error') ready = '重新加载';
  else if (state.playing && !active) ready = '跟上进度';
  $('readyButton').disabled = !navigator.onLine || offline || preparing || !!sourceLoading;
  show($('readyButton'),!!sourceURL);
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
