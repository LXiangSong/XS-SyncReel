package main

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

type episodeInput struct {
	Episode  int    `json:"episode"`
	Title    string `json:"title"`
	URL      string `json:"url"`
	Duration int64  `json:"duration"`
}

type seriesImport struct {
	RequestID     string         `json:"requestId"`
	Series        string         `json:"series"`
	Episodes      []episodeInput `json:"episodes"`
	SelectIfEmpty bool           `json:"selectIfEmpty"`
}

func (input *seriesImport) validate() string {
	input.Series = strings.TrimSpace(input.Series)
	if !validID(input.RequestID) || !validText(input.Series, 80) || len(input.Episodes) < 1 || len(input.Episodes) > 100 {
		return "请填写合集名称，每批可导入 1 至 100 集"
	}
	numbers := make(map[int]bool)
	links := make(map[string]bool)
	for i := range input.Episodes {
		item := &input.Episodes[i]
		item.Title = strings.TrimSpace(item.Title)
		if item.Episode < 1 || item.Episode > 9999 || !validText(item.Title, 120) ||
			!safeMediaLink(item.URL) || item.Duration < 1000 || item.Duration > (24*time.Hour).Milliseconds() {
			return fmt.Sprintf("请检查第 %d 行的集号、标题、HTTPS 直链和片长", i+1)
		}
		if numbers[item.Episode] || links[item.URL] {
			return fmt.Sprintf("第 %d 行的集号或链接重复", i+1)
		}
		numbers[item.Episode], links[item.URL] = true, true
	}
	sort.Slice(input.Episodes, func(i, j int) bool { return input.Episodes[i].Episode < input.Episodes[j].Episode })
	return ""
}

func (s *app) importSeries(w http.ResponseWriter, r *http.Request) {
	var input seriesImport
	if !readLimitedJSON(w, r, &input, 1<<20) {
		return
	}
	if message := input.validate(); message != "" {
		fail(w, 400, message)
		return
	}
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
	// Scope retries to the original submitter, even if a proposal has since been reviewed.
	batchID := digest(roomID + ":" + id.ID + ":" + input.RequestID)
	var exists bool
	if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM media WHERE room_id=? AND batch_id=?)", roomID, batchID).Scan(&exists); err != nil {
		internal(w, err)
		return
	}
	if exists {
		reply(w, 200, map[string]bool{"alreadyImported": true})
		return
	}
	if id.owner() {
		if !s.limit("series:"+id.ID, 30, time.Hour) {
			fail(w, 429, "批量导入过于频繁，请稍后再试")
			return
		}
	} else if !s.canSubmitSource(w, roomID, id) {
		return
	}
	status := "pending"
	if id.owner() {
		status = "accepted"
	}
	tx, err := s.db.Begin()
	if err != nil {
		internal(w, err)
		return
	}
	defer tx.Rollback()
	rows, err := tx.Query(`SELECT episode,url FROM media WHERE room_id=? AND series=?
		AND (status='accepted' OR (status='pending' AND author=?))`, roomID, input.Series, id.ID)
	if err != nil {
		internal(w, err)
		return
	}
	defer rows.Close()
	numbers := make(map[int]bool)
	links := make(map[string]bool)
	for rows.Next() {
		var number int
		var link string
		if err := rows.Scan(&number, &link); err != nil {
			internal(w, err)
			return
		}
		numbers[number], links[link] = true, true
	}
	if err := rows.Err(); err != nil {
		internal(w, err)
		return
	}
	insert, err := tx.Prepare(`INSERT INTO media
		(id,room_id,author,author_name,title,kind,url,duration,status,created,series,episode,batch_id)
		VALUES (?,?,?,?,?,'url',?,?,?,?,?,?,?)`)
	if err != nil {
		internal(w, err)
		return
	}
	defer insert.Close()
	created := time.Now().Unix()
	var first source
	for i, item := range input.Episodes {
		if numbers[item.Episode] || links[item.URL] {
			fail(w, 409, fmt.Sprintf("第 %d 集的集号或链接已在这个合集中，请检查后再提交", item.Episode))
			return
		}
		key := randomID()
		_, err = insert.Exec(key, roomID, id.ID, id.Name, item.Title, item.URL, item.Duration, status, created, input.Series, item.Episode, batchID)
		if err != nil {
			internal(w, err)
			return
		}
		if i == 0 {
			first = source{ID: key, Author: id.ID, AuthorName: id.Name, Title: item.Title, Kind: "url", URL: item.URL,
				Duration: item.Duration, Status: status, Series: input.Series, Episode: item.Episode, BatchID: batchID}
		}
	}
	selectFirst := id.owner() && input.SelectIfEmpty && room.play.MediaID == ""
	var next playback
	if selectFirst {
		next = playback{Revision: room.version() + 1, MediaID: first.ID, Effective: s.now(), Rate: 1}
		if err := savePlayback(tx, roomID, next, 0); err != nil {
			internal(w, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		internal(w, err)
		return
	}
	if selectFirst {
		room.setSelection(next, &first)
		s.broadcastRoom(roomID)
	}
	if id.owner() {
		s.notifySources(roomID, "")
	} else {
		s.notifySources(roomID, id.ID)
	}
	reply(w, 201, map[string]bool{"selected": selectFirst, "accepted": id.owner()})
}
