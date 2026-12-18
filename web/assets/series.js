import { button, field, node, notice, show } from './ui.js?v=16';
import { uploadID } from './upload.js?v=16';

// Keep query strings intact. A title may precede the link in a pasted spreadsheet or playlist.
function parseLines(raw, start) {
  let number = start;
  let manifestTitle = '';
  const lines = raw.trim().split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const entries = [];
  for (const line of lines) {
    if (/^#EXTM3U/i.test(line) || /^#EXT-X-/i.test(line)) continue;
    if (/^#EXTINF/i.test(line)) {
      manifestTitle = line.slice(line.lastIndexOf(',')+1).replace(/<[^>]*>/g,'').trim();
      continue;
    }
    if (line.startsWith('#') && !/https?:\/\//i.test(line)) continue;
    const index = line.search(/https?:\/\//i);
    const title = index<0 ? '' : line.slice(0,index).trim().replace(/[\s$|,，:：-]+$/,'');
    const url = index<0 ? line : line.slice(index);
    const match = title.match(/^(?:第\s*(\d+)\s*[集期话]|(?:S\d+)?EP?\s*(\d+)|(\d{1,4})(?=\s|[.、-]|$))\s*[.、:：-]?\s*/i);
    if (match) number = Number(match[1] || match[2] || match[3]);
    const episode = number++;
    entries.push({episode, title:title.slice(match?.[0].length || 0) || manifestTitle, url});
    manifestTitle = '';
  }
  return entries;
}

export function seriesForm(root, options) {
  const { signal, owner, hasCurrent, existing, submit, validateLink, probeEpisode, formatTime } = options;
  const fields = node('div','','series-fields');
  const seriesField = field('合集名称','series','text',{maxLength:80,placeholder:'剧名或节目名 · 第 1 季'});
  const firstField = field('起始集数','start','number',{min:1,max:9999,value:1});
  const series = seriesField.querySelector('input');
  const first = firstField.querySelector('input');
  const picker = node('select','','series-picker');
  picker.setAttribute('aria-label','选择已有合集');
  const latest = new Map();
  function refresh() {
    const previous = picker.value;
    latest.clear();
    for (const item of existing()) {
      if (!item.series || (item.status!=='accepted' && item.status!=='pending')) continue;
      latest.set(item.series,Math.max(latest.get(item.series) || 0,item.episode));
    }
    picker.replaceChildren(new Option('新建合集',''));
    for (const [title,last] of latest) {
      picker.append(new Option('续更 · '+title+'（已有至第 '+last+' 集）',title));
    }
    if (latest.has(previous)) picker.value = previous;
    show(picker,latest.size>0 && !series.disabled);
  }
  picker.onchange = () => {
    series.readOnly = !!picker.value;
    series.value = picker.value;
    first.value = Math.min(9999,(latest.get(picker.value) || 0)+1);
    if (!picker.value) series.focus();
  };
  fields.append(seriesField,firstField);
  const editor = node('div','','batch-editor');
  const header = node('div','','row');
  const count = node('span','','grow');
  const raw = node('textarea');
  raw.setAttribute('aria-label','批量视频直链');
  raw.spellcheck = false;
  raw.placeholder = '第1集 初遇  https://…/01.mp4\n第2集 约定  https://…/02.m3u8\nhttps://…/03.mp4';
  const reverse = button('倒序排列',() => {
    raw.value = raw.value.trim().split(/\r?\n/).reverse().join('\n');
    updateCount();
  },'text-action','swap');
  function updateCount() {
    const total = raw.value.split(/\r?\n/).filter(line=>line.trim()).length;
    count.textContent = total ? total+' 行 / 100' : '视频链接';
    reverse.disabled = total<2;
    show(clear,total>0);
  }
  const clear = button('清空',()=>{raw.value=''; updateCount(); raw.focus();},'text-action');
  header.append(count,reverse,clear);
  raw.oninput = updateCount;
  updateCount();
  const check = button('检测剧集',prepare,'button primary','play');
  editor.append(header,raw,node('p','每行一条 HTTPS 直链，可在链接前写集号和标题。只贴链接会从起始集数依次编号。','hint'),check);
  const review = node('div','','batch-review');
  const toolbar = node('div','','row');
  const summary = node('b','','grow');
  summary.setAttribute('role','status');
  const edit = button('返回编辑',() => {
    stop();
    show(editor,true);
    show(review,false);
    series.disabled = first.disabled = false;
    refresh();
    root.querySelector('.notice')?.remove();
  },'text-action','back');
  toolbar.append(summary,edit);
  const list = node('div','','batch-list');
  const controls = node('div','','batch-footer');
  const send = button('',confirm,'button primary');
  const retry = button('重试失败项',run,'button compact','refresh');
  const cancel = button('停止检测',stop,'button compact');
  const select = node('label','','row toggle');
  const selectFirst = node('input');
  selectFirst.type = 'checkbox';
  selectFirst.checked = true;
  select.append(selectFirst,document.createTextNode('导入后选中首集'));
  show(select,owner && !hasCurrent);
  controls.append(cancel,retry,send);
  review.append(toolbar,list,select,controls);
  root.append(picker,fields,editor,review);
  show(review,false);
  const cache = new Map();
  let rows = [], controller, requestId, saving = false;
  signal.addEventListener('abort',stop);
  function stop() {
    controller?.abort();
    controller = undefined;
    for (const row of rows) {
      if (row.status==='checking') status(row,'waiting','待检测');
    }
    update();
  }
  function update() {
    const passed = rows.filter(row=>row.duration && row.include.checked);
    const done = rows.filter(row=>row.duration).length;
    const failed = rows.filter(row=>row.status==='error').length;
    summary.textContent = controller ? '检测中 · '+(done+failed)+' / '+rows.length :
      '通过 '+done+' / '+rows.length+(failed ? ' · 异常 '+failed : '');
    show(cancel,!!controller);
    show(retry,!controller && rows.some(row=>!row.duration && !row.invalid));
    retry.textContent = rows.some(row=>row.status==='waiting') ? '继续检测' : '重试失败项';
    send.disabled = saving || !!controller || !passed.length;
    edit.disabled = retry.disabled = saving;
    send.textContent = saving ? '正在提交…' : (owner?'导入 ':'提交 ')+passed.length+' 集';
  }
  function status(row, state, text) {
    row.status = state;
    row.element.dataset.state = state;
    row.message.textContent = text;
    row.include.disabled = state!=='ready';
    row.include.checked = state==='ready';
  }
  function prepare() {
    root.querySelector('.notice')?.remove();
    if (!series.value.trim()) {
      series.focus();
      notice(root,'填写合集名称后，就可以按剧名选集。',true);
      return;
    }
    if (!first.reportValidity()) return;
    const entries = parseLines(raw.value,first.valueAsNumber);
    if (!entries.length || entries.length>100) return notice(root,'每批可导入 1 至 100 集。',true);
    const known = existing().filter(item=>item.series===series.value.trim() &&
      (item.status==='accepted' || (item.status==='pending' && item.author===options.author)));
    const numbers = new Set(known.map(item=>item.episode));
    const links = new Set(known.map(item=>item.url).filter(Boolean));
    requestId = uploadID();
    list.replaceChildren();
    rows = entries.map(({episode,title,url},i) => {
      const element = node('label','','batch-row');
      const include = node('input');
      include.type = 'checkbox';
      include.setAttribute('aria-label','导入第 '+episode+' 集');
      include.onchange = update;
      const caption = node('div','','grow');
      const message = node('small');
      const row = {episode,url,title:title || '第 '+episode+' 集',element,include,message};
      const number = node('span',String(episode).padStart(2,'0'),'episode-number');
      caption.append(node('b',title || '第 '+episode+' 集'),message);
      element.append(number,caption,include);
      list.append(element);
      try {
        if (!/^https:\/\/\S+$/i.test(url) || /\shttps?:\/\//i.test(url)) throw new Error('请每行填写一条 HTTPS 直链');
        row.url = validateLink(url);
        if (episode<1 || episode>9999 || title.length>120) throw new Error('集号或标题超出范围');
        if (numbers.has(episode)) throw new Error('集号重复');
        if (links.has(row.url)) throw new Error('链接重复');
        links.add(row.url);
        numbers.add(episode);
        status(row,'waiting','待检测');
      } catch (error) {
        row.invalid = true;
        status(row,'error','第 '+(i+1)+' 行 · '+error.message);
      }
      return row;
    });
    series.disabled = first.disabled = true;
    show(picker,false);
    show(editor,false);
    show(review,true);
    list.scrollTop = 0;
    run();
  }
  async function run() {
    if (controller || saving || signal.aborted) return;
    const task = new AbortController();
    controller = task;
    const queue = rows.filter(row=>!row.duration && !row.invalid);
    for (const row of queue) status(row,'waiting','待检测');
    update();
    async function worker() {
      while (queue.length && !task.signal.aborted) {
        const row = queue.shift();
        status(row,'checking','正在检查画面和跳转…');
        try {
          const duration = cache.get(row.url) || await probeEpisode(row.url,task.signal);
          if (task.signal.aborted) return;
          cache.set(row.url,duration);
          row.duration = duration;
          status(row,'ready',formatTime(duration/1000)+' · '+new URL(row.url).hostname);
        } catch (error) {
          if (task.signal.aborted) return;
          status(row,'error',error.message);
        }
        update();
      }
    }
    await Promise.all([worker(),worker()]);
    if (controller===task) {
      controller = undefined;
      update();
    }
  }
  async function confirm() {
    const episodes = rows.filter(row=>row.duration && row.include.checked)
      .map(({episode,title,url,duration})=>({episode,title,url,duration}));
    if (saving || controller || !episodes.length) return;
    saving = true;
    root.inert = true;
    root.closest('dialog').querySelector('.modes').inert = true;
    update();
    try {
      await submit({series:series.value.trim(),episodes,requestId,selectIfEmpty:owner && !hasCurrent && selectFirst.checked},signal);
    } catch (error) {
      if (!signal.aborted) notice(root,error.message,true);
    } finally {
      saving = false;
      root.inert = false;
      if (!signal.aborted) {
        root.closest('dialog').querySelector('.modes').inert = false;
        update();
      }
    }
  }
  return {stop,refresh,paste(text) {
    if (!review.hidden) edit.click();
    raw.value = text;
    updateCount();
    if (series.readOnly) raw.focus();
    else series.focus();
  }};
}
