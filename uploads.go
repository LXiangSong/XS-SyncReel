package main

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	maxVideoBytes  = 4 << 30
	videoDiskQuota = 12 << 30
	maxChunkBytes  = 4 << 20
	uploadLifetime = 24 * time.Hour
	chunkTimeout   = 3 * time.Minute
)

type uploadProgress struct {
	Offset int64   `json:"offset"`
	Media  *source `json:"media,omitempty"`
}

func prepareMediaStorage(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for _, definition := range []string{
		"content_type TEXT NOT NULL DEFAULT ''", "series TEXT NOT NULL DEFAULT ''",
		"episode INTEGER NOT NULL DEFAULT 0", "batch_id TEXT NOT NULL DEFAULT ''",
	} {
		name, _, _ := strings.Cut(definition, " ")
		var exists bool
		if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('media') WHERE name=?)", name).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			if _, err := tx.Exec("ALTER TABLE media ADD COLUMN " + definition); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec(`CREATE UNIQUE INDEX IF NOT EXISTS series_episode ON media(room_id,series,episode)
		WHERE series<>'' AND status='accepted';
		CREATE INDEX IF NOT EXISTS media_batch ON media(room_id,batch_id) WHERE batch_id<>''`); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *app) mediaPath(id string) string {
	return filepath.Join(s.mediaDir, id)
}

func (s *app) startUpload(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Title           string
		Bytes, Duration int64
	}
	if !readJSON(w, r, &input) {
		return
	}
	input.Title = strings.TrimSpace(input.Title)
	if !validSourceInfo(w, input.Title, input.Duration) {
		return
	}
	if input.Bytes <= 0 || input.Bytes > maxVideoBytes {
		fail(w, 413, "请选择不超过 4 GiB 的视频文件")
		return
	}
	room, mediaID := r.PathValue("room"), r.PathValue("media")
	if !validID(mediaID) {
		fail(w, 400, "上传编号无效")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	media, err := s.lookupSource(room, mediaID)
	if err == nil {
		if media.Author != id.ID || media.Kind != "local" || media.Bytes != input.Bytes || media.Duration != input.Duration {
			fail(w, 409, "请选择原文件继续上传，或重新选择视频")
			return
		}
		if s.activeUploads[mediaID] {
			fail(w, 423, "上一个分块尚未完成，请稍候")
			return
		}
		if s.replyCompletedUpload(w, media) {
			return
		}
		if media.Status != "uploading" {
			fail(w, 409, "上传已结束，请重新选择视频")
			return
		}
		if media.Title != input.Title {
			if _, err := s.db.Exec("UPDATE media SET title=? WHERE id=?", input.Title, mediaID); err != nil {
				internal(w, err)
				return
			}
		}
		var offset int64
		info, err := os.Stat(s.mediaPath(mediaID))
		if err == nil {
			offset = info.Size()
		} else if !errors.Is(err, os.ErrNotExist) {
			internal(w, err)
			return
		}
		reply(w, 200, uploadProgress{Offset: offset})
		return
	}
	if !errors.Is(err, sql.ErrNoRows) {
		internal(w, err)
		return
	}
	if !s.canSubmitSource(w, room, id) {
		return
	}
	var reserved int64
	err = s.db.QueryRow("SELECT coalesce(sum(bytes),0) FROM media WHERE kind='local' AND (status IN ('uploading','canceled') OR content_type<>'')").Scan(&reserved)
	if err != nil {
		internal(w, err)
		return
	}
	if input.Bytes > videoDiskQuota-reserved {
		fail(w, 507, "视频存储空间不足，请撤回不再使用的房间视频后再试")
		return
	}
	_, err = s.db.Exec(`INSERT INTO media (id,room_id,author,author_name,title,kind,bytes,duration,status,created)
		VALUES (?,?,?,?,?,'local',?,?,'uploading',?)`, mediaID, room, id.ID, id.Name, input.Title, input.Bytes, input.Duration, time.Now().Unix())
	if err != nil {
		internal(w, err)
		return
	}
	reply(w, 201, uploadProgress{})
}

func (s *app) replyCompletedUpload(w http.ResponseWriter, media source) bool {
	if !media.Uploaded || (media.Status != "pending" && media.Status != "accepted") {
		return false
	}
	reply(w, 200, uploadProgress{Offset: media.Bytes, Media: &media})
	return true
}

// Called under s.mu. Only the submitting identity can write or cancel a transfer.
func (s *app) ownUpload(w http.ResponseWriter, r *http.Request) (source, bool) {
	room := r.PathValue("room")
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return source{}, false
	}
	media, err := s.lookupSource(room, r.PathValue("media"))
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (media.Author != id.ID || media.Kind != "local")) {
		fail(w, 404, "上传任务不存在或已取消")
		return source{}, false
	}
	if err != nil {
		internal(w, err)
		return source{}, false
	}
	return media, true
}

func (s *app) lockUpload(w http.ResponseWriter, r *http.Request) (source, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	media, ok := s.ownUpload(w, r)
	if !ok || s.replyCompletedUpload(w, media) {
		return source{}, false
	}
	if media.Status != "uploading" {
		fail(w, 409, "上传已结束，请重新选择视频")
		return source{}, false
	}
	if s.activeUploads[media.ID] {
		fail(w, 423, "上一个分块尚未完成，请稍候")
		return source{}, false
	}
	select {
	case s.uploadSlots <- struct{}{}:
		s.activeUploads[media.ID] = true
		return media, true
	default:
		fail(w, 503, "当前上传较多，请稍候重试")
		return source{}, false
	}
}

func (s *app) appendUpload(w http.ResponseWriter, r *http.Request) {
	offset, err := strconv.ParseInt(r.Header.Get("Upload-Offset"), 10, 64)
	if err != nil || offset < 0 || r.ContentLength < 0 || r.ContentLength > maxChunkBytes {
		fail(w, 400, "视频分块大小或位置无效")
		return
	}
	media, ok := s.lockUpload(w, r)
	if !ok {
		return
	}
	defer func() {
		s.mu.Lock()
		delete(s.activeUploads, media.ID)
		s.mu.Unlock()
		<-s.uploadSlots
	}()
	deadline := time.Now().Add(chunkTimeout)
	response := http.NewResponseController(w)
	_ = response.SetReadDeadline(deadline)
	_ = response.SetWriteDeadline(deadline.Add(10 * time.Second))
	file, err := os.OpenFile(s.mediaPath(media.ID), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		reportUploadError(w, err)
		return
	}
	defer file.Close()
	stored, err := file.Seek(0, io.SeekEnd)
	if err != nil {
		internal(w, err)
		return
	}
	if stored < media.Bytes && stored != offset {
		reply(w, 200, uploadProgress{Offset: stored})
		return
	}
	if stored < media.Bytes {
		if r.ContentLength <= 0 || r.ContentLength > media.Bytes-stored {
			fail(w, 400, "分块超过申报的视频大小")
			return
		}
		if _, err := io.CopyN(file, r.Body, r.ContentLength); err != nil {
			// A complete chunk may be retried after a lost response. A short write
			// rolls back so the next attempt starts on the last committed boundary.
			if rollback := file.Truncate(stored); rollback != nil {
				internal(w, rollback)
				return
			}
			if errors.Is(err, syscall.ENOSPC) {
				reportUploadError(w, err)
			} else {
				fail(w, 408, "视频分块传输中断，请继续上传")
			}
			return
		}
		stored += r.ContentLength
	}
	if stored < media.Bytes {
		reply(w, 200, uploadProgress{Offset: stored})
		return
	}
	if stored > media.Bytes {
		fail(w, 409, "视频大小不符，请重新选择文件")
		return
	}
	s.finishUpload(w, r, file)
}

func reportUploadError(w http.ResponseWriter, err error) {
	if errors.Is(err, syscall.ENOSPC) {
		fail(w, 507, "服务器磁盘已满，请稍后继续上传")
		return
	}
	internal(w, err)
}

func (s *app) finishUpload(w http.ResponseWriter, r *http.Request, file *os.File) {
	var sample [512]byte
	n, err := file.ReadAt(sample[:], 0)
	if err != nil && !errors.Is(err, io.EOF) {
		internal(w, err)
		return
	}
	contentType := http.DetectContentType(sample[:n])
	// Some valid MOV and M4V containers advertise a non-MP4 ftyp brand.
	if n >= 12 && string(sample[4:8]) == "ftyp" && contentType == "application/octet-stream" {
		contentType = "video/mp4"
	}
	if contentType != "video/mp4" && contentType != "video/webm" {
		fail(w, 415, "请选择浏览器可播放的 MP4 或 WebM 视频")
		return
	}
	if err := file.Sync(); err != nil {
		reportUploadError(w, err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	media, ok := s.ownUpload(w, r)
	if !ok {
		return
	}
	if media.Status != "uploading" {
		fail(w, 409, "上传已取消，请重新选择视频")
		return
	}
	_, err = s.db.Exec("UPDATE media SET status='pending',content_type=?,created=? WHERE id=?", contentType, time.Now().Unix(), media.ID)
	if err != nil {
		internal(w, err)
		return
	}
	media.Uploaded, media.contentType, media.Status = true, contentType, "pending"
	s.notifySources(r.PathValue("room"), media.Author)
	s.replyCompletedUpload(w, media)
}

func (s *app) cancelUpload(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	media, ok := s.ownUpload(w, r)
	if !ok {
		return
	}
	if media.Status == "uploading" || media.Status == "canceled" {
		if _, err := s.db.Exec("UPDATE media SET status='canceled' WHERE id=?", media.ID); err != nil {
			internal(w, err)
			return
		}
		s.removeStoredMedia(media.ID, true)
	}
	reply(w, 200, map[string]bool{"ok": true})
}

// s.mu serializes deletion with upload acquisition. Keep the DB record if removal
// fails so maintenance can retry and the file still counts against the disk quota.
func (s *app) removeStoredMedia(id string, unfinished bool) {
	if s.activeUploads[id] || !validID(id) {
		return
	}
	if err := os.Remove(s.mediaPath(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Printf("media cleanup failed (%T)", err)
		return
	}
	query := "UPDATE media SET content_type='' WHERE id=?"
	if unfinished {
		query = "DELETE FROM media WHERE id=?"
	}
	if _, err := s.db.Exec(query, id); err != nil {
		log.Printf("media cleanup failed (%T)", err)
	}
}

// Called under s.mu by room closure and periodic maintenance.
func (s *app) reapStoredMedia(room string, now time.Time) error {
	cutoff := now.Add(-uploadLifetime)
	rows, err := s.db.Query(`SELECT m.id,m.status,r.closed FROM media m JOIN rooms r ON r.id=m.room_id
		WHERE m.kind='local' AND (?='' OR m.room_id=?) AND (
			m.status='canceled' OR (m.status='uploading' AND (r.closed=1 OR m.created<=?))
			OR (m.content_type<>'' AND (r.closed=1 OR m.status IN ('rejected','withdrawn')))
		)`, room, room, cutoff.Unix())
	if err != nil {
		return err
	}
	type candidate struct {
		id, status string
		closed     bool
	}
	var candidates []candidate
	for rows.Next() {
		var c candidate
		if err := rows.Scan(&c.id, &c.status, &c.closed); err != nil {
			rows.Close()
			return err
		}
		candidates = append(candidates, c)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	rows.Close()
	for _, c := range candidates {
		if c.status == "uploading" && !c.closed {
			info, err := os.Stat(s.mediaPath(c.id))
			if err == nil && info.ModTime().After(cutoff) {
				continue
			}
		}
		s.removeStoredMedia(c.id, c.status == "uploading" || c.status == "canceled")
	}
	return nil
}

func (s *app) playRoomFile(w http.ResponseWriter, r *http.Request) {
	room, mediaID := r.PathValue("room"), r.PathValue("media")
	if !validID(mediaID) {
		fail(w, 404, "片源不可用")
		return
	}
	id, ok := s.requireRoom(w, r, room)
	if !ok {
		return
	}
	// The author and owner can preview pending proposals. Only controllers and
	// the author can preview accepted files other than the current selection.
	var contentType string
	var size, duration int64
	err := s.db.QueryRowContext(r.Context(), `SELECT m.content_type,m.bytes,m.duration FROM media m JOIN rooms r ON r.id=m.room_id
		LEFT JOIN playback p ON p.room_id=m.room_id
		WHERE m.room_id=? AND m.id=? AND r.closed=0 AND m.kind='local' AND m.content_type<>''
		AND ((m.status='pending' AND (m.author=? OR ?))
		OR (m.status='accepted' AND (p.media_id=m.id OR m.author=? OR ?)))`,
		room, mediaID, id.ID, id.owner(), id.ID, id.controller()).Scan(&contentType, &size, &duration)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "片源不可用")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	file, err := os.Open(s.mediaPath(mediaID))
	if errors.Is(err, os.ErrNotExist) {
		fail(w, 404, "视频文件已不可用，请房主重新上传")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() != size {
		fail(w, 404, "视频文件不完整，请房主重新上传")
		return
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	// Let every new range start immediately, then pace read-ahead so a fast
	// browser cannot fill the uplink with minutes of video while others join.
	// Leave room for 2x playback and variable bitrate peaks.
	average := size * 1000 / max(duration, 1000)
	stream := &mediaWriter{
		ResponseWriter: w, response: http.NewResponseController(w), ctx: r.Context(),
		bytesPerSecond: max(128<<10, average*9/4),
		burst:          min(1<<20, max(192<<10, average*3)),
		started:        time.Now(),
	}
	stream.refreshDeadline()
	http.ServeContent(stream, r, mediaID, time.Time{}, file)
}

// Apply an idle write timeout instead of limiting the entire video response to
// the server's short API timeout. The request never holds the room mutex.
type mediaWriter struct {
	http.ResponseWriter
	response       *http.ResponseController
	ctx            context.Context
	refreshAt      time.Time
	started        time.Time
	bytesPerSecond int64
	burst, written int64
}

func (w *mediaWriter) refreshDeadline() {
	now := time.Now()
	_ = w.response.SetWriteDeadline(now.Add(45 * time.Second))
	w.refreshAt = now.Add(10 * time.Second)
}

func (w *mediaWriter) Write(chunk []byte) (int, error) {
	if w.written > w.burst {
		due := time.Duration(w.written-w.burst) * time.Second / time.Duration(w.bytesPerSecond)
		if wait := due - time.Since(w.started); wait > 0 {
			select {
			case <-w.ctx.Done():
				return 0, w.ctx.Err()
			case <-time.After(wait):
			}
		}
	}
	if time.Now().After(w.refreshAt) {
		w.refreshDeadline()
	}
	n, err := w.ResponseWriter.Write(chunk)
	w.written += int64(n)
	return n, err
}
