package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"fmt"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"time"
)

type textAsset struct {
	raw, compressed   []byte
	rawETag, gzipETag string
	contentType       string
}

func staticSite(files fs.FS) http.Handler {
	textFiles := make(map[string]textAsset)
	err := fs.WalkDir(files, ".", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		ext := path.Ext(name)
		switch ext {
		case ".html", ".css", ".js", ".svg":
		default:
			return nil
		}
		raw, err := fs.ReadFile(files, name)
		if err != nil {
			return err
		}
		var buf bytes.Buffer
		encoder := gzip.NewWriter(&buf)
		if _, err := encoder.Write(raw); err != nil {
			return err
		}
		if err := encoder.Close(); err != nil {
			return err
		}
		compressed := buf.Bytes()
		textFiles[name] = textAsset{
			raw: raw, compressed: compressed, contentType: mime.TypeByExtension(ext),
			rawETag: assetTag(raw), gzipETag: assetTag(compressed),
		}
		return nil
	})
	if err != nil {
		panic("unable to read embedded site: " + err.Error())
	}
	static := http.FileServer(http.FS(files))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/")
		if name == "" {
			name = "index.html"
		}
		cache := "no-cache"
		if strings.HasPrefix(name, "assets/") && r.URL.Query().Get("v") != "" {
			cache = "public, max-age=31536000, immutable"
		}
		w.Header().Set("Cache-Control", cache)
		asset, found := textFiles[name]
		if !found {
			static.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", asset.contentType)
		w.Header().Add("Vary", "Accept-Encoding")
		body, tag := asset.raw, asset.rawETag
		if acceptsGzip(r.Header.Get("Accept-Encoding")) && r.Header.Get("Range") == "" {
			w.Header().Set("Content-Encoding", "gzip")
			// ServeContent omits Content-Length for encoded bodies by default.
			w.Header().Set("Content-Length", strconv.Itoa(len(asset.compressed)))
			body, tag = asset.compressed, asset.gzipETag
		}
		w.Header().Set("ETag", tag)
		http.ServeContent(w, r, name, time.Time{}, bytes.NewReader(body))
	})
}

func assetTag(body []byte) string {
	sum := sha256.Sum256(body)
	return fmt.Sprintf("\"%x\"", sum[:16])
}

func acceptsGzip(header string) bool {
	for encoding := range strings.SplitSeq(header, ",") {
		token, weight, hasWeight := strings.Cut(encoding, ";")
		if !strings.EqualFold(strings.TrimSpace(token), "gzip") {
			continue
		}
		if !hasWeight {
			return true
		}
		value, found := strings.CutPrefix(strings.TrimSpace(weight), "q=")
		q, err := strconv.ParseFloat(value, 64)
		return found && err == nil && q > 0 && q <= 1
	}
	return false
}
