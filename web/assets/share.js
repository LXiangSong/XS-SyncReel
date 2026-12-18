const iceServers = [{urls:'stun:stun.cloudflare.com:3478'}];

function newID() {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)),byte => byte.toString(16).padStart(2,'0')).join('');
}

function createPeer(failed, sendCandidate) {
  const pc = new RTCPeerConnection({iceServers});
  const outgoing = [], incoming = [];
  let announced = false;
  let deadline = setTimeout(failed,20000);
  pc.onicecandidate = ({candidate}) => {
    if (!candidate) return;
    const payload = JSON.stringify(candidate);
    if (announced) sendCandidate(payload);
    else outgoing.push(payload);
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') clearTimeout(deadline);
    if (pc.connectionState === 'disconnected') {
      clearTimeout(deadline);
      deadline = setTimeout(failed,7000);
    }
    if (pc.connectionState === 'failed') failed();
  };
  return {
    pc,
    announce(send) {
      const sdp = pc.localDescription?.sdp;
      if (!sdp || !send(sdp)) return false;
      announced = true;
      outgoing.splice(0).forEach(sendCandidate);
      return true;
    },
    async accept(description) {
      await pc.setRemoteDescription(description);
      for (const candidate of incoming.splice(0)) {
        await pc.addIceCandidate(candidate).catch(() => {});
      }
    },
    candidate(payload) {
      let candidate;
      try { candidate = JSON.parse(payload); } catch { return; }
      if (typeof candidate?.candidate !== 'string') return;
      if (pc.remoteDescription) pc.addIceCandidate(candidate).catch(() => {});
      else if (incoming.length < 32) incoming.push(candidate);
    },
    close() {
      clearTimeout(deadline);
      pc.onconnectionstatechange = null;
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.close();
    },
  };
}

export class PlayerShare {
  constructor(player, viewer, send, onFailure) {
    this.player = player;
    this.viewer = viewer;
    this.send = send;
    this.onFailure = onFailure;
  }

  signal(command, session, peerId, payload) {
    return this.send({type:'share',command,mediaId:session.mediaId,shareId:session.id,peerId,payload});
  }

  update(mediaId, shareId, currentDevice, owner) {
    const published = this.publishing;
    if (published && (!owner || !currentDevice || published.mediaId !== mediaId ||
      this.shareId === published.id && published.id !== shareId)) this.stop(false);
    if (this.watching && (!currentDevice || this.watching.mediaId !== mediaId || this.watching.id !== shareId)) this.leave(false);
    this.mediaId = mediaId;
    this.shareId = shareId;
  }

  reset() {
    this.stop(false);
    this.leave(false);
    this.shareId = undefined;
  }

  start() {
    const player = this.player;
    const capture = player.captureStream || player.mozCaptureStream;
    if (!capture || !window.RTCPeerConnection) throw new Error('此浏览器无法共享播放器，请在电脑 Chrome 或 Edge 中开启。');
    if (player.paused || player.seeking || player.readyState < 2) throw new Error('请等画面开始播放后再开启共享。');
    let stream;
    try { stream = capture.call(player); }
    catch { throw new Error('浏览器无法采集这个片源，请更换可共享的片源。'); }
    const tracks = stream.getTracks();
    if (!tracks.some(track => track.kind === 'video' && track.readyState === 'live')) {
      tracks.forEach(track => track.stop());
      throw new Error('浏览器未能获取视频画面，请更换可共享的片源。');
    }
    const session = {id:newID(),mediaId:this.mediaId,stream,peers:new Map()};
    this.publishing = session;
    stream.getVideoTracks()[0].onended = () => {
      if (this.publishing === session) this.stop();
    };
    if (!this.signal('start',session)) {
      this.stop(false);
      throw new Error('房间正在重连，请稍后开启共享。');
    }
    session.deadline = setTimeout(() => {
      if (this.publishing !== session || this.shareId === session.id) return;
      this.stop();
      this.onFailure('房间未能开启共享，请重试。');
    },5000);
  }

  stop(notify=true) {
    const session = this.publishing;
    if (!session) return;
    this.publishing = undefined;
    clearTimeout(session.deadline);
    if (notify) this.signal('stop',session);
    for (const peer of session.peers.values()) peer.close();
    for (const track of session.stream.getTracks()) track.stop();
  }

  join() {
    if (!window.RTCPeerConnection) throw new Error('此浏览器无法接收共享，请用系统浏览器打开。');
    const session = {id:this.shareId,mediaId:this.mediaId,peerId:newID()};
    session.peer = createPeer(() => this.connectionLost(session),
      payload => this.signal('ice',session,session.peerId,payload));
    this.watching = session;
    const viewer = this.viewer;
    viewer.muted = true;
    viewer.volume = this.player.volume;
    session.peer.pc.ontrack = ({streams}) => {
      if (this.watching !== session || !streams[0] || viewer.srcObject === streams[0]) return;
      viewer.srcObject = streams[0];
      viewer.play().catch(() => {});
    };
    if (!this.signal('join',session,session.peerId)) {
      this.leave(false);
      throw new Error('房间正在重连，请稍后观看共享。');
    }
  }

  leave(notify=true) {
    const session = this.watching;
    if (!session) return;
    this.watching = undefined;
    if (notify) this.signal('leave',session,session.peerId);
    session.peer.close();
    this.viewer.pause();
    this.viewer.srcObject = null;
  }

  connectionLost(session) {
    if (this.watching !== session) return;
    this.leave();
    this.onFailure('未能保持与房主设备的直连，可重新观看共享。',true);
  }

  async offer(session, peerId) {
    const remove = () => {
      session.peers.get(peerId)?.close();
      session.peers.delete(peerId);
      this.signal('leave',session,peerId);
    };
    const peer = createPeer(remove,payload => this.signal('ice',session,peerId,payload));
    session.peers.set(peerId,peer);
    const pc = peer.pc;
    try {
      const scale = Math.max(1,this.player.videoWidth/960,this.player.videoHeight/540);
      for (const track of session.stream.getTracks()) {
        if (track.readyState !== 'live') continue;
        const encoding = track.kind === 'video'
          ? {maxBitrate:900000,maxFramerate:24,scaleResolutionDownBy:scale}
          : {maxBitrate:64000};
        pc.addTransceiver(track,{direction:'sendonly',streams:[session.stream],sendEncodings:[encoding]});
      }
      await pc.setLocalDescription(await pc.createOffer());
      if (this.publishing === session && session.peers.get(peerId) === peer) {
        if (!peer.announce(sdp => this.signal('offer',session,peerId,sdp))) remove();
      }
    } catch {
      if (this.publishing === session && session.peers.get(peerId) === peer) remove();
    }
  }

  async handle({command,shareId,peerId,payload}) {
    const publisher = this.publishing;
    if (publisher?.id === shareId) {
      if (command === 'join' && !publisher.peers.has(peerId)) await this.offer(publisher,peerId);
      const peer = publisher.peers.get(peerId);
      if (!peer) return;
      if (command === 'ice') { peer.candidate(payload); return; }
      if (command === 'answer' && peer.pc.signalingState === 'have-local-offer') {
        try { await peer.accept({type:'answer',sdp:payload}); return; }
        catch { this.signal('leave',publisher,peerId); }
      } else if (command !== 'leave') return;
      peer.close();
      publisher.peers.delete(peerId);
      return;
    }
    const viewer = this.watching;
    if (!viewer || viewer.id !== shareId || viewer.peerId !== peerId) return;
    if (command === 'leave') {
      this.connectionLost(viewer);
      return;
    }
    if (command === 'ice') { viewer.peer.candidate(payload); return; }
    const pc = viewer.peer.pc;
    if (command !== 'offer' || pc.remoteDescription) return;
    try {
      await viewer.peer.accept({type:'offer',sdp:payload});
      await pc.setLocalDescription(await pc.createAnswer());
      if (this.watching === viewer && !viewer.peer.announce(sdp => this.signal('answer',viewer,peerId,sdp))) {
        this.connectionLost(viewer);
      }
    } catch {
      this.connectionLost(viewer);
    }
  }
}
