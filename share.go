package main

import "time"

// The server only pairs active devices. Media flows over the browser connection.
type playerShare struct {
	id, mediaID string
	owner       *socketClient
	viewers     map[string]*socketClient
}

type shareSignal struct {
	Type    string `json:"type"`
	Command string `json:"command"`
	ShareID string `json:"shareId"`
	PeerID  string `json:"peerId"`
	Payload string `json:"payload,omitempty"`
}

func (s *app) detachShare(room *liveRoom, client *socketClient) {
	share := room.share
	if share == nil {
		return
	}
	if client == share.owner {
		room.share = nil
		return
	}
	for peer, viewer := range share.viewers {
		if viewer == client {
			delete(share.viewers, peer)
			s.send(room, share.owner, shareSignal{Type: "share", Command: "leave", ShareID: share.id, PeerID: peer})
			return
		}
	}
}

// Called under s.mu after revalidating the caller's membership. Each join uses
// a new handle so delayed answers cannot reach a replacement connection.
func (s *app) signalShare(room *liveRoom, client *socketClient, input socketRequest) {
	id := client.identity
	if room.active[id.ID] != client || room.media == nil || room.media.Kind != "url" || input.MediaID != room.media.ID {
		return
	}
	share := room.share
	if input.Command == "start" {
		if !id.owner() || share != nil || !validID(input.ShareID) {
			return
		}
		room.share = &playerShare{id: input.ShareID, mediaID: room.media.ID, owner: client, viewers: make(map[string]*socketClient)}
		s.broadcastRoom(room.id)
		return
	}
	if share == nil || share.id != input.ShareID {
		return
	}
	if input.Command == "stop" && share.owner == client {
		room.share = nil
		s.broadcastRoom(room.id)
		return
	}
	if input.Command == "join" && client != share.owner {
		if !validID(input.PeerID) || share.viewers[input.PeerID] != nil {
			return
		}
		if !s.limit("join-share:"+id.ID, 10, time.Minute) {
			s.socketError(room, client, "连接共享过于频繁，请稍后重试")
			return
		}
		s.detachShare(room, client)
		if room.share != share {
			return
		}
		share.viewers[input.PeerID] = client
		s.send(room, share.owner, shareSignal{Type: "share", Command: "join", ShareID: share.id, PeerID: input.PeerID})
		return
	}
	viewer := share.viewers[input.PeerID]
	if viewer == nil {
		return
	}
	var target *socketClient
	switch client {
	case share.owner:
		if input.Command != "offer" && input.Command != "ice" && input.Command != "leave" {
			return
		}
		target = viewer
	case viewer:
		if input.Command != "answer" && input.Command != "ice" && input.Command != "leave" {
			return
		}
		target = share.owner
	default:
		return
	}
	if input.Command == "leave" {
		delete(share.viewers, input.PeerID)
		input.Payload = ""
	} else if input.Payload == "" || len(input.Payload) > 20<<10 || (input.Command == "ice" && len(input.Payload) > 2<<10) {
		return
	}
	s.send(room, target, shareSignal{Type: "share", Command: input.Command, ShareID: share.id, PeerID: input.PeerID, Payload: input.Payload})
}
