package main

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type source struct {
	ID         string `json:"id"`
	Title      string `json:"title"`
	Kind       string `json:"kind"`
	URL        string `json:"url,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
	Bytes      int64  `json:"bytes,omitempty"`
	Duration   int64  `json:"duration"`
	Status     string `json:"status"`
	Author     string `json:"author,omitempty"`
	AuthorName string `json:"authorName,omitempty"`
}

const sourceFields = "id,title,kind,url,sha256,bytes,duration,status,author,author_name"

type scanner interface{ Scan(...any) error }

func readSource(row scanner) (source, error) {
	var media source
	err := row.Scan(&media.ID, &media.Title, &media.Kind, &media.URL, &media.SHA256, &media.Bytes, &media.Duration, &media.Status, &media.Author, &media.AuthorName)
	return media, err
}
func (s *app) lookupSource(room, id string) (source, error) {
	return readSource(s.db.QueryRow("SELECT "+sourceFields+" FROM media WHERE room_id=? AND id=?", room, id))
}
func validHex(value string) bool { _, err := hex.DecodeString(value); return err == nil }
func safeMediaLink(raw string) bool {
	if len(raw) > 4096 || strings.ContainsAny(raw, "\\\r\n\t ") {
		return false
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "https" || parsed.User != nil || parsed.Hostname() == "" {
		return false
	}
	host := strings.TrimSuffix(strings.ToLower(parsed.Hostname()), ".")
	if strings.Contains(host, "%") {
		return false
	}
	if ip := net.ParseIP(host); ip != nil {
		return ip.IsGlobalUnicast() && !ip.IsPrivate() && !ip.IsLoopback() && !ip.IsLinkLocalUnicast() &&
			!(ip.To4() != nil && ip.To4()[0] == 100 && ip.To4()[1] >= 64 && ip.To4()[1] <= 127)
	}
	if !strings.Contains(host, ".") || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return false
	}
	// Reject alternate numeric IP spellings, whose interpretation differs across URL parsers.
	last := host[strings.LastIndex(host, ".")+1:]
	if last == "" || (last[0] >= '0' && last[0] <= '9') {
		return false
	}
	return true
}
func (s *app) submitMedia(w http.ResponseWriter, r *http.Request) {
	var media source
	if !readJSON(w, r, &media) {
		return
	}
	media.Title = strings.TrimSpace(media.Title)
	if !validText(media.Title, 120) || media.Duration < 1000 || media.Duration > int64((24*time.Hour)/time.Millisecond) {
		fail(w, 400, "请输入标题并确认片源时长有效")
		return
	}
	if media.Kind == "url" {
		if !safeMediaLink(media.URL) {
			fail(w, 400, "只接受公开 HTTPS 视频直链")
			return
		}
		media.SHA256, media.Bytes = "", 0
	} else if media.Kind == "local" {
		if len(media.SHA256) != 64 || !validHex(media.SHA256) || media.Bytes <= 0 || media.Bytes > 1<<44 {
			fail(w, 400, "本地文件缺少有效的 SHA-256 或文件大小")
			return
		}
		media.SHA256 = strings.ToLower(media.SHA256)
		media.URL = ""
	} else {
		fail(w, 400, "未知片源类型")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !s.limit("source:"+id.ID, 10, time.Hour) {
		fail(w, 429, "提交过于频繁，请稍后再试")
		return
	}
	var total, own int
	err := s.db.QueryRow("SELECT count(*),coalesce(sum(author=?),0) FROM media WHERE room_id=? AND status='pending'", id.ID, room).Scan(&total, &own)
	if err != nil {
		internal(w, err)
		return
	}
	if own >= 2 || total >= 10 {
		fail(w, 409, "待审核片源已达上限")
		return
	}
	media.ID, media.Author, media.AuthorName, media.Status = randomID(), id.ID, id.Name, "pending"
	_, err = s.db.Exec("INSERT INTO media (id,room_id,author,author_name,title,kind,url,sha256,bytes,duration,status,created) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", media.ID, room, id.ID, id.Name, media.Title, media.Kind, media.URL, media.SHA256, media.Bytes, media.Duration, media.Status, time.Now().Unix())
	if err != nil {
		internal(w, err)
		return
	}
	s.notifySources(room, id.ID)
	reply(w, 201, media)
}

func (s *app) listMedia(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	rows, err := s.db.Query("SELECT "+sourceFields+` FROM media WHERE room_id=?
		AND (author=? OR (? AND status='pending') OR (? AND status='accepted'))
		ORDER BY (status='pending') DESC, (status='accepted') DESC, created DESC LIMIT 100`, room, id.ID, id.owner(), id.controller())
	if err != nil {
		internal(w, err)
		return
	}
	defer rows.Close()
	result := []source{}
	for rows.Next() {
		media, err := readSource(rows)
		if err != nil {
			internal(w, err)
			return
		}
		result = append(result, media)
	}
	if err := rows.Err(); err != nil {
		internal(w, err)
		return
	}
	reply(w, 200, result)
}

func (s *app) reviewMedia(w http.ResponseWriter, r *http.Request) {
	var input struct{ Action string }
	if !readJSON(w, r, &input) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	roomID := r.PathValue("room")
	id, ok := s.requireRoom(w, r, roomID)
	if !ok {
		return
	}
	media, err := s.lookupSource(roomID, r.PathValue("media"))
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "片源不可用")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	var status string
	switch input.Action {
	case "withdraw":
		if (media.Status != "pending" || (!id.owner() && media.Author != id.ID)) && (media.Status != "accepted" || !id.owner()) {
			fail(w, 403, "当前角色无法撤回片源")
			return
		}
		status = "withdrawn"
	case "accept", "accept-and-select", "reject":
		if !id.owner() {
			fail(w, 403, "只有房主可以审核片源")
			return
		}
		if media.Status != "pending" {
			if (media.Status == "accepted" && input.Action != "reject") || (media.Status == "rejected" && input.Action == "reject") {
				reply(w, 200, media)
				return
			}
			fail(w, 409, "提案已经处理")
			return
		}
		status = "accepted"
		if input.Action == "reject" {
			status = "rejected"
		}
	case "select":
		if !id.controller() || media.Status != "accepted" {
			fail(w, 403, "只能切换到已接受的片源")
			return
		}
		status = "accepted"
	default:
		fail(w, 400, "不支持的片源操作")
		return
	}
	room, err := s.loadRoom(roomID)
	if err != nil {
		internal(w, err)
		return
	}
	media.Status = status
	selectNow := input.Action == "accept-and-select" || input.Action == "select"
	clearCurrent := status == "withdrawn" && room.play.MediaID == media.ID
	tx, err := s.db.Begin()
	if err != nil {
		internal(w, err)
		return
	}
	defer tx.Rollback()
	if _, err := tx.Exec("UPDATE media SET status=? WHERE room_id=? AND id=?", status, roomID, media.ID); err != nil {
		internal(w, err)
		return
	}
	next := room.play
	if clearCurrent || (selectNow && room.play.MediaID != media.ID) {
		next = playback{Revision: room.version() + 1, Effective: s.now()}
		if selectNow {
			next.MediaID = media.ID
		}
		if err := savePlayback(tx, roomID, next, 0); err != nil {
			internal(w, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		internal(w, err)
		return
	}
	if next.Revision != room.play.Revision {
		room.play, room.pending = next, nil
		room.waiting = nil
		if next.MediaID == "" {
			room.media = nil
		} else {
			room.media = &media
		}
		room.status = make(map[string]presence)
	}
	s.broadcastRoom(roomID)
	s.notifySources(roomID, media.Author)
	reply(w, 200, media)
}
