package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestRoomAuthorizationAndLateJoin(t *testing.T) {
	const origin = "http://syncreel.test"
	s, err := newApp(filepath.Join(t.TempDir(), "test.sqlite"), origin, true)
	if err != nil {
		t.Fatal(err)
	}
	defer s.db.Close()
	server := httptest.NewServer(s.routes())
	defer server.Close()
	request := func(client *http.Client, method, path string, body any, status int, dest any) {
		t.Helper()
		var raw []byte
		if body != nil {
			raw, err = json.Marshal(body)
			if err != nil {
				t.Fatal(err)
			}
		}
		req, e := http.NewRequest(method, server.URL+"/api/v1"+path, bytes.NewReader(raw))
		if e != nil {
			t.Fatal(e)
		}
		req.Header.Set("Origin", origin)
		res, e := client.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer res.Body.Close()
		if res.StatusCode != status {
			var msg map[string]any
			_ = json.NewDecoder(res.Body).Decode(&msg)
			t.Fatalf("%s %s: got %d, want %d: %v", method, path, res.StatusCode, status, msg)
		}
		if dest != nil {
			if e := json.NewDecoder(res.Body).Decode(dest); e != nil {
				t.Fatal(e)
			}
		}
	}
	newClient := func() *http.Client {
		jar, _ := cookiejar.New(nil)
		return &http.Client{Jar: jar, Timeout: 5 * time.Second}
	}
	register := func(name string, client *http.Client) user {
		t.Helper()
		email := name + "@example.com"
		var challenge map[string]string
		request(client, "POST", "/auth/register", map[string]string{"email": email, "name": name, "password": "Test-only-password!"}, 202, &challenge)
		// Store a deterministic test code so the HTTP verification branch can be exercised.
		const code = "123456"
		if _, e := s.db.Exec("UPDATE registration SET code=? WHERE id=?", digest(challenge["challenge"]+code), challenge["challenge"]); e != nil {
			t.Fatal(e)
		}
		request(client, "POST", "/auth/verify-email", map[string]string{"challenge": challenge["challenge"], "code": "000000"}, 400, nil)
		var u user
		request(client, "POST", "/auth/verify-email", map[string]string{"challenge": challenge["challenge"], "code": code}, 201, &u)
		return u
	}
	host, guest, member := newClient(), newClient(), newClient()
	register("owner", host)
	memberUser := register("member", member)
	var first, second roomCard
	request(host, "POST", "/rooms", map[string]string{"name": "放映厅一", "scene": "coast"}, 201, &first)
	request(host, "POST", "/rooms", map[string]string{"name": "放映厅二"}, 201, &second)
	path := "/rooms/" + first.ID
	request(member, "GET", path, nil, 403, nil)
	var inv, gInv invitation
	request(host, "POST", path+"/invites", map[string]string{"role": "member"}, 201, &inv)
	request(host, "POST", path+"/invites", map[string]string{"role": "guest"}, 201, &gInv)
	request(member, "POST", path+"/join", map[string]string{"token": inv.Token}, 200, nil)
	request(guest, "POST", path+"/join", map[string]string{"token": gInv.Token, "name": "临时观众"}, 200, nil)
	request(member, "GET", "/rooms/"+second.ID, nil, 403, nil)
	if first.Scene != "coast" || second.Scene != "comet" {
		t.Fatal("room scene or legacy default missing")
	}
	request(member, "PATCH", path, map[string]string{"scene": "camp"}, 403, nil)
	request(host, "PATCH", path, map[string]string{"scene": "invalid"}, 400, nil)
	request(host, "PATCH", path, map[string]string{"scene": "camp"}, 200, nil)
	// A staging upload must not be visible to other viewers until the room
	// accepts the completed file. The bytes carry an MP4 ftyp header and padding.
	video := append([]byte("\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isommp42"), make([]byte, 1024)...)
	proposalID := randomID()
	uploadPath, mediaPath := path+"/uploads/"+proposalID, path+"/media/"+proposalID
	meta := map[string]any{"title": "合看片源", "bytes": len(video), "duration": 600000}
	request(guest, "PUT", uploadPath, meta, 201, nil)
	request(member, "PUT", uploadPath, meta, 409, nil)
	request(host, "GET", mediaPath, nil, 404, nil)

	chunk := func(offset, from, to int, wantOffset int64) uploadProgress {
		t.Helper()
		req, e := http.NewRequest("PATCH", server.URL+"/api/v1"+uploadPath, bytes.NewReader(video[from:to]))
		if e != nil {
			t.Fatal(e)
		}
		req.Header.Set("Origin", origin)
		req.Header.Set("Upload-Offset", strconv.Itoa(offset))
		res, e := guest.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer res.Body.Close()
		var progress uploadProgress
		if res.StatusCode != 200 || json.NewDecoder(res.Body).Decode(&progress) != nil || progress.Offset != wantOffset {
			t.Fatalf("upload chunk status=%d offset=%d, want offset=%d", res.StatusCode, progress.Offset, wantOffset)
		}
		return progress
	}
	chunk(0, 0, 512, 512)
	chunk(0, 0, 512, 512)
	var resumed uploadProgress
	request(guest, "PUT", uploadPath, meta, 200, &resumed)
	if resumed.Offset != 512 || resumed.Media != nil {
		t.Fatalf("upload resumed at %+v", resumed)
	}
	last := chunk(512, 512, len(video), int64(len(video)))
	if last.Media == nil || !last.Media.Uploaded || last.Media.Status != "pending" {
		t.Fatalf("upload was not made a pending proposal: %+v", last)
	}
	proposal := *last.Media
	chunk(512, 512, len(video), int64(len(video)))
	request(member, "GET", mediaPath, nil, 404, nil)
	request(host, "GET", mediaPath, nil, 200, nil)
	review := path + "/source-proposals/" + proposal.ID
	var sources []source
	request(member, "GET", path+"/source-proposals", nil, 200, &sources)
	if len(sources) != 0 {
		t.Fatal("pending media leaked to another member")
	}
	request(member, "PATCH", review, map[string]string{"action": "accept"}, 403, nil)
	request(host, "PATCH", review, map[string]string{"action": "accept"}, 200, nil)
	request(member, "GET", mediaPath, nil, 404, nil)
	var snapshot roomState
	request(member, "GET", path, nil, 200, &snapshot)
	if snapshot.Media != nil {
		t.Fatal("accept switched media")
	}
	request(host, "PATCH", review, map[string]string{"action": "select"}, 200, nil)
	request(newClient(), "GET", mediaPath, nil, 403, nil)
	req, err := http.NewRequest("GET", server.URL+"/api/v1"+mediaPath+"?guest=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Range", "bytes=16-31")
	res, err := guest.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	partial, err := io.ReadAll(res.Body)
	res.Body.Close()
	if err != nil || res.StatusCode != 206 || !bytes.Equal(partial, video[16:32]) ||
		res.Header.Get("Content-Type") != "video/mp4" || res.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected video range: %d %s %x", res.StatusCode, res.Header.Get("Content-Range"), partial)
	}
	request(member, "GET", path, nil, 200, &snapshot)
	if snapshot.Media == nil || snapshot.Media.ID != proposal.ID || snapshot.Playback.Rate != 1 {
		t.Fatal("selected media missing")
	}
	validURL, _ := http.NewRequest("GET", server.URL, nil)
	connect := func(client *http.Client, guestMode bool) *websocket.Conn {
		t.Helper()
		header := http.Header{"Origin": []string{origin}}
		for _, cookie := range client.Jar.Cookies(validURL.URL) {
			header.Add("Cookie", cookie.String())
		}
		endpoint := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/v1/ws?roomId=" + first.ID
		if guestMode {
			endpoint += "&guest=1"
		}
		ws, res, e := websocket.DefaultDialer.Dial(endpoint, header)
		if e != nil {
			t.Fatalf("handshake failed: %v (%v)", e, res)
		}
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		t.Cleanup(func() { _ = ws.Close() })
		return ws
	}
	receiveState := func(ws *websocket.Conn, check func(roomState) bool) roomState {
		t.Helper()
		for {
			var update roomState
			if e := ws.ReadJSON(&update); e != nil {
				t.Fatal(e)
			}
			if update.Type == "state" && check(update) {
				return update
			}
		}
	}
	ownerSocket := connect(host, false)
	baseline := receiveState(ownerSocket, func(r roomState) bool { return r.Leader })
	rejectRate := func(ws *websocket.Conn, revision int64, rate float64) {
		t.Helper()
		input := socketRequest{Type: "control", Command: "rate", CommandID: randomID(), MediaID: proposal.ID, Revision: revision, Rate: rate}
		if err := ws.WriteJSON(input); err != nil {
			t.Fatal(err)
		}
		for {
			var reply socketRequest
			if err := ws.ReadJSON(&reply); err != nil {
				t.Fatal(err)
			}
			if reply.CommandID == input.CommandID {
				if reply.Type != "error" {
					t.Fatalf("invalid speed request accepted: %+v", input)
				}
				return
			}
		}
	}
	rejectRate(ownerSocket, baseline.Playback.Revision, 3)
	rejectRate(connect(host, false), baseline.Playback.Revision, 2)
	memberSocket := connect(member, false)
	rejectRate(memberSocket, baseline.Playback.Revision, 2)
	if e := ownerSocket.WriteJSON(socketRequest{Type: "presence", State: "ready", MediaID: proposal.ID}); e != nil {
		t.Fatal(e)
	}
	receiveState(ownerSocket, func(r roomState) bool {
		for _, m := range r.Members {
			if m.Role == "owner" && m.State == "ready" {
				return true
			}
		}
		return false
	})
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "seek", CommandID: "seek-test", MediaID: proposal.ID, Revision: baseline.Playback.Revision, Position: 240000}); e != nil {
		t.Fatal(e)
	}
	seeking := receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil })
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "rate", CommandID: "speed-after-seek", MediaID: proposal.ID, Revision: seeking.Pending.Revision, Rate: 1.5}); e != nil {
		t.Fatal(e)
	}
	speed := receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil && r.Pending.Rate == 1.5 })
	if speed.Pending.Position != 240000 || speed.Pending.Effective != seeking.Pending.Effective || speed.Pending.Playing {
		t.Fatalf("speed changed pending seek: %+v", speed.Pending)
	}
	time.Sleep(700 * time.Millisecond)
	s.tickRooms()
	checkpoint := receiveState(ownerSocket, func(r roomState) bool { return r.Playback.Position == 240000 && r.Pending == nil })
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "play", CommandID: "play-test", MediaID: proposal.ID, Revision: checkpoint.Playback.Revision}); e != nil {
		t.Fatal(e)
	}
	receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil })
	time.Sleep(700 * time.Millisecond)
	s.tickRooms()
	playing := receiveState(ownerSocket, func(r roomState) bool { return r.Pending == nil && r.Playback.Playing })
	late := connect(guest, true)
	lateState := receiveState(late, func(r roomState) bool { return r.Playback.Playing })
	if lateState.Scene != "camp" || lateState.Playback.Rate != 1.5 || lateState.Playback.position(lateState.Clock, proposal.Duration) <= 240000 || len(lateState.Members) != 0 || lateState.Identity.Role != "guest" {
		t.Fatalf("late guest state invalid: %+v", lateState)
	}
	rejectRate(late, lateState.Playback.Revision, 2)
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "pause", CommandID: "pause-at-zero-test", MediaID: proposal.ID, Revision: playing.Playback.Revision}); e != nil {
		t.Fatal(e)
	}
	receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil })
	time.Sleep(700 * time.Millisecond)
	s.tickRooms()
	paused := receiveState(ownerSocket, func(r roomState) bool { return r.Pending == nil && !r.Playback.Playing })
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "seek", CommandID: "seek-to-zero-test", MediaID: proposal.ID, Revision: paused.Playback.Revision, Position: 0}); e != nil {
		t.Fatal(e)
	}
	rewinding := receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil && r.Pending.Position == 0 && !r.Pending.Playing })
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "play", CommandID: "play-from-zero-test", MediaID: proposal.ID, Revision: rewinding.Pending.Revision}); e != nil {
		t.Fatal(e)
	}
	restartingPending := receiveState(ownerSocket, func(r roomState) bool {
		return r.Pending != nil && r.Pending.Revision > rewinding.Pending.Revision && r.Pending.Playing
	})
	if restartingPending.Pending.Position != 0 {
		t.Fatalf("play after seeking to zero started at %d ms", restartingPending.Pending.Position)
	}
	time.Sleep(700 * time.Millisecond)
	s.tickRooms()
	restarted := receiveState(ownerSocket, func(r roomState) bool { return r.Pending == nil && r.Playback.Playing })
	if restarted.Playback.position(s.now(), proposal.Duration) <= 0 || restarted.Playback.Rate != 1.5 {
		t.Fatal("playback did not advance after restarting from zero")
	}
	request(host, "PATCH", path+"/members/"+memberUser.ID, map[string]string{"action": "promote"}, 200, nil)
	request(member, "GET", path, nil, 200, &snapshot)
	if snapshot.Identity.Role != "admin" {
		t.Fatal("promotion lost")
	}
	if e := memberSocket.WriteJSON(socketRequest{Type: "control", Command: "rate", CommandID: "admin-speed", MediaID: proposal.ID, Revision: restarted.Playback.Revision, Rate: .75}); e != nil {
		t.Fatal(e)
	}
	change := receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil && r.Pending.Rate == .75 })
	at := change.Pending.Effective
	if change.Pending.Position != (at-restarted.Playback.Effective)*3/2 || change.Pending.position(at+2000, proposal.Duration) != change.Pending.Position+1500 {
		t.Fatalf("speed change shifted timeline: %+v", change.Pending)
	}
	time.Sleep(700 * time.Millisecond)
	s.tickRooms()
	var rate float64
	if err := s.db.QueryRow("SELECT rate FROM playback WHERE room_id=?", first.ID).Scan(&rate); err != nil || rate != .75 {
		t.Fatalf("speed checkpoint: %v, %v", rate, err)
	}
	request(member, "DELETE", "/rooms/"+second.ID, nil, 403, nil)
	request(host, "PATCH", review, map[string]string{"action": "withdraw"}, 200, nil)
	request(guest, "GET", mediaPath, nil, 404, nil)
	if _, err := os.Stat(s.mediaPath(proposal.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("withdrawn media left on disk: %v", err)
	}
	_ = late.Close()
	_ = ownerSocket.Close()

	t.Run("series approval and append", func(t *testing.T) {
		batch := seriesImport{RequestID: randomID(), Series: "第一季", SelectIfEmpty: true}
		for n := 1; n <= 100; n++ {
			batch.Episodes = append(batch.Episodes, episodeInput{
				Episode: n, Title: "第" + strconv.Itoa(n) + "集", Duration: 45000,
				URL: "https://media.example.com/" + strconv.Itoa(n) + ".mp4?key=" + strings.Repeat("x", 160),
			})
		}
		request(guest, "POST", path+"/series", batch, 201, nil)
		request(guest, "POST", path+"/series", batch, 200, nil)
		catalog := path + "/source-proposals?catalog=1"
		request(member, "GET", catalog, nil, 200, &sources)
		if len(sources) != 0 {
			t.Fatal("pending episodes visible to administrator")
		}
		request(guest, "GET", catalog, nil, 200, &sources)
		var pending []source
		for _, item := range sources {
			if item.Status == "pending" {
				pending = append(pending, item)
			}
		}
		if len(pending) != 100 {
			t.Fatal("lost or duplicated episodes on retry")
		}
		endpoint := path + "/source-proposals/" + pending[0].ID
		approve := map[string]any{"action": "accept", "batch": true}
		request(member, "PATCH", endpoint, approve, 403, nil)
		request(host, "PATCH", endpoint, approve, 200, nil)
		request(host, "PATCH", endpoint, map[string]string{"action": "select"}, 200, nil)
		batch.RequestID = randomID()
		batch.Episodes = []episodeInput{{Episode: 101, Title: "新集", Duration: 45000, URL: "https://media.example.com/101.mp4"}}
		request(host, "POST", path+"/series", batch, 201, nil)
		request(guest, "GET", path, nil, 200, &snapshot)
		if snapshot.Media == nil || snapshot.Media.ID != pending[0].ID {
			t.Fatal("append switched the room to a different episode")
		}
		// Omitted JSON fields must not inherit values from a previous response.
		sources = nil
		request(guest, "GET", catalog, nil, 200, &sources)
		var count int
		for _, media := range sources {
			if media.Series == batch.Series {
				count++
				if media.Episode == 101 && (media.URL != "" || media.Author != "") {
					t.Fatal("catalog exposed another user's URL or identity")
				}
			}
		}
		if count != 101 {
			t.Fatalf("catalog truncated at %d episodes", count)
		}
	})
}
