package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

type playback struct {
	MediaID   string  `json:"mediaId"`
	Revision  int64   `json:"revision"`
	Position  int64   `json:"position"`
	Effective int64   `json:"effectiveAt"`
	Playing   bool    `json:"playing"`
	Rate      float64 `json:"rate"`
}

func (p playback) position(now, duration int64) int64 {
	value := p.Position
	if p.Playing && now > p.Effective {
		value += int64(float64(now-p.Effective) * p.Rate)
	}
	return min(duration, max(0, value))
}

type pendingPlayback struct {
	playback
	author  string
	waiting map[string]bool
}

type presence struct {
	State string `json:"state"`
	since int64
}
type message struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Text string `json:"text"`
	At   int64  `json:"at"`
}
type socketClient struct {
	conn                *websocket.Conn
	session, guest, key string
	identity            identity
	send                chan any
	commands            map[string]int64
}

type liveRoom struct {
	id, name, scene string
	media           *source
	play            playback
	pending         *pendingPlayback
	share           *playerShare
	clients         map[*socketClient]bool
	active          map[string]*socketClient
	status          map[string]presence
	messages        []message
	waitAll         bool
	waiting         map[string]bool
	controllerSeen  int64
	lastSaved       int64
	idleSince       int64
}

func (room *liveRoom) online() int { return len(room.active) }
func (room *liveRoom) version() int64 {
	if room.pending != nil {
		return room.pending.Revision
	}
	return room.play.Revision
}
func (room *liveRoom) duration() int64 {
	if room.media == nil {
		return 0
	}
	return room.media.Duration
}
func (s *app) loadRoom(id string) (*liveRoom, error) {
	if room := s.rooms[id]; room != nil {
		return room, nil
	}
	room := &liveRoom{id: id, clients: make(map[*socketClient]bool), active: make(map[string]*socketClient), status: make(map[string]presence), idleSince: s.now()}
	err := s.db.QueryRow("SELECT name,wait_all,scene FROM rooms WHERE id=? AND closed=0", id).Scan(&room.name, &room.waitAll, &room.scene)
	if err != nil {
		return nil, err
	}
	room.play.Effective, room.play.Rate = s.now(), 1
	err = s.db.QueryRow("SELECT media_id,revision,position,playing,rate FROM playback WHERE room_id=?", id).
		Scan(&room.play.MediaID, &room.play.Revision, &room.play.Position, &room.play.Playing, &room.play.Rate)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if room.play.MediaID != "" {
		media, err := s.lookupSource(id, room.play.MediaID)
		if err != nil {
			return nil, err
		}
		room.media = &media
	}
	s.rooms[id] = room
	return room, nil
}

type executor interface {
	Exec(string, ...any) (sql.Result, error)
}

func savePlayback(target executor, room string, state playback, position int64) error {
	_, err := target.Exec(`INSERT INTO playback (room_id,media_id,revision,position,playing,rate) VALUES (?,?,?,?,?,?)
		ON CONFLICT(room_id) DO UPDATE SET media_id=excluded.media_id,revision=excluded.revision,
		position=excluded.position,playing=excluded.playing,rate=excluded.rate`,
		room, state.MediaID, state.Revision, position, state.Playing, state.Rate)
	return err
}

func preparePlaybackStorage(db *sql.DB) error {
	var hasRate bool
	err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('playback') WHERE name='rate')").Scan(&hasRate)
	if err != nil || hasRate {
		return err
	}
	_, err = db.Exec("ALTER TABLE playback ADD COLUMN rate REAL NOT NULL DEFAULT 1")
	return err
}

func (s *app) recoverPlayback() error {
	_, err := s.db.Exec("UPDATE playback SET playing=0")
	return err
}

type onlineMember struct {
	identity
	State string `json:"state"`
}
type roomState struct {
	Scene      string         `json:"scene"`
	Type       string         `json:"type"`
	ID         string         `json:"id"`
	Name       string         `json:"name"`
	Identity   identity       `json:"identity"`
	Online     int            `json:"online"`
	Leader     bool           `json:"currentDevice"`
	Media      *source        `json:"media"`
	Playback   playback       `json:"playback"`
	Pending    *playback      `json:"pending,omitempty"`
	ClockEpoch string         `json:"clockEpoch"`
	Clock      int64          `json:"clock"`
	Members    []onlineMember `json:"members,omitempty"`
	Chat       []message      `json:"chat,omitempty"`
	WaitAll    bool           `json:"waitAll"`
	ShareID    string         `json:"shareId,omitempty"`
}

func (s *app) snapshot(room *liveRoom, id identity, client *socketClient) roomState {
	state := roomState{Type: "state", Scene: room.scene, ID: room.id, Name: room.name, Identity: id, Online: room.online(), Leader: room.active[id.ID] == client, Media: room.media, Playback: room.play, ClockEpoch: s.epoch, Clock: s.now(), WaitAll: room.waitAll}
	if room.pending != nil {
		state.Pending = &room.pending.playback
	}
	if state.Leader && room.share != nil {
		state.ShareID = room.share.id
	}
	if id.Role != "guest" {
		for member, connection := range room.active {
			state.Members = append(state.Members, onlineMember{identity: connection.identity, State: room.status[member].State})
		}
		state.Chat = append([]message(nil), room.messages...)
	}
	// A snapshot queued for a connection must stay valid if the room changes.
	if state.Media != nil {
		media := *state.Media
		media.Author, media.AuthorName, media.BatchID = "", "", ""
		state.Media = &media
	}
	return state
}
func (s *app) roomSnapshot(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	roomID := r.PathValue("room")
	id, ok := s.requireRoom(w, r, roomID)
	if !ok {
		return
	}
	room, err := s.loadRoom(roomID)
	if err != nil {
		internal(w, err)
		return
	}
	reply(w, 200, s.snapshot(room, id, nil))
}
func (s *app) dropClient(room *liveRoom, client *socketClient) {
	if !room.clients[client] {
		return
	}
	delete(room.clients, client)
	close(client.send)
	s.detachShare(room, client)
	if room.active[client.identity.ID] == client {
		delete(room.active, client.identity.ID)
		delete(room.status, client.identity.ID)
		if room.pending != nil {
			delete(room.pending.waiting, client.identity.ID)
		}
		delete(room.waiting, client.identity.ID)
		for next := range room.clients {
			if next.identity.ID == client.identity.ID {
				room.active[client.identity.ID] = next
				break
			}
		}
	}
	if len(room.clients) == 0 {
		room.idleSince = s.now()
	}
}
func (s *app) send(room *liveRoom, client *socketClient, packet any) {
	if !room.clients[client] {
		return
	}
	select {
	case client.send <- packet:
	default:
		s.dropClient(room, client)
	}
}
func (s *app) notifySources(roomID, author string) {
	if room := s.rooms[roomID]; room != nil {
		for client := range room.clients {
			if author == "" || client.identity.controller() || client.identity.ID == author {
				s.send(room, client, map[string]string{"type": "sources"})
			}
		}
	}
}
func (s *app) broadcastRoom(roomID string) {
	room := s.rooms[roomID]
	if room == nil {
		return
	}
	for client := range room.clients {
		id, err := s.identify(roomID, client.session, client.guest)
		if err != nil || id.ID != client.identity.ID {
			s.dropClient(room, client)
			continue
		}
		client.identity = id
	}
	if share := room.share; share != nil && (!share.owner.identity.owner() || room.play.MediaID != share.mediaID) {
		room.share = nil
	}
	if room.pending != nil {
		allowed := false
		for client := range room.clients {
			if client.identity.ID == room.pending.author && client.identity.controller() {
				allowed = true
				break
			}
		}
		if !allowed {
			room.play.Revision = room.pending.Revision + 1
			room.pending = nil
		}
	}
	for client := range room.clients {
		s.send(room, client, s.snapshot(room, client.identity, client))
	}
}
func (s *app) websocket(w http.ResponseWriter, r *http.Request) {
	roomID := r.URL.Query().Get("roomId")
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.requireRoom(w, r, roomID)
	if !ok {
		return
	}
	if r.Header.Get("Origin") != s.origin {
		fail(w, 403, "请求来源不符")
		return
	}
	room, err := s.loadRoom(roomID)
	if err != nil {
		internal(w, err)
		return
	}
	if room.active[id.ID] == nil && room.online() >= maxOnline {
		fail(w, 409, "房间在线人数已满")
		return
	}
	connections := 0
	for client := range room.clients {
		if client.identity.ID == id.ID {
			connections++
		}
	}
	if connections >= 3 {
		fail(w, 409, "同一身份最多打开三个观影页面")
		return
	}
	upgrader := wsUpgrader
	upgrader.CheckOrigin = func(request *http.Request) bool {
		return request.Header.Get("Origin") == s.origin
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	session, guest := roomTokens(r, roomID)
	client := &socketClient{conn: conn, identity: id, key: id.ID, session: session, guest: guest, send: make(chan any, 32), commands: make(map[string]int64)}
	room.clients[client] = true
	if room.active[id.ID] == nil {
		room.active[id.ID] = client
	}
	if id.controller() {
		room.controllerSeen = s.now()
	}
	go s.writeSocket(client)
	go s.readSocket(room, client)
	s.broadcastRoom(roomID)
}

func (s *app) writeSocket(client *socketClient) {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	defer client.conn.Close()
	for {
		select {
		case packet, ok := <-client.send:
			_ = client.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			if !ok {
				_ = client.conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(1008, "Room disconnected"))
				return
			}
			if err := client.conn.WriteJSON(packet); err != nil {
				return
			}
		case <-ticker.C:
			if err := client.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
				return
			}
		}
	}
}

type socketRequest struct {
	Type      string  `json:"type"`
	Command   string  `json:"command"`
	CommandID string  `json:"commandId"`
	MediaID   string  `json:"mediaId"`
	Revision  int64   `json:"revision"`
	Position  int64   `json:"position"`
	Rate      float64 `json:"rate"`
	Text      string  `json:"text"`
	State     string  `json:"state"`
	ShareID   string  `json:"shareId"`
	PeerID    string  `json:"peerId"`
	Payload   string  `json:"payload"`
	T0        float64 `json:"t0"`
}

func (s *app) readSocket(room *liveRoom, client *socketClient) {
	conn := client.conn
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.dropClient(room, client)
		if len(room.clients) == 0 && room.play.Playing {
			s.pauseRoom(room, s.now())
		}
		s.broadcastRoom(room.id)
	}()
	// WebRTC session descriptions can exceed 8 KiB even for a single video track.
	conn.SetReadLimit(24 << 10)
	_ = conn.SetReadDeadline(time.Now().Add(50 * time.Second))
	conn.SetPongHandler(func(string) error { return conn.SetReadDeadline(time.Now().Add(50 * time.Second)) })
	for {
		kind, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		start := s.now()
		if kind != websocket.TextMessage || !s.limit("ws:"+client.key, 240, time.Minute) {
			return
		}
		var input socketRequest
		if err := json.Unmarshal(data, &input); err != nil || (input.Type != "share" && len(data) > 8<<10) {
			return
		}
		s.mu.Lock()
		s.applySocket(room, client, input, start)
		isOpen := room.clients[client]
		s.mu.Unlock()
		if !isOpen {
			return
		}
	}
}
func (s *app) applySocket(room *liveRoom, client *socketClient, input socketRequest, received int64) {
	if !room.clients[client] {
		return
	}
	// Role changes immediately revalidate all connected clients under the same lock.
	id, err := s.identify(room.id, client.session, client.guest)
	if err != nil || id.ID != client.identity.ID {
		s.dropClient(room, client)
		return
	}
	client.identity = id
	switch input.Type {
	case "clock":
		s.send(room, client, map[string]any{"type": "clock", "t0": input.T0, "t1": received, "t2": s.now(), "epoch": s.epoch})
	case "takeover":
		if previous := room.active[id.ID]; previous != nil && previous != client {
			s.detachShare(room, previous)
		}
		room.active[id.ID] = client
		delete(room.status, id.ID)
		delete(room.waiting, id.ID)
		if room.pending != nil {
			delete(room.pending.waiting, id.ID)
		}
		s.broadcastRoom(room.id)
	case "share":
		s.signalShare(room, client, input)
	case "presence":
		if room.active[id.ID] != client || room.media == nil || input.MediaID != room.media.ID {
			return
		}
		switch input.State {
		case "ready", "loading", "buffering", "away", "playing", "blocked", "error":
			if input.State == room.status[id.ID].State {
				return
			}
			room.status[id.ID] = presence{State: input.State, since: s.now()}
			if input.State == "away" {
				delete(room.waiting, id.ID)
				if room.pending != nil {
					delete(room.pending.waiting, id.ID)
				}
			}
			s.broadcastRoom(room.id)
		}
	case "chat":
		text := strings.TrimSpace(input.Text)
		if id.Role == "guest" || id.Muted || !validText(text, 300) || !s.limit("chat:"+id.ID, 10, 10*time.Second) {
			s.socketError(room, client, "当前无法发送消息")
			return
		}
		room.messages = append(room.messages, message{ID: randomID(), Name: id.Name, Text: text, At: time.Now().UnixMilli()})
		if len(room.messages) > 50 {
			room.messages = append([]message(nil), room.messages[len(room.messages)-50:]...)
		}
		s.broadcastRoom(room.id)
	case "control":
		s.control(room, client, input)
	}
}

func (s *app) socketError(room *liveRoom, client *socketClient, message string) {
	s.send(room, client, map[string]string{"type": "error", "error": message})
}
func (s *app) controlError(room *liveRoom, client *socketClient, input socketRequest, message string) {
	s.send(room, client, map[string]string{"type": "error", "error": message, "commandId": input.CommandID})
}
func (s *app) control(room *liveRoom, client *socketClient, input socketRequest) {
	id := client.identity
	if !id.controller() || room.active[id.ID] != client {
		s.controlError(room, client, input, "当前身份或设备没有播放控制权")
		return
	}
	if seen, ok := client.commands[input.CommandID]; ok {
		s.send(room, client, map[string]any{"type": "ack", "commandId": input.CommandID, "revision": seen})
		return
	}
	if room.media == nil || input.MediaID != room.play.MediaID || input.Revision != room.version() || !validText(input.CommandID, 80) {
		s.controlError(room, client, input, "房间状态已变更，请重试")
		s.send(room, client, s.snapshot(room, id, client))
		return
	}
	now := s.now()
	base := room.play
	effective := now + 650
	waiting := room.waiting
	if room.pending != nil {
		base = room.pending.playback
		waiting = room.pending.waiting
		if base.Effective > now {
			effective = base.Effective
		} else {
			base.Position = base.position(now, room.duration())
			base.Effective = now
		}
	}
	next := base
	next.Revision = room.version() + 1
	next.Effective = effective
	// Advance to the shared transition time at the old rate before applying the command.
	next.Position = base.position(effective, room.duration())
	switch input.Command {
	case "play":
		waiting = nil
		if room.status[id.ID].State != "ready" && room.status[id.ID].State != "playing" {
			s.controlError(room, client, input, "请先准备本机播放器")
			return
		}
		next.Playing = true
		if next.Position >= room.duration() {
			next.Position = 0
		}
		if room.waitAll {
			waiting = make(map[string]bool)
			for member, other := range room.active {
				state := room.status[member].State
				if other.identity.Role == "guest" || state == "away" {
					continue
				}
				if state != "ready" && state != "playing" {
					s.controlError(room, client, input, "还有参与者未准备好")
					return
				}
				waiting[member] = true
			}
		}
	case "pause":
		next.Playing = false
		waiting = nil
	case "seek":
		next.Position = min(room.duration(), max(0, input.Position))
	case "rate":
		switch input.Rate {
		case .5, .75, 1, 1.25, 1.5, 1.75, 2:
			next.Rate = input.Rate
		default:
			s.controlError(room, client, input, "请选择支持的播放倍速")
			return
		}
	default:
		s.controlError(room, client, input, "未知播放命令")
		return
	}
	room.pending = &pendingPlayback{playback: next, author: id.ID, waiting: waiting}
	if len(client.commands) >= 64 {
		clear(client.commands)
	}
	client.commands[input.CommandID] = next.Revision
	s.send(room, client, map[string]any{"type": "ack", "commandId": input.CommandID, "revision": next.Revision})
	s.broadcastRoom(room.id)
}

func (s *app) pauseRoom(room *liveRoom, now int64) {
	next := room.play
	next.Position = next.position(now, room.duration())
	next.Effective, next.Revision, next.Playing = now, room.version()+1, false
	if err := savePlayback(s.db, room.id, next, next.Position); err != nil {
		log.Printf("pause checkpoint failed (%T)", err)
		return
	}
	room.play, room.pending, room.waiting = next, nil, nil
	room.lastSaved = now
	s.broadcastRoom(room.id)
}
func (s *app) runMaintenance() {
	tick := time.NewTicker(100 * time.Millisecond)
	cleanup := time.NewTicker(time.Minute)
	defer tick.Stop()
	defer cleanup.Stop()
	for {
		select {
		case <-tick.C:
			s.tickRooms()
		case <-cleanup.C:
			now := time.Now()
			for _, q := range []struct {
				query  string
				before int64
			}{
				{"DELETE FROM registration WHERE sent<?", now.Add(-time.Hour).Unix()},
				{"DELETE FROM sessions WHERE expires<?", now.Unix()},
				{"DELETE FROM resets WHERE expires<?", now.Unix()},
				{"DELETE FROM guests WHERE expires<?", now.Unix()},
				{"DELETE FROM invites WHERE expires<?", now.Unix()},
			} {
				if _, err := s.db.Exec(q.query, q.before); err != nil {
					log.Printf("maintenance failed (%T)", err)
				}
			}
			s.mu.Lock()
			if err := s.reapStoredMedia("", now); err != nil {
				log.Printf("media maintenance failed (%T)", err)
			}
			for _, room := range s.rooms {
				s.broadcastRoom(room.id)
			}
			s.mu.Unlock()
		}
	}
}
func (s *app) tickRooms() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for id, room := range s.rooms {
		if room.pending != nil && room.pending.Effective <= now {
			next := room.pending.playback
			if err := savePlayback(s.db, id, next, next.position(now, room.duration())); err != nil {
				log.Printf("playback checkpoint failed (%T)", err)
				room.play.Revision = room.pending.Revision + 1
			} else {
				room.play, room.waiting = next, room.pending.waiting
				room.lastSaved = now
				_, _ = s.db.Exec("UPDATE rooms SET updated=? WHERE id=?", time.Now().Unix(), id)
			}
			room.pending = nil
			s.broadcastRoom(id)
		}
		if room.play.Playing {
			for client := range room.clients {
				if client.identity.controller() {
					room.controllerSeen = now
					break
				}
			}
			if room.online() == 0 || now-room.controllerSeen >= 60000 || room.play.position(now, room.duration()) >= room.duration() {
				s.pauseRoom(room, now)
			} else if room.pending == nil && room.waitAll && room.shouldWait(now) {
				s.pauseRoom(room, now)
			} else if now-room.lastSaved >= 30000 {
				if err := savePlayback(s.db, id, room.play, room.play.position(now, room.duration())); err == nil {
					room.lastSaved = now
				}
			}
		} else if len(room.clients) == 0 && now-room.idleSince >= 30000 {
			delete(s.rooms, id)
		}
	}
}
func (room *liveRoom) shouldWait(now int64) bool {
	for id := range room.waiting {
		state := room.status[id]
		if state.State == "buffering" && now-state.since >= 2000 {
			return true
		}
	}
	return false
}
