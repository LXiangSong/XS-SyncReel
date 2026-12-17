package main

import (
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"math/big"
	"mime"
	"mime/quotedprintable"
	"net"
	"net/http"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"net/url"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

const sessionCookie = "xs_session"
const sessionAge = 30 * 24 * time.Hour
const minPasswordLength = 8

type user struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Email string `json:"email"`
}

type mailConfig struct{ address, user, password, from string }

func smtpFromEnv() mailConfig {
	return mailConfig{os.Getenv("XS_SMTP_ADDR"), os.Getenv("XS_SMTP_USER"), os.Getenv("XS_SMTP_PASSWORD"), os.Getenv("XS_SMTP_FROM")}
}
func (m mailConfig) configured() bool {
	_, _, err := net.SplitHostPort(m.address)
	return err == nil && normalizeEmail(m.from) != "" && (m.user == "") == (m.password == "")
}
func (s *app) deliver(to, subject, body string) error {
	if s.devMail {
		log.Printf("DEV MAIL to %s: %s\n%s", to, subject, body)
		return nil
	}
	select {
	case s.mailSlots <- struct{}{}:
		defer func() { <-s.mailSlots }()
	default:
		return errors.New("mailer busy")
	}
	for attempt := 1; attempt <= 2; attempt++ {
		stage, err := s.mail.transmit(to, subject, body)
		if err == nil {
			log.Print("邮件服务器已接收邮件")
			return nil
		}
		// SMTP responses may contain private addresses. Log only the step and numeric status.
		var smtpError *textproto.Error
		var networkError net.Error
		code := 0
		if errors.As(err, &smtpError) {
			code = smtpError.Code
		}
		retry := errors.As(err, &networkError) || errors.Is(err, io.EOF) ||
			code/100 == 4 || (stage == "MAIL" && code == 503)
		log.Printf("邮件发送失败 阶段=%s 状态码=%d 类型=%T 次数=%d", stage, code, err, attempt)
		// After the terminating dot, a lost response may still mean acceptance.
		if attempt == 2 || !retry || stage == "DATA-END" {
			return err
		}
	}
	return nil
}

func (m mailConfig) transmit(to, subject, body string) (string, error) {
	host, port, _ := net.SplitHostPort(m.address)
	config := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	deadline := time.Now().Add(10 * time.Second)
	dialer := &net.Dialer{Timeout: 6 * time.Second}
	var conn net.Conn
	var err error
	if port == "465" {
		conn, err = tls.DialWithDialer(dialer, "tcp", m.address, config)
	} else {
		conn, err = dialer.Dial("tcp", m.address)
	}
	if err != nil {
		return "CONNECT", err
	}
	defer conn.Close()
	if err := conn.SetDeadline(deadline); err != nil {
		return "CONNECT", err
	}
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return "GREETING", err
	}
	defer client.Close()
	if port != "465" {
		if err := client.StartTLS(config); err != nil {
			return "STARTTLS", err
		}
	}
	if m.user != "" {
		if err := client.Auth(smtp.PlainAuth("", m.user, m.password, host)); err != nil {
			return "AUTH", err
		}
	}
	from := normalizeEmail(m.from)
	if err := client.Mail(from); err != nil {
		return "MAIL", err
	}
	if err := client.Rcpt(to); err != nil {
		return "RCPT", err
	}
	writer, err := client.Data()
	if err != nil {
		return "DATA", err
	}
	if err := writeMail(writer, from, to, subject, body); err != nil {
		return "BODY", err
	}
	if err := writer.Close(); err != nil {
		return "DATA-END", err
	}
	_ = client.Quit()
	return "", nil
}

func writeMail(w io.Writer, from, to, subject, body string) error {
	_, err := fmt.Fprintf(w, "Date: %s\r\nFrom: XS-SyncReel <%s>\r\nTo: %s\r\nSubject: %s\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n", time.Now().Format(time.RFC1123Z), from, to, mime.BEncoding.Encode("UTF-8", subject))
	if err != nil {
		return err
	}
	encoder := quotedprintable.NewWriter(w)
	if _, err := io.WriteString(encoder, body+"\r\n"); err != nil {
		return err
	}
	return encoder.Close()
}

func validOrigin(raw string) bool {
	addr, err := url.Parse(raw)
	return err == nil && (addr.Scheme == "http" || addr.Scheme == "https") &&
		addr.Hostname() != "" && addr.User == nil && addr.Path == "" && addr.RawQuery == "" &&
		addr.Fragment == "" && !addr.ForceQuery && !strings.ContainsAny(raw, " \t\r\n;")
}
func normalizeEmail(raw string) string {
	email := strings.ToLower(strings.TrimSpace(raw))
	if len(email) > 254 || strings.IndexFunc(email, func(r rune) bool { return r < 33 || r > 126 }) >= 0 {
		return ""
	}
	parsed, err := mail.ParseAddress(email)
	if err != nil || parsed.Name != "" || parsed.Address != email {
		return ""
	}
	return email
}
func validText(value string, max int) bool {
	length := utf8.RuneCountInString(value)
	return length > 0 && length <= max && !strings.ContainsAny(value, "\r\n\x00")
}
func validPassword(value string) bool {
	return utf8.RuneCountInString(value) >= minPasswordLength && len(value) <= 256
}

func (s *app) passwordHash(password, salt string) string {
	s.hashSlots <- struct{}{}
	defer func() { <-s.hashSlots }()
	value := argon2.IDKey([]byte(password), []byte(salt), 2, 19*1024, 1, 32)
	return salt + "$" + hex.EncodeToString(value)
}
func (s *app) checkPassword(password, hash string) bool {
	salt, _, ok := strings.Cut(hash, "$")
	if !ok || len(password) > 256 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(s.passwordHash(password, salt)), []byte(hash)) == 1
}
func newCode() string {
	number, err := rand.Int(rand.Reader, big.NewInt(1000000))
	if err != nil {
		panic(err)
	}
	return fmt.Sprintf("%06d", number.Int64())
}
func (s *app) authLimit(w http.ResponseWriter, r *http.Request, action string, max int) bool {
	if !s.limit(action+":"+s.clientIP(r), max, time.Minute) {
		fail(w, 429, "操作太频繁，请稍后重试")
		return false
	}
	return true
}
func (s *app) startSession(w http.ResponseWriter, u user) bool {
	token := randomID()
	_, err := s.db.Exec("INSERT INTO sessions VALUES (?,?,?)", digest(token), u.ID, time.Now().Add(sessionAge).Unix())
	if err != nil {
		internal(w, err)
		return false
	}
	s.setCookie(w, sessionCookie, token, int(sessionAge.Seconds()))
	return true
}
func (s *app) setCookie(w http.ResponseWriter, name, value string, seconds int) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: "/", HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteLaxMode, MaxAge: seconds})
}
func cookieToken(r *http.Request, name string) string {
	cookie, err := r.Cookie(name)
	if err != nil || len(cookie.Value) != 48 {
		return ""
	}
	return digest(cookie.Value)
}
func (s *app) account(token string) (user, error) {
	var u user
	if token == "" {
		return u, sql.ErrNoRows
	}
	err := s.db.QueryRow("SELECT u.id,u.name,u.email FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>?", token, time.Now().Unix()).Scan(&u.ID, &u.Name, &u.Email)
	return u, err
}
func (s *app) requireAccount(w http.ResponseWriter, r *http.Request) (user, bool) {
	u, err := s.account(cookieToken(r, sessionCookie))
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 401, "请先登录")
		return u, false
	}
	if err != nil {
		internal(w, err)
		return u, false
	}
	return u, true
}
func (s *app) me(w http.ResponseWriter, r *http.Request) {
	u, ok := s.requireAccount(w, r)
	if ok {
		reply(w, 200, u)
	}
}

func (s *app) register(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "register", 8) {
		return
	}
	var data struct{ Email, Password, Name string }
	if !readJSON(w, r, &data) {
		return
	}
	email, name := normalizeEmail(data.Email), strings.TrimSpace(data.Name)
	if email == "" || !validText(name, 24) || !validPassword(data.Password) {
		fail(w, 400, fmt.Sprintf("请输入邮箱、24 字以内的昵称和至少 %d 个字符的密码", minPasswordLength))
		return
	}
	challenge := randomID()
	result := map[string]string{"challenge": challenge}
	allowed := s.limit("mail:"+email, 5, time.Hour)
	var existing int
	if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM users WHERE email=?)", email).Scan(&existing); err != nil {
		internal(w, err)
		return
	}
	// Return the same accepted response for existing and rate-limited addresses.
	hash := s.passwordHash(data.Password, randomID())
	if allowed && existing == 0 {
		code := newCode()
		if _, err := s.db.Exec("INSERT INTO registration VALUES (?,?,?,?,?,?,0)", challenge, email, name, hash, digest(challenge+code), time.Now().Unix()); err != nil {
			internal(w, err)
			return
		}
		if err := s.sendCode(email, code); err != nil {
			_, _ = s.db.Exec("DELETE FROM registration WHERE id=?", challenge)
			fail(w, 503, "验证码邮件发送失败，请稍后重新获取")
			return
		}
	}
	reply(w, 202, result)
}
func (s *app) sendCode(email, code string) error {
	return s.deliver(email, "【XS-SyncReel】注册验证码", "你的注册验证码是："+code+"\r\n\r\n请在验证邮箱页面输入此验证码。验证码在 10 分钟内有效。\r\n如果你没有申请注册，可以忽略这封邮件。")
}
func (s *app) verify(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "verify", 24) {
		return
	}
	var data struct{ Challenge, Code string }
	if !readJSON(w, r, &data) {
		return
	}
	if len(data.Challenge) != 48 || len(data.Code) != 6 {
		fail(w, 400, "验证码无效或已过期")
		return
	}
	tx, err := s.db.Begin()
	if err != nil {
		internal(w, err)
		return
	}
	defer tx.Rollback()
	var u user
	var pass, code string
	var attempts int
	err = tx.QueryRow("SELECT email,name,password,code,attempts FROM registration WHERE id=? AND sent>?", data.Challenge, time.Now().Add(-10*time.Minute).Unix()).Scan(&u.Email, &u.Name, &pass, &code, &attempts)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && attempts >= 5) {
		fail(w, 400, "验证码无效或已过期，请重新获取")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	if subtle.ConstantTimeCompare([]byte(code), []byte(digest(data.Challenge+data.Code))) != 1 {
		if _, err := tx.Exec("UPDATE registration SET attempts=attempts+1 WHERE id=?", data.Challenge); err != nil {
			internal(w, err)
			return
		}
		if err := tx.Commit(); err != nil {
			internal(w, err)
			return
		}
		fail(w, 400, "验证码无效或已过期")
		return
	}
	u.ID = randomID()
	insert, err := tx.Exec("INSERT INTO users VALUES (?,?,?,?) ON CONFLICT(email) DO NOTHING", u.ID, u.Email, u.Name, pass)
	if err != nil {
		internal(w, err)
		return
	}
	count, err := insert.RowsAffected()
	if err != nil {
		internal(w, err)
		return
	}
	if _, err := tx.Exec("DELETE FROM registration WHERE email=?", u.Email); err != nil {
		internal(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		internal(w, err)
		return
	}
	if count == 0 {
		fail(w, 400, "验证已失效，请尝试登录")
		return
	}
	if s.startSession(w, u) {
		reply(w, 201, u)
	}
}
func (s *app) resend(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "resend", 8) {
		return
	}
	var data struct{ Challenge string }
	if !readJSON(w, r, &data) {
		return
	}
	var email string
	var sent int64
	err := s.db.QueryRow("SELECT email,sent FROM registration WHERE id=?", data.Challenge).Scan(&email, &sent)
	switch {
	case errors.Is(err, sql.ErrNoRows):
	case err != nil:
		internal(w, err)
		return
	case time.Now().Unix()-sent >= 60 && s.limit("resend-code:"+data.Challenge, 1, time.Minute) && s.limit("mail:"+email, 5, time.Hour):
		// Keep the previous code usable if SMTP rejects the replacement.
		code := newCode()
		if err := s.sendCode(email, code); err != nil {
			fail(w, 503, "重发失败，请在一分钟后重试。原验证码在有效期内仍可使用")
			return
		}
		_, err := s.db.Exec("UPDATE registration SET code=?,sent=?,attempts=0 WHERE id=? AND sent=?", digest(data.Challenge+code), time.Now().Unix(), data.Challenge, sent)
		if err != nil {
			internal(w, err)
			return
		}
	}
	reply(w, 202, map[string]bool{"ok": true})
}
func (s *app) login(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "login", 20) {
		return
	}
	var data struct{ Email, Password string }
	if !readJSON(w, r, &data) {
		return
	}
	email := normalizeEmail(data.Email)
	if email == "" || !s.limit("login-email:"+email, 15, time.Minute) {
		fail(w, 429, "请检查邮箱或稍后重试")
		return
	}
	var u user
	var hash string
	err := s.db.QueryRow("SELECT id,name,email,password FROM users WHERE email=?", email).Scan(&u.ID, &u.Name, &u.Email, &hash)
	if errors.Is(err, sql.ErrNoRows) {
		hash = strings.Repeat("0", 48) + "$" + strings.Repeat("0", 64)
	}
	matches := s.checkPassword(data.Password, hash)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && !matches) {
		fail(w, 401, "邮箱或密码不正确")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	if s.startSession(w, u) {
		s.revokeSession(cookieToken(r, sessionCookie))
		reply(w, 200, u)
	}
}
func (s *app) revokeSession(token string) {
	if token == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.db.Exec("DELETE FROM sessions WHERE token=?", token); err != nil {
		log.Printf("session revocation failed (%T)", err)
		return
	}
	for _, room := range s.rooms {
		for client := range room.clients {
			if client.session == token {
				s.dropClient(room, client)
			}
		}
	}
}
func (s *app) logout(w http.ResponseWriter, r *http.Request) {
	s.revokeSession(cookieToken(r, sessionCookie))
	s.setCookie(w, sessionCookie, "", -1)
	reply(w, 200, map[string]bool{"ok": true})
}
func (s *app) requestReset(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "reset", 8) {
		return
	}
	var data struct{ Email string }
	if !readJSON(w, r, &data) {
		return
	}
	email := normalizeEmail(data.Email)
	if email != "" && s.limit("reset-email:"+email, 3, time.Hour) {
		var id string
		err := s.db.QueryRow("SELECT id FROM users WHERE email=?", email).Scan(&id)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			internal(w, err)
			return
		}
		if err == nil {
			token := randomID()
			if _, err := s.db.Exec("INSERT INTO resets VALUES (?,?,?)", digest(token), id, time.Now().Add(30*time.Minute).Unix()); err != nil {
				internal(w, err)
				return
			}
			go func() {
				if s.deliver(email, "【XS-SyncReel】重置密码", "请打开以下链接重置你的密码：\r\n\r\n"+s.origin+"/#reset="+token+"\r\n\r\n链接在 30 分钟内有效。如果你没有申请重置密码，可以忽略这封邮件。") != nil {
					log.Print("password reset email delivery failed")
				}
			}()
		}
	}
	reply(w, 202, map[string]bool{"ok": true})
}
func (s *app) confirmReset(w http.ResponseWriter, r *http.Request) {
	if !s.authLimit(w, r, "reset-confirm", 10) {
		return
	}
	var data struct{ Token, Password string }
	if !readJSON(w, r, &data) {
		return
	}
	if len(data.Token) != 48 || !validPassword(data.Password) {
		fail(w, 400, fmt.Sprintf("链接无效或密码不足 %d 个字符", minPasswordLength))
		return
	}
	var id string
	err := s.db.QueryRow("SELECT user_id FROM resets WHERE token=? AND expires>?", digest(data.Token), time.Now().Unix()).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 400, "重置链接无效或已过期")
		return
	}
	if err != nil {
		internal(w, err)
		return
	}
	hash := s.passwordHash(data.Password, randomID())
	s.mu.Lock()
	defer s.mu.Unlock()
	tx, err := s.db.Begin()
	if err != nil {
		internal(w, err)
		return
	}
	defer tx.Rollback()
	result, err := tx.Exec("DELETE FROM resets WHERE token=? AND expires>?", digest(data.Token), time.Now().Unix())
	if err != nil {
		internal(w, err)
		return
	}
	if count, _ := result.RowsAffected(); count != 1 {
		fail(w, 400, "重置链接无效或已过期")
		return
	}
	for _, query := range []struct {
		sql  string
		args []any
	}{
		{"UPDATE users SET password=? WHERE id=?", []any{hash, id}},
		{"DELETE FROM sessions WHERE user_id=?", []any{id}},
		{"DELETE FROM resets WHERE user_id=?", []any{id}},
	} {
		if _, err := tx.Exec(query.sql, query.args...); err != nil {
			internal(w, err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		internal(w, err)
		return
	}
	for _, room := range s.rooms {
		for client := range room.clients {
			if client.identity.ID == id {
				s.dropClient(room, client)
			}
		}
	}
	s.setCookie(w, sessionCookie, "", -1)
	reply(w, 200, map[string]bool{"ok": true})
}
