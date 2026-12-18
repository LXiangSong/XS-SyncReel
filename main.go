package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	_ "github.com/mattn/go-sqlite3"
)

//go:embed web
var webFiles embed.FS

type app struct {
	db                          *sql.DB
	origin                      string
	secure, devMail, trustProxy bool
	mail                        mailConfig
	boot                        time.Time
	epoch                       string

	mu    sync.Mutex
	rooms map[string]*liveRoom

	mediaDir      string
	activeUploads map[string]bool
	uploadSlots   chan struct{}

	rateMu    sync.Mutex
	limits    map[string]rateEntry
	hashSlots chan struct{}
	mailSlots chan struct{}
}

type rateEntry struct {
	until time.Time
	count int
}

func newApp(path, origin string, devMail bool) (*app, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite3", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	// Older installations created rooms before the scene picker was available.
	var hasScene bool
	if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM pragma_table_info('rooms') WHERE name='scene')").Scan(&hasScene); err != nil {
		db.Close()
		return nil, err
	}
	if !hasScene {
		if _, err := db.Exec("ALTER TABLE rooms ADD COLUMN scene TEXT NOT NULL DEFAULT 'comet'"); err != nil {
			db.Close()
			return nil, err
		}
	}
	if err := prepareMediaStorage(db); err != nil {
		db.Close()
		return nil, err
	}
	if err := preparePlaybackStorage(db); err != nil {
		db.Close()
		return nil, err
	}
	mediaDir := filepath.Join(filepath.Dir(path), "media")
	if err := os.MkdirAll(mediaDir, 0700); err != nil {
		db.Close()
		return nil, err
	}
	s := &app{
		db: db, origin: origin, secure: strings.HasPrefix(origin, "https://"),
		devMail: devMail, boot: time.Now(), epoch: randomID(), rooms: make(map[string]*liveRoom),
		limits: make(map[string]rateEntry), hashSlots: make(chan struct{}, 2), mailSlots: make(chan struct{}, 2),
		mediaDir: mediaDir, activeUploads: make(map[string]bool), uploadSlots: make(chan struct{}, 4),
	}
	if err := s.recoverPlayback(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

const schema = `
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA busy_timeout=5000;
CREATE TABLE IF NOT EXISTS users (
 id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS registration (
 id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL, password TEXT NOT NULL,
 code TEXT NOT NULL, sent INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS registration_email ON registration(email, sent);
CREATE TABLE IF NOT EXISTS sessions (
 token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS resets (
 token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, updated INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0,
 wait_all INTEGER NOT NULL DEFAULT 0, scene TEXT NOT NULL DEFAULT 'comet'
);
CREATE TABLE IF NOT EXISTS members (
 room_id TEXT REFERENCES rooms(id), user_id TEXT REFERENCES users(id),
 role TEXT NOT NULL CHECK(role IN ('owner','admin','member')), muted INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY (room_id,user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_owner ON members(room_id) WHERE role='owner';
CREATE INDEX IF NOT EXISTS my_rooms ON members(user_id);
CREATE TABLE IF NOT EXISTS guests (
 token TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, room_id TEXT NOT NULL REFERENCES rooms(id),
 name TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
 token TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), role TEXT NOT NULL,
 expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS room_invites ON invites(room_id, expires);
CREATE TABLE IF NOT EXISTS media (
 id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), author TEXT NOT NULL,
 author_name TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL, url TEXT NOT NULL DEFAULT '',
 sha256 TEXT NOT NULL DEFAULT '', bytes INTEGER NOT NULL DEFAULT 0, duration INTEGER NOT NULL,
 status TEXT NOT NULL, created INTEGER NOT NULL, content_type TEXT NOT NULL DEFAULT '',
 series TEXT NOT NULL DEFAULT '', episode INTEGER NOT NULL DEFAULT 0, batch_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS room_media ON media(room_id, status, created);
CREATE TABLE IF NOT EXISTS playback (
 room_id TEXT PRIMARY KEY REFERENCES rooms(id), media_id TEXT NOT NULL, revision INTEGER NOT NULL,
 position INTEGER NOT NULL, playing INTEGER NOT NULL DEFAULT 0, rate REAL NOT NULL DEFAULT 1
);
`

func (s *app) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v1/auth/register", s.register)
	mux.HandleFunc("POST /api/v1/auth/verify-email", s.verify)
	mux.HandleFunc("POST /api/v1/auth/resend-verification", s.resend)
	mux.HandleFunc("POST /api/v1/auth/login", s.login)
	mux.HandleFunc("POST /api/v1/auth/logout", s.logout)
	mux.HandleFunc("POST /api/v1/auth/password-reset", s.requestReset)
	mux.HandleFunc("POST /api/v1/auth/password-reset/confirm", s.confirmReset)
	mux.HandleFunc("GET /api/v1/me", s.me)
	mux.HandleFunc("GET /api/v1/me/rooms", s.listRooms)
	mux.HandleFunc("POST /api/v1/rooms", s.createRoom)
	mux.HandleFunc("GET /api/v1/rooms/{room}", s.roomSnapshot)
	mux.HandleFunc("POST /api/v1/invites/inspect", s.inspectInvite)
	mux.HandleFunc("POST /api/v1/rooms/{room}/join", s.joinRoom)
	mux.HandleFunc("POST /api/v1/rooms/{room}/invites", s.createInvite)
	mux.HandleFunc("GET /api/v1/rooms/{room}/invites", s.listInvites)
	mux.HandleFunc("DELETE /api/v1/rooms/{room}/invites/{invite}", s.revokeInvite)
	mux.HandleFunc("GET /api/v1/rooms/{room}/source-proposals", s.listMedia)
	mux.HandleFunc("POST /api/v1/rooms/{room}/source-proposals", s.submitMedia)
	mux.HandleFunc("POST /api/v1/rooms/{room}/series", s.importSeries)
	mux.HandleFunc("PATCH /api/v1/rooms/{room}/source-proposals/{media}", s.reviewMedia)
	mux.HandleFunc("PUT /api/v1/rooms/{room}/uploads/{media}", s.startUpload)
	mux.HandleFunc("PATCH /api/v1/rooms/{room}/uploads/{media}", s.appendUpload)
	mux.HandleFunc("DELETE /api/v1/rooms/{room}/uploads/{media}", s.cancelUpload)
	mux.HandleFunc("GET /api/v1/rooms/{room}/media/{media}", s.playRoomFile)
	mux.HandleFunc("PATCH /api/v1/rooms/{room}/members/{member}", s.manageMember)
	mux.HandleFunc("POST /api/v1/rooms/{room}/leave", s.leaveRoom)
	mux.HandleFunc("DELETE /api/v1/rooms/{room}", s.closeRoom)
	mux.HandleFunc("PATCH /api/v1/rooms/{room}", s.settings)
	mux.HandleFunc("GET /api/v1/ws", s.websocket)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := s.db.PingContext(r.Context()); err != nil {
			fail(w, 503, "数据库暂不可用")
			return
		}
		reply(w, 200, map[string]string{"status": "ok"})
	})
	files, _ := fs.Sub(webFiles, "web")
	static := staticSite(files)

	mux.HandleFunc("GET /a07bc8e71627724d668025cfb1282935.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		static.ServeHTTP(w, r)
	})
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/assets/") {
			if r.URL.Path != "/" {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Cache-Control", "no-cache")
		}
		static.ServeHTTP(w, r)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self'; media-src 'self' https: blob:; connect-src 'self' https: "+strings.Replace(s.origin, "http", "ws", 1)+"; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			origin := r.Header.Get("Origin")
			if (r.Method != http.MethodGet && r.Method != http.MethodHead && origin != s.origin) || (origin != "" && origin != s.origin) {
				reply(w, 403, map[string]string{"error": "请从正式站点打开后再操作", "origin": s.origin})
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func readJSON(w http.ResponseWriter, r *http.Request, dest any) bool {
	return readLimitedJSON(w, r, dest, 16<<10)
}

func readLimitedJSON(w http.ResponseWriter, r *http.Request, dest any, limit int64) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(dest); err != nil || decoder.Decode(new(any)) != io.EOF {
		fail(w, 400, "请求数据格式有误")
		return false
	}
	return true
}
func reply(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func fail(w http.ResponseWriter, status int, message string) {
	reply(w, status, map[string]string{"error": message})
}
func internal(w http.ResponseWriter, err error) {
	log.Printf("operation failed (%T)", err)
	fail(w, 500, "服务器暂时无法完成操作")
}
func randomID() string {
	bytes := make([]byte, 24)
	if _, err := rand.Read(bytes); err != nil {
		panic(err)
	}
	return hex.EncodeToString(bytes)
}
func digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}
func (s *app) limit(key string, max int, window time.Duration) bool {
	s.rateMu.Lock()
	defer s.rateMu.Unlock()
	now := time.Now()
	if len(s.limits) >= 10000 {
		for key, entry := range s.limits {
			if !now.Before(entry.until) {
				delete(s.limits, key)
			}
		}
	}
	entry, exists := s.limits[key]
	if !exists && len(s.limits) >= 10000 {
		return false
	}
	if !now.Before(entry.until) {
		entry = rateEntry{until: now.Add(window)}
	}
	entry.count++
	s.limits[key] = entry
	return entry.count <= max
}
func (s *app) clientIP(r *http.Request) string {
	if s.trustProxy {
		ip := r.Header.Get("X-Real-IP")
		if net.ParseIP(ip) != nil {
			return ip
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}
func (s *app) now() int64 { return s.boot.UnixMilli() + time.Since(s.boot).Milliseconds() }
func env(key, fallback string) string {
	if result := os.Getenv(key); result != "" {
		return result
	}
	return fallback
}
func main() {
	address := env("XS_ADDR", "127.0.0.1:8080")
	origin := strings.TrimRight(env("XS_ORIGIN", "http://localhost:8080"), "/")
	if !validOrigin(origin) {
		log.Fatal("XS_ORIGIN must be the exact public HTTP(S) origin")
	}
	devMail, _ := strconv.ParseBool(os.Getenv("XS_DEV_MAIL"))
	if devMail && !(strings.HasPrefix(address, "127.0.0.1:") || strings.HasPrefix(address, "[::1]:")) {
		log.Fatal("XS_DEV_MAIL requires a loopback listener")
	}
	store, err := newApp(env("XS_DB", "data/syncreel.sqlite"), origin, devMail)
	if err != nil {
		log.Fatal(err)
	}
	store.trustProxy = os.Getenv("XS_TRUST_PROXY") == "true"
	store.mail = smtpFromEnv()
	if !devMail && !store.mail.configured() {
		log.Fatal("Configure SMTP or enable XS_DEV_MAIL on loopback")
	}
	go store.runMaintenance()
	server := &http.Server{Addr: address, Handler: store.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 25 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 32 << 10}
	log.Printf("XS-SyncReel listening on %s at %s", address, origin)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

var wsUpgrader = websocket.Upgrader{ReadBufferSize: 1024, WriteBufferSize: 2048}
