package main

import (
	"database/sql"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const maxOnline = 8
const guestAge = 24 * time.Hour

type identity struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Role  string `json:"role"`
	Muted bool   `json:"muted"`
}

func validScene(scene string) bool {
	switch scene {
	case "comet", "cabin", "coast", "neon", "camp":
		return true
	}
	return false
}

type roomCard struct {
	Scene   string `json:"scene"`
	ID      string `json:"id"`
	Name    string `json:"name"`
	Role    string `json:"role"`
	Online  int    `json:"online"`
	Updated int64  `json:"updated"`
}

type invitation struct {
	Token   string `json:"token,omitempty"`
	Role    string `json:"role"`
	Expires int64  `json:"expires"`
}

func (id identity) controller() bool { return id.Role == "owner" || id.Role == "admin" }
func (id identity) owner() bool      { return id.Role == "owner" }
func validID(value string) bool      { return len(value) == 48 && validHex(value) }
func guestCookie(room string) string { return "xs_guest_" + room }
func (s *app) identify(room, session, guest string) (identity, error) {
	var id identity
	if !validID(room) {
		return id, sql.ErrNoRows
	}
	if session != "" {
		err := s.db.QueryRow(`SELECT u.id,u.name,m.role,m.muted FROM members m JOIN users u ON u.id=m.user_id
			JOIN sessions s ON s.user_id=u.id JOIN rooms r ON r.id=m.room_id
			WHERE r.id=? AND r.closed=0 AND s.token=? AND s.expires>?`, room, session, time.Now().Unix()).
			Scan(&id.ID, &id.Name, &id.Role, &id.Muted)
		if !errors.Is(err, sql.ErrNoRows) {
			return id, err
		}
	}
	if guest == "" {
		return id, sql.ErrNoRows
	}
	err := s.db.QueryRow(`SELECT g.id,g.name FROM guests g JOIN rooms r ON r.id=g.room_id
		WHERE r.id=? AND r.closed=0 AND g.token=? AND g.expires>?`, room, guest, time.Now().Unix()).Scan(&id.ID, &id.Name)
	id.Role = "guest"
	return id, err
}
func roomTokens(r *http.Request, room string) (string, string) {
	session := cookieToken(r, sessionCookie)
	if r.URL.Query().Get("guest") == "1" {
		session = ""
	}
	return session, cookieToken(r, guestCookie(room))
}
func (s *app) requireRoom(w http.ResponseWriter, r *http.Request, room string) (identity, bool) {
	session, guest := roomTokens(r, room)
	id, err := s.identify(room, session, guest)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 403, "房间不可访问，请使用有效邀请")
		return id, false
	}
	if err != nil {
		internal(w, err)
		return id, false
	}
	return id, true
}

func (s *app) listRooms(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u, ok := s.requireAccount(w, r)
	if !ok {
		return
	}
	query := `SELECT r.id,r.name,m.role,r.updated,r.scene FROM rooms r JOIN members m ON r.id=m.room_id WHERE m.user_id=? AND r.closed=0`
	switch r.URL.Query().Get("filter") {
	case "owned":
		query += " AND m.role='owner'"
	case "joined":
		query += " AND m.role!='owner'"
	}
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	if page < 1 {
		page = 1
	}
	if page > 10000 {
		fail(w, 400, "页码无效")
		return
	}
	rows, err := s.db.Query(query+" ORDER BY r.updated DESC,r.id LIMIT 26 OFFSET ?", u.ID, (page-1)*25)
	if err != nil {
		internal(w, err)
		return
	}
	defer rows.Close()
	result := make([]roomCard, 0, 25)
	for rows.Next() {
		var card roomCard
		if err := rows.Scan(&card.ID, &card.Name, &card.Role, &card.Updated, &card.Scene); err != nil {
			internal(w, err)
			return
		}
		if room := s.rooms[card.ID]; room != nil {
			card.Online = room.online()
		}
		result = append(result, card)
	}
	if err := rows.Err(); err != nil {
		internal(w, err)
		return
	}
	more := len(result) > 25
	if more {
		result = result[:25]
	}
	reply(w, 200, map[string]any{"rooms": result, "more": more, "page": page})
}
func (s *app) createRoom(w http.ResponseWriter, r *http.Request) {
	var data struct{ Name, Scene string }
	if !readJSON(w, r, &data) {
		return
	}
	if data.Scene == "" {
		data.Scene = "comet"
	}
	if !validScene(data.Scene) {
		fail(w, 400, "请选择有效的放映场景")
		return
	}
	name := strings.TrimSpace(data.Name)
	if !validText(name, 40) {
		fail(w, 400, "请输入 1 至 40 个字符的房间名称")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	u, ok := s.requireAccount(w, r)
	if !ok {
		return
	}
	if !s.limit("room-create:"+u.ID, 12, time.Hour) {
		fail(w, 429, "创建过于频繁，请稍后再试")
		return
	}
	tx, err := s.db.Begin()
	if err != nil {
		internal(w, err)
		return
	}
	defer tx.Rollback()
	var count int
	if err := tx.QueryRow("SELECT count(*) FROM members m JOIN rooms r ON r.id=m.room_id WHERE m.user_id=? AND m.role='owner' AND r.closed=0", u.ID).Scan(&count); err != nil {
		internal(w, err)
		return
	}
	if count >= 30 {
		fail(w, 409, "当前账号已主持 30 间房")
		return
	}
	card := roomCard{ID: randomID(), Scene: data.Scene, Name: name, Role: "owner", Updated: time.Now().Unix()}
	if _, err := tx.Exec("INSERT INTO rooms (id,name,updated,scene) VALUES (?,?,?,?)", card.ID, name, card.Updated, card.Scene); err != nil {
		internal(w, err)
		return
	}
	if _, err := tx.Exec("INSERT INTO members (room_id,user_id,role) VALUES (?,?,'owner')", card.ID, u.ID); err != nil {
		internal(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		internal(w, err)
		return
	}
	reply(w, 201, card)
}

func (s *app) lookupInvite(token string) (roomCard, invitation, error) {
	var room roomCard
	var inv invitation
	if !validID(token) {
		return room, inv, sql.ErrNoRows
	}
	err := s.db.QueryRow(`SELECT r.id,r.name,r.scene,i.role,i.expires FROM invites i JOIN rooms r ON r.id=i.room_id
		WHERE i.token=? AND i.revoked=0 AND i.expires>? AND r.closed=0`, token, time.Now().Unix()).
		Scan(&room.ID, &room.Name, &room.Scene, &inv.Role, &inv.Expires)
	return room, inv, err
}
func (s *app) inspectInvite(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "invite-check", 45) {
		return
	}
	var data struct{ Token string }
	if !readJSON(w, r, &data) {
		return
	}
	room, inv, err := s.lookupInvite(strings.TrimSpace(data.Token))
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "邀请不存在、已撤销或已过期")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	reply(w, 200, map[string]any{"room": room, "invite": inv})
}
func (s *app) joinRoom(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "join", 35) {
		return
	}
	var data struct{ Token, Name string }
	if !readJSON(w, r, &data) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	room, inv, err := s.lookupInvite(data.Token)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && room.ID != r.PathValue("room")) {
		fail(w, 404, "邀请不存在、已撤销或已过期")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	if inv.Role == "member" {
		u, ok := s.requireAccount(w, r)
		if !ok {
			return
		}
		var role string
		err := s.db.QueryRow("SELECT role FROM members WHERE room_id=? AND user_id=?", room.ID, u.ID).Scan(&role)
		if err == nil {
			room.Role = role
			reply(w, 200, room)
			return
		}
		if !errors.Is(err, sql.ErrNoRows) {
			internal(w, err)
			return
		}
		if live := s.rooms[room.ID]; live != nil && live.online() >= maxOnline {
			fail(w, 409, "房间在线人数已满")
			return
		}
		if _, err := s.db.Exec("INSERT INTO members(room_id,user_id,role) VALUES (?,?,'member')", room.ID, u.ID); err != nil {
			internal(w, err)
			return
		}
		room.Role = "member"
	} else {
		name := strings.TrimSpace(data.Name)
		if !validText(name, 24) {
			fail(w, 400, "请输入 1 至 24 个字符的游客昵称")
			return
		}
		guest := cookieToken(r, guestCookie(room.ID))
		if _, err := s.identify(room.ID, "", guest); errors.Is(err, sql.ErrNoRows) {
			if live := s.rooms[room.ID]; live != nil && live.online() >= maxOnline {
				fail(w, 409, "房间在线人数已满")
				return
			}
			token := randomID()
			if _, err := s.db.Exec("INSERT INTO guests VALUES (?,?,?,?,?)", digest(token), randomID(), room.ID, name, time.Now().Add(guestAge).Unix()); err != nil {
				internal(w, err)
				return
			}
			s.setCookie(w, guestCookie(room.ID), token, int(guestAge.Seconds()))
		} else if err != nil {
			internal(w, err)
			return
		}
		room.Role = "guest"
	}
	reply(w, 200, room)
}

func (s *app) createInvite(w http.ResponseWriter, r *http.Request) {
	var data struct{ Role string }
	if !readJSON(w, r, &data) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !id.controller() || (data.Role != "member" && data.Role != "guest") || (data.Role == "member" && !id.owner()) {
		fail(w, 403, "当前角色无法创建此邀请")
		return
	}
	if !s.limit("invite-create:"+room, 50, time.Hour) {
		fail(w, 429, "邀请创建过于频繁")
		return
	}
	inv := invitation{Token: randomID(), Role: data.Role, Expires: time.Now().Add(guestAge).Unix()}
	if _, err := s.db.Exec("INSERT INTO invites(token,room_id,role,expires) VALUES (?,?,?,?)", inv.Token, room, inv.Role, inv.Expires); err != nil {
		internal(w, err)
		return
	}
	reply(w, 201, inv)
}
func (s *app) listInvites(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !id.controller() {
		fail(w, 403, "当前角色无法查看邀请")
		return
	}
	rows, err := s.db.Query("SELECT token,role,expires FROM invites WHERE room_id=? AND expires>? AND revoked=0 AND (role='guest' OR ?) ORDER BY expires DESC LIMIT 50", room, time.Now().Unix(), id.owner())
	if err != nil {
		internal(w, err)
		return
	}
	defer rows.Close()
	invites := []invitation{}
	for rows.Next() {
		var inv invitation
		if err := rows.Scan(&inv.Token, &inv.Role, &inv.Expires); err != nil {
			internal(w, err)
			return
		}
		invites = append(invites, inv)
	}
	if err := rows.Err(); err != nil {
		internal(w, err)
		return
	}
	reply(w, 200, invites)
}
func (s *app) revokeInvite(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !id.controller() {
		fail(w, 403, "当前角色无法撤销邀请")
		return
	}
	result, err := s.db.Exec("UPDATE invites SET revoked=1 WHERE room_id=? AND token=? AND (role='guest' OR ?)", room, r.PathValue("invite"), id.owner())
	if err != nil {
		internal(w, err)
		return
	}
	if count, _ := result.RowsAffected(); count == 0 {
		fail(w, 404, "邀请不可用")
		return
	}
	reply(w, 200, map[string]bool{"ok": true})
}
func (s *app) manageMember(w http.ResponseWriter, r *http.Request) {
	var data struct{ Action string }
	if !readJSON(w, r, &data) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	room, idTarget := r.PathValue("room"), r.PathValue("member")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !id.controller() || id.ID == idTarget {
		fail(w, 403, "当前角色无法管理该身份")
		return
	}
	var role string
	err := s.db.QueryRow("SELECT role FROM members WHERE room_id=? AND user_id=?", room, idTarget).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		err = s.db.QueryRow("SELECT 'guest' FROM guests WHERE room_id=? AND id=? AND expires>?", room, idTarget, time.Now().Unix()).Scan(&role)
	}
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "该身份不在房间")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	if role == "owner" || (role == "admin" && !id.owner()) {
		fail(w, 403, "当前角色无法管理该身份")
		return
	}
	switch data.Action {
	case "remove":
		if role == "guest" {
			_, err = s.db.Exec("DELETE FROM guests WHERE room_id=? AND id=?", room, idTarget)
		} else {
			_, err = s.db.Exec("DELETE FROM members WHERE room_id=? AND user_id=?", room, idTarget)
		}
	case "mute", "unmute":
		if role == "guest" {
			fail(w, 400, "游客不参与聊天")
			return
		}
		_, err = s.db.Exec("UPDATE members SET muted=? WHERE room_id=? AND user_id=?", data.Action == "mute", room, idTarget)
	case "promote", "demote", "transfer":
		if !id.owner() || role == "guest" {
			fail(w, 403, "当前角色无法执行此操作")
			return
		}
		next := "member"
		if data.Action == "promote" {
			next = "admin"
		}
		if data.Action == "transfer" {
			next = "owner"
		}
		tx, e := s.db.Begin()
		if e != nil {
			internal(w, e)
			return
		}
		defer tx.Rollback()
		if next == "owner" {
			if _, e := tx.Exec("UPDATE members SET role='admin' WHERE room_id=? AND user_id=?", room, id.ID); e != nil {
				internal(w, e)
				return
			}
		}
		if _, e := tx.Exec("UPDATE members SET role=? WHERE room_id=? AND user_id=?", next, room, idTarget); e != nil {
			internal(w, e)
			return
		}
		err = tx.Commit()
	default:
		fail(w, 400, "不支持的管理操作")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	s.broadcastRoom(room)
	reply(w, 200, map[string]bool{"ok": true})
}
func (s *app) leaveRoom(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if id.owner() {
		fail(w, 409, "请先转让房主或关闭房间")
		return
	}
	var err error
	if id.Role == "guest" {
		_, err = s.db.Exec("DELETE FROM guests WHERE room_id=? AND id=?", room, id.ID)
		s.setCookie(w, guestCookie(room), "", -1)
	} else {
		_, err = s.db.Exec("DELETE FROM members WHERE room_id=? AND user_id=?", room, id.ID)
	}
	if err != nil {
		internal(w, err)
		return
	}
	s.broadcastRoom(room)
	reply(w, 200, map[string]bool{"ok": true})
}
func (s *app) closeRoom(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !id.owner() {
		fail(w, 403, "只有房主可以关闭房间")
		return
	}
	if _, err := s.db.Exec("UPDATE rooms SET closed=1 WHERE id=?", room); err != nil {
		internal(w, err)
		return
	}
	if live := s.rooms[room]; live != nil {
		for client := range live.clients {
			s.dropClient(live, client)
		}
		delete(s.rooms, room)
	}
	if err := s.reapStoredMedia(room, time.Now()); err != nil {
		log.Printf("room media cleanup failed (%T)", err)
	}
	reply(w, 200, map[string]bool{"ok": true})
}

func (s *app) settings(w http.ResponseWriter, r *http.Request) {
	var data struct {
		WaitAll *bool
		Scene   *string
	}
	if !readJSON(w, r, &data) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	roomID := r.PathValue("room")
	id, ok := s.requireRoom(w, r, roomID)
	if !ok {
		return
	}
	if !id.owner() {
		fail(w, 403, "只有房主可以修改房间设置")
		return
	}
	if data.Scene != nil && !validScene(*data.Scene) {
		fail(w, 400, "请选择有效的放映场景")
		return
	}
	var waitAll bool
	var scene string
	err := s.db.QueryRow(`UPDATE rooms SET wait_all=coalesce(?,wait_all),scene=coalesce(?,scene)
		WHERE id=? RETURNING wait_all,scene`, data.WaitAll, data.Scene, roomID).Scan(&waitAll, &scene)
	if err != nil {
		internal(w, err)
		return
	}
	if room := s.rooms[roomID]; room != nil {
		room.waitAll, room.scene = waitAll, scene
		if !waitAll {
			room.waiting = nil
			if room.pending != nil {
				room.pending.waiting = nil
			}
		}
		s.broadcastRoom(roomID)
	}
	reply(w, 200, map[string]bool{"ok": true})
}
