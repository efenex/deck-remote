package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// openPush decrypts a push the way the browser does (RFC 8291), so the test reads what a lock
// screen shows.
func openPush(t *testing.T, key *ecdh.PrivateKey, auth, body []byte) string {
	t.Helper()
	must := func(b []byte, err error) []byte {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	salt, keyID := body[:16], body[21:21+int(body[20])]
	from, err := ecdh.P256().NewPublicKey(keyID)
	if err != nil {
		t.Fatal(err)
	}
	shared := must(key.ECDH(from))
	ikm := must(hkdf.Key(sha256.New, shared, auth, "WebPush: info\x00"+string(key.PublicKey().Bytes())+string(keyID), 32))
	cek := must(hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16))
	nonce := must(hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12))
	block, err := aes.NewCipher(cek)
	if err != nil {
		t.Fatal(err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatal(err)
	}
	return string(must(gcm.Open(nil, nonce, body[21+int(body[20]):], nil)))
}

// A sent file's name and caption stay off the lock screen; the inbox has them. Its switch works.
func TestFileNoticeCarriesNoNames(t *testing.T) {
	s, root, _, tp := sentServer(t)
	pm, err := newPushManager(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	s.push = pm
	var got [][]byte
	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, b)
		w.WriteHeader(201)
	}))
	defer gate.Close()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	pm.addSub(&webpush.Subscription{Endpoint: gate.URL + "/a", Keys: webpush.Keys{
		P256dh: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()), Auth: base64.RawURLEncoding.EncodeToString(auth)}})

	se := sessionInfo{ID: "sess-1", Title: "w", Tool: "claude", Path: filepath.Join(s.cfg.homeDir, "proj"), ClaudeSessionID: "cid-1"}
	sw := &sessWatch{}
	send := func(id, name, caption string) {
		p := filepath.Join(root, name)
		sentServerReuse(t, s, sufUse(id, caption, p)+sufResult(id, "", att{path: p, size: 1, uuid: "u" + id}))
		s.watchSentFiles(t.Context(), se, sw)
	}
	appendFile(t, tp, "\n")
	s.watchSentFiles(t.Context(), se, sw) // baseline
	send("toolu_1", "contract-2026.pdf", "salary table")
	if len(got) != 1 {
		t.Fatalf("%d pushes", len(got))
	}
	wire := openPush(t, key, auth, got[0])
	if strings.Contains(wire, "contract") || strings.Contains(wire, "salary") || !strings.Contains(wire, `"kind":"file"`) {
		t.Fatalf("on the lock screen: %s", wire)
	}
	if n := pm.listNotifs(1, ""); len(n) != 1 || !strings.Contains(n[0].Body, "contract-2026.pdf") || !strings.Contains(n[0].Body, "salary table") {
		t.Fatalf("inbox: %+v", n)
	}
	if err := pm.changePrefs([]byte(`{"files":false}`)); err != nil {
		t.Fatal(err)
	}
	send("toolu_2", "other.pdf", "")
	if len(got) != 1 {
		t.Fatal("pushed although files are switched off")
	}
}
