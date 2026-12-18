package main

import (
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type source struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Kind        string `json:"kind"`
	URL         string `json:"url,omitempty"`
	Bytes       int64  `json:"bytes,omitempty"`
	Duration    int64  `json:"duration"`
	Status      string `json:"status"`
	Author      string `json:"author,omitempty"`
	AuthorName  string `json:"authorName,omitempty"`
	Uploaded    bool   `json:"uploaded,omitempty"`
	Series      string `json:"series,omitempty"`
	Episode     int    `json:"episode,omitempty"`
	BatchID     string `json:"batchId,omitempty"`
	contentType string
}

const sourceFields = "id,title,kind,url,bytes,duration,status,author,author_name,content_type,series,episode,batch_id"

type scanner interface{ Scan(...any) error }

func readSource(row scanner) (source, error) {
	var media source
	err := row.Scan(&media.ID, &media.Title, &media.Kind, &media.URL, &media.Bytes, &media.Duration, &media.Status,
		&media.Author, &media.AuthorName, &media.contentType, &media.Series, &media.Episode, &media.BatchID)
	media.Uploaded = media.contentType != ""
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
func validSourceInfo(w http.ResponseWriter, title string, duration int64) bool {
	if !validText(title, 120) || duration < 1000 || duration > (24*time.Hour).Milliseconds() {
		fail(w, 400, "请输入标题并确认片源时长有效")
		return false
	}
	return true
}

// The caller holds s.mu for the capacity check and subsequent insert.
func (s *app) canSubmitSource(w http.ResponseWriter, room string, id identity) bool {
	var total, own int
	err := s.db.QueryRow(`SELECT count(*),coalesce(sum(author=?),0) FROM (
		SELECT author FROM media WHERE room_id=? AND status IN ('pending','uploading')
		GROUP BY author,coalesce(nullif(batch_id,''),id))`, id.ID, room).Scan(&total, &own)
	if err != nil {
		internal(w, err)
		return false
	}
	if own >= 2 || total >= 10 {
		fail(w, 409, "待审核或正在上传的片源已达上限")
		return false
	}
	if !s.limit("source:"+id.ID, 10, time.Hour) {
		fail(w, 429, "提交过于频繁，请稍后再试")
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
	if !validSourceInfo(w, media.Title, media.Duration) {
		return
	}
	if media.Kind != "url" || !safeMediaLink(media.URL) {
		fail(w, 400, "请提交公开 HTTPS 视频直链，或使用本地视频上传")
		return
	}
	media.Bytes, media.Uploaded = 0, false
	media.Series, media.Episode, media.BatchID = "", 0, ""
	s.mu.Lock()
	defer s.mu.Unlock()
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	if !s.canSubmitSource(w, room, id) {
		return
	}
	media.ID, media.Author, media.AuthorName, media.Status = randomID(), id.ID, id.Name, "pending"
	_, err := s.db.Exec("INSERT INTO media (id,room_id,author,author_name,title,kind,url,duration,status,created) VALUES (?,?,?,?,?,?,?,?,?,?)", media.ID, room, id.ID, id.Name, media.Title, media.Kind, media.URL, media.Duration, media.Status, time.Now().Unix())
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
	catalog := r.URL.Query().Get("catalog") == "1"
	// History has a separate limit so that large seasons never hide active episodes.
	rows, err := s.db.Query("SELECT "+sourceFields+` FROM media WHERE room_id=? AND (
		(status='pending' AND (author=? OR ?)) OR
		(status='accepted' AND (author=? OR ?)) OR
		id IN (SELECT id FROM media WHERE room_id=? AND author=? AND status IN ('withdrawn','rejected')
			ORDER BY created DESC,rowid DESC LIMIT 100))
		ORDER BY created DESC,rowid DESC`, room, id.ID, id.owner(), id.ID, id.controller() || catalog, room, id.ID)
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
		if !id.controller() && media.Author != id.ID {
			media.Author, media.AuthorName, media.URL, media.BatchID = "", "", "", ""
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
	var input struct {
		Action string
		Batch  bool
	}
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
	if input.Batch && (media.BatchID == "" || media.Status != "pending" ||
		(input.Action != "accept" && input.Action != "reject" && input.Action != "withdraw")) {
		fail(w, 409, "这批片源已变更，请刷新后再试")
		return
	}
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
	if status == "accepted" && media.Kind == "local" && !media.Uploaded {
		fail(w, 409, "旧本地片源没有视频文件，请重新上传")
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
	if status == "accepted" && media.Series != "" && input.Action != "select" {
		var conflict int
		err = tx.QueryRow(`SELECT coalesce(min(p.episode),0) FROM media p JOIN media a
			ON a.room_id=p.room_id AND a.series=p.series AND a.episode=p.episode AND a.status='accepted'
			WHERE p.room_id=? AND p.status='pending' AND p.batch_id=? AND (? OR p.id=?)`,
			roomID, media.BatchID, input.Batch, media.ID).Scan(&conflict)
		if err != nil {
			internal(w, err)
			return
		}
		if conflict > 0 {
			fail(w, 409, fmt.Sprintf("第 %d 集已在片单中，请先处理冲突的这一集", conflict))
			return
		}
	}
	if input.Batch {
		_, err = tx.Exec("UPDATE media SET status=? WHERE room_id=? AND batch_id=? AND author=? AND status='pending'", status, roomID, media.BatchID, media.Author)
	} else {
		_, err = tx.Exec("UPDATE media SET status=? WHERE room_id=? AND id=?", status, roomID, media.ID)
	}
	if err != nil {
		internal(w, err)
		return
	}
	next := room.play
	if clearCurrent || (selectNow && room.play.MediaID != media.ID) {
		next = playback{Revision: room.version() + 1, Effective: s.now(), Rate: 1}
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
		room.setSelection(next, &media)
		s.broadcastRoom(roomID)
	}
	if media.Uploaded && (status == "withdrawn" || status == "rejected") {
		s.removeStoredMedia(media.ID, false)
		media.Uploaded = false
	}
	if input.Action != "select" {
		// All viewers can browse accepted titles, but never other users' proposals.
		s.notifySources(roomID, "")
	}
	reply(w, 200, media)
}

func (room *liveRoom) setSelection(next playback, media *source) {
	room.play, room.pending = next, nil
	room.waiting = nil
	room.media = media
	if next.MediaID == "" {
		room.media = nil
	}
	room.status = make(map[string]presence)
}
