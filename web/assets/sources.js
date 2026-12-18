import { action, api, bindForm, button, field, modal, node, notice, show } from './ui.js?v=16';
import { maxFileSize, uploadID, uploadVideo } from './upload.js?v=16';
import { seriesForm } from './series.js?v=16';

const hlsPlayers = new WeakMap();
let hlsLibrary;

function loadHlsLibrary() {
  hlsLibrary ??= new Promise((resolve,reject) => {
    const script = node('script');
    script.src = '/assets/vendor/hls.min.js?v=175';
    script.onload = () => resolve(window.Hls);
    script.onerror = () => {
      script.remove();
      hlsLibrary = undefined;
      reject(new Error('视频组件加载失败，请重新加载。'));
    };
    document.head.append(script);
  });
  return hlsLibrary;
}

const requestStages = [
  [/manifest/i,'主播放清单'],
  [/level|playlist|track/i,'子播放清单'],
  [/key/i,'解密密钥'],
  [/frag/i,'视频分段'],
];

function requestStage(detail='') {
  return requestStages.find(([pattern])=>pattern.test(detail))?.[1] || '视频资源';
}

function loadPolicy(firstByte=20000, load=45000) {
  const retry = {
    maxNumRetry:2,
    retryDelayMs:1000,
    maxRetryDelayMs:5000,
    shouldRetry:(config,count,isTimeout,response) => {
      // hls.js uses this return value in place of its own retry limit.
      if (count >= config.maxNumRetry) return false;
      const status = response?.code;
      return isTimeout || status===0 || status===408 || status===429 || status>=500;
    },
  };
  return {default:{
    maxTimeToFirstByteMs:firstByte,
    maxLoadTimeMs:load,
    timeoutRetry:retry,
    errorRetry:retry,
  }};
}

export function describeStreamError({status=0,type='',detail='',host=''}) {
  const stage=requestStage(detail);
  const source=host ? `（${host}）` : '';
  if (status === 401 || status === 403) {
    return `${stage}${source}拒绝访问（HTTP ${status}）。请房主更换片源，或在能播放的设备上开启共享。`;
  }
  if (/timeout/i.test(detail) || status===408 || status===504) {
    return `${stage}${source}加载超时。请在网络稳定后重新加载。`;
  }
  if (status>=400) {
    return `${stage}${source}请求失败（HTTP ${status}）。请稍后重试或更换片源。`;
  }
  if (type === 'networkError') {
    return `${stage}${source}连接失败。请检查网络和片源的跨域访问设置。`;
  }
  if (type === 'mediaError') {
    return '当前设备无法解码这路视频，请尝试 H.264/AAC MP4 或兼容的 HLS 视频源。';
  }
  return `${stage}${source}加载失败。请房主重新检测直链，并确认它允许房间成员访问。`;
}

export function describeMediaError(element) {
  const code=element.error?.code;
  if (code === 2) return '视频源网络请求失败。浏览器没有提供 HTTP 状态，可能是网络中断、跨域限制或源站拒绝访问。';
  if (code === 3) return '当前设备无法解码这路视频，请尝试 H.264/AAC MP4 或兼容的 HLS 视频源。';
  if (code === 4) return '浏览器无法读取视频，请检查链接访问权限和视频格式。';
  return '无法读取或解码此视频，请检查片源链接和格式。';
}

function stopHls(element) {
  const state = hlsPlayers.get(element);
  hlsPlayers.delete(element);
  state?.player?.destroy();
}

export function loadMediaSource(element, url, startPosition=0) {
  stopHls(element);
  const path = new URL(url,location.href).pathname;
  const hls = /\.m3u8$/i.test(path);
  const nativeHls = hls && element.canPlayType('application/vnd.apple.mpegurl');
  const native = () => {
    element.src = url;
    element.load();
  };
  if (!hls || (nativeHls && !window.MediaSource && !window.ManagedMediaSource)) return native();

  const state = {};
  hlsPlayers.set(element,state);
  const attach = Hls => {
    if (hlsPlayers.get(element) !== state) return;
    if (Hls?.isSupported()) return attachHls(element,url,startPosition,state,Hls);
    hlsPlayers.delete(element);
    if (nativeHls) return native();
    throw new Error('此设备的浏览器不支持 HLS 视频，请换用 MP4 片源。');
  };
  if (window.Hls) return attach(window.Hls);
  return loadHlsLibrary().then(attach,error => {
    if (!nativeHls) throw error;
    attach();
  });
}

function attachHls(element, url, startPosition, state, Hls) {
  const preview = element.controls;
  const player = new Hls({
    startPosition,
    startLevel:0,
    capLevelToPlayerSize:true,
    maxBufferLength:preview ? 10 : 30,
    maxMaxBufferLength:preview ? 10 : 60,
    backBufferLength:preview ? 10 : 90,
    manifestLoadPolicy:loadPolicy(),
    playlistLoadPolicy:loadPolicy(),
    fragLoadPolicy:loadPolicy(25000,90000),
    keyLoadPolicy:loadPolicy(),
    xhrSetup(xhr) {
      xhr.addEventListener('progress',() => {
        if (hlsPlayers.get(element)===state) element.dispatchEvent(new Event('hlsprogress'));
      });
    },
  });
  state.player = player;
  let recoveryAttempts = 0;
  let failed = false;
  player.on(Hls.Events.ERROR,(_event,error) => {
    if (failed || hlsPlayers.get(element) !== state) return;
    const status = Number(error.response?.code || error.networkDetails?.status || 0);
    const denied = status===401 || status===403;
    if (!error.fatal && (!denied || error.frag?.type==='subtitle' || /subtitle/i.test(error.details))) return;
    if (error.type === Hls.ErrorTypes.MEDIA_ERROR && element.error?.code === 3 && recoveryAttempts < 1) {
      recoveryAttempts++;
      player.recoverMediaError();
      return;
    }
    failed=true;
    const failedURL=error.response?.url || error.networkDetails?.responseURL || error.url || error.frag?.url;
    let host=new URL(url).hostname;
    if (failedURL) {
      try { host=new URL(failedURL,url).hostname; } catch { /* Malformed playlist URI. */ }
    }
    // The stream controller can reschedule a denied fragment even after the loader stops retrying.
    player.stopLoad();
    element.dispatchEvent(new CustomEvent('hlsfatal',{detail:{status,type:error.type,detail:error.details,host}}));
  });
  player.loadSource(url);
  player.attachMedia(element);
}

export function usesHlsJS(element) {
  return hlsPlayers.has(element);
}

export function releaseMediaSource(element) {
  stopHls(element);
}

const loadingStages={loadedmetadata:'视频信息',loadeddata:'首帧',seeked:'进度跳转',playing:'首帧'};

export function waitMedia(element, event, signal) {
  return new Promise((resolve,reject)=>{
    if (signal?.aborted) { reject(signal.reason); return; }
    const listeners=new AbortController();
    const options={signal:listeners.signal};
    const timedOut=()=>finish(new Error(loadingStages[event]+'加载超时，请检查网络后重新加载。'));
    const deadline=setTimeout(timedOut,150000);
    let idle;
    function progress() {
      clearTimeout(idle);
      idle=setTimeout(timedOut,90000);
    }
    function finish(error) {
      if (listeners.signal.aborted) return;
      listeners.abort();
      clearTimeout(idle);
      clearTimeout(deadline);
      if (error) reject(error); else resolve();
    }
    const success=()=>finish();
    for (const name of ['progress','hlsprogress','loadedmetadata','loadeddata','canplay']) {
      element.addEventListener(name,progress,options);
    }
    signal?.addEventListener('abort',()=>finish(signal.reason),options);
    element.addEventListener('hlsfatal',e=>finish(new Error(describeStreamError(e.detail))),options);
    element.addEventListener('error',()=>{
      if (element.error && !hlsPlayers.has(element)) finish(new Error(describeMediaError(element)));
    },options);
    progress();
    if (event==='playing') {
      // Keep play() in the tap handler and preserve the browser's NotAllowedError.
      try { element.play().then(success,finish); } catch (error) { finish(error); }
    } else element.addEventListener(event,success,options);
  });
}

// Mobile players may resolve play() before reporting frame dimensions or a final duration.
export function waitVideoInfo(element, signal, expectedSeconds) {
  return new Promise((resolve,reject) => {
    if (signal.aborted) { reject(signal.reason); return; }
    const listeners = new AbortController();
    const options = {signal:listeners.signal};
    let frameId, framePresented = false;
    const deadline = setTimeout(() => check(true),8000);
    const poll = setInterval(() => check(false),250);
    function finish(error, duration) {
      if (listeners.signal.aborted) return;
      listeners.abort();
      clearTimeout(deadline);
      clearInterval(poll);
      if (frameId !== undefined) element.cancelVideoFrameCallback?.(frameId);
      if (error) reject(error); else resolve(duration);
    }
    function check(expired) {
      const playlist = hlsPlayers.get(element)?.player?.latestLevelDetails;
      if (playlist?.live) {
        finish(new Error('仅支持有明确片长的点播视频。'));
        return;
      }
      // Use the complete VOD timeline even if the decoder reports just the buffered part.
      const duration = playlist?.totalduration ?? element.duration;
      const hasFrame = framePresented || (element.videoWidth > 0 && element.videoHeight > 0);
      if (!hasFrame || element.readyState < 2) {
        if (expired) finish(new Error('设备暂未解码出视频画面，请重新加载或更换浏览器。'));
        return;
      }
      if (!Number.isFinite(duration) || duration < 1) {
        if (expired) finish(new Error('暂时无法读取完整片长，请确认是点播视频后重新加载。'));
        return;
      }
      const tolerance = Math.max(1,duration * .01);
      if (expectedSeconds !== undefined && Math.abs(duration - expectedSeconds) > tolerance) {
        if (expired || playlist) {
          finish(new Error('视频片长与房间不符（本机 ' + Math.round(duration) + ' 秒，房间 ' + Math.round(expectedSeconds) + ' 秒），请核对影片版本。'));
        }
        return;
      }
      finish(null,duration);
    }
    signal.addEventListener('abort',() => finish(signal.reason),options);
    element.addEventListener('hlsfatal',event => finish(new Error(describeStreamError(event.detail))),options);
    element.addEventListener('error',() => {
      if (element.error && !hlsPlayers.has(element)) finish(new Error(describeMediaError(element)));
    },options);
    for (const event of ['loadedmetadata','loadeddata','durationchange','resize','canplay']) {
      element.addEventListener(event,() => check(false),options);
    }
    check(false);
    if (!listeners.signal.aborted && element.requestVideoFrameCallback) {
      frameId = element.requestVideoFrameCallback((_,frame) => {
        framePresented = frame.width > 0 && frame.height > 0;
        check(false);
      });
    }
  });
}

function validateLink(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error('请输入完整的 HTTPS 视频直链'); }
  if (raw.length>4096 || /[\\\r\n\t]/.test(raw) || parsed.href.length>4096 ||
    parsed.protocol!=='https:' || parsed.username || parsed.password ||
    !parsed.hostname.includes('.') || /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(parsed.hostname) ||
    /(?:^|\.)(localhost|local|internal)\.?$/i.test(parsed.hostname) ||
    /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|\[)/i.test(parsed.hostname)) {
    throw new Error('只接受公开 HTTPS 视频直链');
  }
  return parsed.href;
}
async function testSource(element, signal) {
  if (element.readyState<2) await waitMedia(element,'loadeddata',signal);
  const duration = await waitVideoInfo(element,signal);
  const target=Math.min(90,duration*.6);
  const next=waitMedia(element,'seeked',signal);
  element.currentTime=target;
  await next;
  if (Math.abs(element.currentTime-target)>1) throw new Error('此片源无法准确跳转');
  return Math.round(duration*1000);
}

function previewPlayer() {
  const preview = node('video','','preview-video');
  preview.playsInline = true;
  preview.controls = true;
  return preview;
}

function release(preview) {
  preview.pause();
  releaseMediaSource(preview);
  if (preview.src.startsWith('blob:')) URL.revokeObjectURL(preview.src);
  preview.removeAttribute('src');
  preview.load();
}

async function probeEpisode(url, signal) {
  const preview = previewPlayer();
  preview.muted = true;
  preview.preload = 'auto';
  try {
    await loadMediaSource(preview,url);
    signal.throwIfAborted();
    if (preview.error) throw new Error(describeMediaError(preview));
    const duration = await testSource(preview,signal);
    if (duration>86400000) throw new Error('片长超过 24 小时');
    return duration;
  } finally {
    release(preview);
  }
}

export async function reviewPreview(media, url, decisions) {
  const preview = previewPlayer();
  const controls = node('div','','row source-actions');
  const signal = modal(media.title,media.kind === 'local' ? '房间上传' : new URL(url).hostname,preview,controls);
  decisions(controls,signal);
  signal.addEventListener('abort',() => release(preview));
  preview.addEventListener('hlsfatal',event => {
    if (!signal.aborted) notice(preview.parentElement,describeStreamError(event.detail),true);
  });
  preview.onerror = () => {
    if (!signal.aborted && !hlsPlayers.has(preview)) notice(preview.parentElement,describeMediaError(preview),true);
  };
  try {
    await loadMediaSource(preview,url);
  } catch(error) {
    if (!signal.aborted) notice(preview.parentElement,error.message,true);
  }
}

export function formatTime(seconds) {
  const total = Math.max(0,Math.floor(seconds || 0));
  const pair = value => String(value).padStart(2,'0');
  const hours = total >= 3600 ? pair(Math.floor(total/3600)) + ':' : '';
  return hours + pair(Math.floor(total/60)%60) + ':' + pair(total%60);
}

export function propose({owner,hasCurrent,initialMode,sourcePath,uploadPath,series}, submit) {
  const tabs = node('div','','modes');
  const form = node('form');
  const batch = node('div','','series-import');
  const signal = modal(owner ? '添加片源' : '提交片源','',tabs,form,batch);
  const importer = seriesForm(batch, { ...series, owner, hasCurrent, signal, validateLink, probeEpisode, formatTime });
  const preview = previewPlayer();
  signal.addEventListener('abort', () => {
    release(preview);
    discardTransfer();
  });
  let attempt;
  let file;
  let metadata;
  let transfer;
  const fileInput = node('input');
  fileInput.type = 'file';
  fileInput.accept = 'video/mp4,video/webm,.mp4,.mov,.webm,.m4v';
  fileInput.hidden = true;
  const link = field('HTTPS 视频直链','url','url',{maxLength:4096,placeholder:'https://…/movie.mp4 或 video.m3u8'});
  const choose = button('选择本地视频', () => fileInput.click(), 'button file-select','folder');
  const title = field('影片名称','title','text',{maxLength:120,placeholder:'输入影片名称'});
  const result = node('div');
  const hint = node('p','','hint');
  const summary = node('div','','row source-summary');
  const uploadBox = node('div','','upload-status');
  const progress = node('progress');
  progress.max = 100;
  progress.setAttribute('aria-label','视频上传进度');
  const uploadStatus = node('p','','hint');
  uploadStatus.setAttribute('role','status');
  const cancelUpload = button('取消上传',() => changeMode('local'),'text-action');
  uploadBox.append(progress,uploadStatus,cancelUpload);
  const switchOption = node('label','','row toggle');
  const switchNow = node('input');
  switchNow.type = 'checkbox';
  switchOption.append(switchNow,document.createTextNode('立即切换全房间片源'));
  const cancelCheck = button('取消检测',invalidate,'text-action');
  const check = action('检测并预览',async () => {
    const input = link.querySelector('input');
    const url = validateLink(input.value.trim());
    await verify(url);
  }, 'button','play');
  const urlTab = button('视频直链', () => changeMode('url'), '', 'link');
  const batchTab = button('批量导入', () => changeMode('batch'), '', 'list');
  const localTab = button('本地文件', () => changeMode('local'), '', 'folder');
  tabs.append(urlTab,batchTab,localTab);
  form.append(hint,link,check,choose,fileInput,result,cancelCheck,summary,preview,title,switchOption,uploadBox);
  const label = hasCurrent ? '加入片单' : '确认并切换片源';
  const send = bindForm(form,owner ? label : '提交给房主', async data => {
    if (!metadata || !data.title.trim()) throw new Error('请先完成检测并填写影片名称');
    const payload = {...metadata,title:data.title.trim()};
    const switchSource = !hasCurrent || switchNow.checked;
    if (!file) {
      await submit(await api(sourcePath,'POST',payload),signal,switchSource);
      return;
    }
    const task = transfer ??= {path:uploadPath(uploadID())};
    task.controller = new AbortController();
    show(uploadBox,true);
    show(summary,false);
    uploadStatus.textContent = '正在连接上传服务…';
    try {
      const media = await uploadVideo(task.path,file,payload,task.controller.signal,(percent,retry) => {
        progress.value = percent;
        uploadStatus.textContent = retry ? '连接中断，正在重试 · ' + percent + '%' :
          percent === 100 ? '正在保存视频…' : '正在上传 · ' + percent + '%';
      });
      transfer = undefined;
      show(uploadBox,false);
      await submit(media,signal,switchSource,file);
    } catch (error) {
      if (!task.controller.signal.aborted) {
        if (error.status === 415) {
          discardTransfer();
          show(uploadBox,false);
          show(summary,true);
        } else uploadStatus.textContent = '再次确认可从已上传的位置继续。';
        throw error;
      }
    }
  });

  function discardTransfer() {
    if (!transfer) return;
    const task = transfer;
    transfer = undefined;
    task.controller?.abort();
    api(task.path,'DELETE',undefined,{keepalive:true}).catch(() => {});
  }
  function invalidate() {
    attempt?.abort();
    discardTransfer();
    release(preview);
    metadata = null;
    result.replaceChildren();
    form.querySelector('.notice')?.remove();
    show(summary,false);
    show(switchOption,false);
    show(cancelCheck,false);
    show(preview,false);
    show(result,false);
    show(uploadBox,false);
    show(title,false);
    show(send,false);
    title.querySelector('input').disabled = true;
    check.disabled = false;
    choose.disabled = false;
  }
  function changeMode(mode) {
    invalidate();
    const local = mode === 'local';
    const multiple = mode === 'batch';
    if (!multiple) importer.stop();
    else importer.refresh();
    show(form,!multiple);
    show(batch,multiple);
    file = undefined;
    switchNow.checked = false;
    show(tabs,true);
    show(hint,true);
    choose.textContent = '选择本地视频';
    title.querySelector('input').value = '';
    show(choose,local);
    show(link,!local);
    show(check,!local);
    link.querySelector('input').disabled = local;
    urlTab.setAttribute('aria-pressed',mode === 'url');
    batchTab.setAttribute('aria-pressed',multiple);
    localTab.setAttribute('aria-pressed',local);
    hint.textContent = local
      ? '上传一次，房内观众就能直接播放。支持可在浏览器播放的 MP4、WebM，单个文件最多 4 GiB。'
      : '粘贴多行链接可批量导入。支持 MP4、HLS 点播和网盘文件直链，播放地址会对观众可见。';
  }
  async function verify(url) {
    invalidate();
    check.disabled = true;
    choose.disabled = true;
    show(cancelCheck,true);
    attempt = new AbortController();
    const controller = attempt;
    const cancel = () => controller.abort();
    signal.addEventListener('abort',cancel,{once:true});
    show(result,true);
    notice(result,'正在检查视频画面和进度跳转…');
    try {
      preview.preload = 'auto';
      if (file) {
        preview.src = URL.createObjectURL(file);
        preview.load();
      } else await loadMediaSource(preview,url);
      const duration = await testSource(preview, controller.signal);
      if (file) {
        metadata = {bytes:file.size,duration};
      } else {
        metadata = {kind:'url',url,duration};
      }
      if (controller.signal.aborted) return;
      const name = title.querySelector('input');
      name.disabled = false;
      name.value = file ? file.name.replace(/\.[^.]+$/,'').slice(0,120) : '';
      preview.currentTime = 0;
      const mode = file ? 'local' : 'url';
      const source = file ? '本地文件' : new URL(url).hostname;
      summary.replaceChildren(node('span',source,'grow'),node('time',formatTime(duration/1000)),
        button('重选',() => changeMode(mode),'text-action','refresh'));
      for (const item of [tabs,hint,link,check,choose,result]) show(item,false);
      show(summary,true);
      show(switchOption,owner && hasCurrent);
      show(preview,true);
      show(send,true);
      show(title,true);
      if (matchMedia('(pointer:fine)').matches) name.focus();
    } catch (error) {
      if (!controller.signal.aborted) {
        release(preview);
        notice(result,error.message,true);
      }
    } finally {
      signal.removeEventListener('abort',cancel);
      if (controller === attempt) {
        check.disabled = false;
        choose.disabled = false;
        show(cancelCheck,false);
      }
    }
  }
  link.querySelector('input').oninput = invalidate;
  link.querySelector('input').onpaste = event => {
    const text = event.clipboardData?.getData('text')?.trim();
    if (!text || !/[\r\n]/.test(text)) return;
    event.preventDefault();
    changeMode('batch');
    importer.paste(text);
  };
  link.querySelector('input').onkeydown = event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      check.click();
    }
  };
  fileInput.onchange = () => {
    if (!fileInput.files.length) return;
    file = fileInput.files[0];
    fileInput.value = '';
    choose.textContent = file.name;
    if (!file.size || file.size > maxFileSize) {
      invalidate();
      show(result,true);
      notice(result,'请选择不超过 4 GiB 的视频文件。',true);
      return;
    }
    verify();
  };
  changeMode(initialMode);
}
