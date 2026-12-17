package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"path/filepath"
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
	var proposal source
	request(guest, "POST", path+"/source-proposals", source{Title: "合看片源", Kind: "local", SHA256: strings.Repeat("a", 64), Bytes: 342, Duration: 600000}, 201, &proposal)
	review := path + "/source-proposals/" + proposal.ID
	var sources []source
	request(member, "GET", path+"/source-proposals", nil, 200, &sources)
	if len(sources) != 0 {
		t.Fatal("pending media leaked to another member")
	}
	request(member, "PATCH", review, map[string]string{"action": "accept"}, 403, nil)
	request(host, "PATCH", review, map[string]string{"action": "accept"}, 200, nil)
	var snapshot roomState
	request(member, "GET", path, nil, 200, &snapshot)
	if snapshot.Media != nil {
		t.Fatal("accept switched media")
	}
	request(host, "PATCH", review, map[string]string{"action": "select"}, 200, nil)
	request(member, "GET", path, nil, 200, &snapshot)
	if snapshot.Media == nil || snapshot.Media.ID != proposal.ID {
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
	if e := ownerSocket.WriteJSON(socketRequest{Type: "presence", State: "ready", MediaID: proposal.ID}); e != nil {
		t.Fatal(e)
	}
	receiveState(ownerSocket, func(r roomState) bool { return len(r.Members) == 1 && r.Members[0].State == "ready" })
	if e := ownerSocket.WriteJSON(socketRequest{Type: "control", Command: "seek", CommandID: "seek-test", MediaID: proposal.ID, Revision: baseline.Playback.Revision, Position: 240000}); e != nil {
		t.Fatal(e)
	}
	receiveState(ownerSocket, func(r roomState) bool { return r.Pending != nil })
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
	if lateState.Scene != "camp" || lateState.Playback.position(lateState.Clock, proposal.Duration) <= 240000 || len(lateState.Members) != 0 || lateState.Identity.Role != "guest" {
		t.Fatalf("late guest state invalid: %+v", lateState)
	}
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
	if restarted.Playback.position(s.now(), proposal.Duration) <= 0 {
		t.Fatal("playback did not advance after restarting from zero")
	}
	request(host, "PATCH", path+"/members/"+memberUser.ID, map[string]string{"action": "promote"}, 200, nil)
	request(member, "GET", path, nil, 200, &snapshot)
	if snapshot.Identity.Role != "admin" {
		t.Fatal("promotion lost")
	}
	request(member, "DELETE", "/rooms/"+second.ID, nil, 403, nil)
	_ = late.Close()
	_ = ownerSocket.Close()
}
