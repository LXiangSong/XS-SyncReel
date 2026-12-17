'use strict';
importScripts('/assets/hash-wasm-sha256.js');
self.onmessage = async ({data:file}) => {
  try {
    const hash=await hashwasm.createSHA256();
    const chunkSize=4*1024*1024;
    let nextReport=0;
    for (let start=0;start<file.size;start+=chunkSize) {
      const end=Math.min(file.size,start+chunkSize);
      hash.update(new Uint8Array(await file.slice(start,end).arrayBuffer()));
      const progress=Math.floor(end*100/file.size);
      if (progress>=nextReport) {
        self.postMessage({progress});
        nextReport=progress+2;
      }
    }
    self.postMessage({hash:hash.digest('hex')});
  } catch {
    self.postMessage({error:'无法读取文件或计算 SHA-256'});
  }
};
