import { api } from './ui.js?v=16';

const chunkSize = 4 * 1024 * 1024;
export const maxFileSize = 4 * 1024 * 1024 * 1024;

export function uploadID() {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2,'0')).join('');
}

function sendChunk(path, offset, blob, signal, progress) {
  return new Promise((resolve,reject) => {
    signal.throwIfAborted();
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    request.open('PATCH','/api/v1' + path);
    request.setRequestHeader('Upload-Offset',String(offset));
    request.timeout = 185000;
    request.responseType = 'json';
    request.upload.onprogress = event => progress(offset + event.loaded);
    request.onloadend = () => signal.removeEventListener('abort',abort);
    request.onload = () => {
      if (request.status === 200 && request.response) {
        resolve(request.response);
      } else {
        const error = new Error(request.response?.error || '上传暂时失败，请稍后继续。');
        error.status = request.status;
        reject(error);
      }
    };
    request.onerror = request.ontimeout = () => reject(new Error('上传连接中断，请检查网络后继续。'));
    request.onabort = () => reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    request.send(blob);
  });
}

export async function uploadVideo(path, file, metadata, signal, progress) {
  let state;
  let failures = 0;
  let confirmed = 0;
  const report = (bytes, retry = false) => progress(Math.min(100,Math.floor(bytes/file.size*100)),retry);
  while (!signal.aborted) {
    try {
      state ??= await api(path,'PUT',metadata,{signal});
      if (state.media) return state.media;
      const {offset} = state;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error('上传位置异常，请重新选择文件。');
      confirmed = offset;
      report(offset);
      state = await sendChunk(path,offset,file.slice(offset,offset + chunkSize),signal,report);
      if (state.offset > offset || state.media) failures = 0;
    } catch (error) {
      if (signal.aborted || ++failures > 3 || (error.status && ![408,423,500,502,503,504].includes(error.status))) throw error;
      state = undefined;
      report(confirmed,true);
      await new Promise(resolve => setTimeout(resolve,500 * 2 ** failures));
    }
  }
  signal.throwIfAborted();
}
