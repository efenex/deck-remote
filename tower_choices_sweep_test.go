package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// Records of answers to asks that are long gone are cleared. A record that goes too early would open the
// buttons of an answered ask again, so every doubt keeps it.
func TestTowerChoiceRecordsAreCleared(t *testing.T) {
	const day = 24 * time.Hour
	start := time.Date(2026, 12, 23, 9, 1, 0, 0, time.UTC)
	doc := func(at time.Time, waiting, folded string) map[string]any {
		var d map[string]any
		if err := json.Unmarshal([]byte(`{"generated_at":"`+at.Format(time.RFC3339)+`","waiting":`+waiting+`,"waiting_folded":`+folded+`}`), &d); err != nil {
			t.Fatal(err)
		}
		return d
	}
	type sweep struct {
		day             int
		waiting, folded string
	}
	none, sync := `[]`, `[{"id":"sync"}]`
	for name, c := range map[string]struct {
		sweeps []sweep
		kept   bool
	}{
		"closed for 31 days":                     {[]sweep{{0, none, none}, {10, none, none}, {31, none, none}}, false},
		"closed for 29 days":                     {[]sweep{{0, none, none}, {29, none, none}}, true},
		"one read without it, however late":      {[]sweep{{400, none, none}}, true},
		"still open":                             {[]sweep{{0, sync, none}, {31, sync, none}, {62, sync, none}}, true},
		"open and folded":                        {[]sweep{{0, none, sync}, {31, none, sync}, {62, none, sync}}, true},
		"opened again in between":                {[]sweep{{0, none, none}, {20, sync, none}, {31, none, none}, {60, none, none}}, true},
		"and then closed for long enough":        {[]sweep{{0, none, none}, {20, sync, none}, {31, none, none}, {62, none, none}}, false},
		"a list without its asks tells nothing":  {[]sweep{{0, none, none}, {31, `null`, none}}, true},
		"nor does one with something else there": {[]sweep{{0, none, none}, {31, `"?"`, none}}, true},
	} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, "", 0)
			rec, _, ok := e.s.reserveChoice("sync", "r1", "git sync two", false, nil)
			if !ok {
				t.Fatal("reserve")
			}
			if _, err := e.s.settleChoice("sync", rec, choiceSent, ""); err != nil {
				t.Fatal(err)
			}
			for _, w := range c.sweeps {
				now := start.Add(time.Duration(w.day) * day)
				e.s.sweepChoices(doc(now, w.waiting, w.folded), now)
				e.s.towerMu.Lock()
				e.s.choices, e.s.choiceGone = nil, nil // every sweep in a new process
				e.s.towerMu.Unlock()
			}
			if _, got := e.s.choiceSends()["sync"]; got != c.kept {
				t.Errorf("kept %v, want %v", got, c.kept)
			}
			if gone, _ := os.ReadFile(e.s.choicesGonePath()); !c.kept && strings.Contains(string(gone), "sync") {
				t.Errorf("its mark stays behind: %s", gone)
			}
		})
	}
	t.Run("an old list tells nothing", func(t *testing.T) {
		e := newChoiceEnv(t, "", 0)
		rec, _, _ := e.s.reserveChoice("sync", "r1", "git sync two", false, nil)
		_, _ = e.s.settleChoice("sync", rec, choiceSent, "")
		for _, d := range []int{0, 31, 62} {
			now := start.Add(time.Duration(d) * day)
			e.s.sweepChoices(doc(now.Add(-time.Hour), none, none), now)
		}
		if _, got := e.s.choiceSends()["sync"]; !got {
			t.Error("cleared")
		}
	})
	t.Run("an answer that is under way stays", func(t *testing.T) {
		e := newChoiceEnv(t, "", 0)
		rec, _, _ := e.s.reserveChoice("sync", "r1", "git sync two", false, nil)
		for _, d := range []int{0, 31, 62} {
			now := start.Add(time.Duration(d) * day)
			e.s.sweepChoices(doc(now, none, none), now)
		}
		if got := e.s.choiceSends()["sync"]; got.State != choiceSending {
			t.Fatalf("record %+v", got)
		}
		// and it settles as ever
		if done, err := e.s.settleChoice("sync", rec, choiceSent, ""); err != nil || done.State != choiceSent || e.s.choiceSends()["sync"].State != choiceSent {
			t.Errorf("settled: %+v %v", done, err)
		}
	})
	t.Run("marks that cannot be read start anew, and the records stay", func(t *testing.T) {
		e := newChoiceEnv(t, "", 0)
		rec, _, _ := e.s.reserveChoice("sync", "r1", "git sync two", false, nil)
		_, _ = e.s.settleChoice("sync", rec, choiceSent, "")
		if err := os.WriteFile(e.s.choicesGonePath(), []byte("{broken"), 0o600); err != nil {
			t.Fatal(err)
		}
		e.s.sweepChoices(doc(start, none, none), start)
		if _, got := e.s.choiceSends()["sync"]; !got {
			t.Error("cleared")
		}
	})
}

// The overview read does it by itself, and the phone gets the list without the old record at once.
func TestTowerOverviewReadClearsOldChoices(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	for _, ask := range []string{"sync", "old"} {
		rec, _, _ := e.s.reserveChoice(ask, "r1", "git sync two", false, nil)
		_, _ = e.s.settleChoice(ask, rec, choiceSent, "")
	}
	fresh := strings.Replace(choiceFixture, "2026-12-23T09:00:00Z", time.Now().UTC().Format(time.RFC3339), 1)
	if err := os.WriteFile(e.ov, []byte(fresh), 0o600); err != nil {
		t.Fatal(err)
	}
	mark, _ := json.Marshal(map[string]int64{"old": time.Now().Add(-31 * 24 * time.Hour).UnixMilli()})
	if err := os.WriteFile(e.s.choicesGonePath(), mark, 0o600); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("GET", "/api/rc/tower", nil)
	w := httptest.NewRecorder()
	e.s.handleTower(w, r)
	var got struct {
		Sends map[string]any `json:"choice_sends"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Sends["sync"] == nil || got.Sends["old"] != nil || len(got.Sends) != 1 {
		t.Errorf("choice_sends: %v", got.Sends)
	}
	if b, _ := os.ReadFile(e.s.choicesPath()); strings.Contains(string(b), `"old"`) || !strings.Contains(string(b), `"sync"`) {
		t.Errorf("on disk: %s", b)
	}
}
