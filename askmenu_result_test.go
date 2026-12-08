package main

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestAskSubmissionConfirmation(t *testing.T) {
	for _, n := range []int{1, 4} {
		for _, tc := range []struct {
			name                     string
			closed, receipt, success bool
			review                   bool
		}{
			{name: "pane acknowledgement", closed: true, success: true},
			{name: "transcript while pane is stale", receipt: true, success: true},
			{name: "final key did not land"},
			{name: "transcript after review submit", review: true, receipt: true, success: true},
			{name: "review submit did not land", review: true},
		} {
			keys := n
			if tc.review {
				if n == 1 { // a single-select page has no review
					continue
				}
				keys++
			}
			t.Run(fmt.Sprintf("%d/%s", n, tc.name), func(t *testing.T) {
				fixture := fourQuestionAsk()
				questions, err := json.Marshal(fixture.Questions[:n])
				if err != nil {
					t.Fatal(err)
				}
				pending := fmt.Sprintf(`{"type":"assistant","message":{"content":[{"type":"tool_use","id":%q,"name":"AskUserQuestion","input":{"questions":%s}}]}}`, fixture.ToolUseID, questions)
				path := writeTranscript(t, t.TempDir(), "menu", pending)
				ask, ok := pendingAskFromTranscript(path)
				if !ok {
					t.Fatal("missing pending menu")
				}
				s := newAskSim(ask)
				s.single = n == 1
				io := s.io()
				send := io.text
				var stalePane string
				io.text = func(ctx context.Context, text string) error {
					stalePane = s.render()
					if !tc.success && len(s.keys)+1 == keys {
						s.keys = append(s.keys, "text:"+text)
						return nil // send-keys returned successfully, but the TUI missed it
					}
					return send(ctx, text)
				}
				render := io.pane
				reads := 0
				io.pane = func(ctx context.Context) (string, error) {
					if len(s.keys) < keys {
						return render(ctx)
					}
					reads++
					if tc.closed {
						// Claude uses a non-breaking space after the bullet. The
						// acknowledgement can precede the return of the idle prompt.
						return "⏺\u00a0User answered Claude's questions:\n", nil
					}
					if tc.receipt && reads <= 2 {
						answers := make(map[string]string)
						for _, q := range ask.Questions {
							answers[q.Question] = q.Options[0].Label
						}
						b, err := json.Marshal(answers)
						if err != nil {
							t.Fatal(err)
						}
						result := fmt.Sprintf(`{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":%q}]},"toolUseResult":{"answers":%s}}`, ask.ToolUseID, b)
						if reads == 1 {
							result = result[:len(result)/2] // transcript write still in progress
						}
						mustWrite(t, path, pending+"\n"+result)
					}
					return stalePane, nil
				}
				done, cleared, err := answerAsk(context.Background(), io, ask, pickFirsts(n))
				if done != n || cleared != tc.success || (err == nil) != tc.success || len(s.keys) != keys {
					t.Fatalf("done=%d cleared=%v err=%v keys=%v", done, cleared, err, s.keys)
				}
			})
		}
	}
}

func TestAskTranscriptReceipt(t *testing.T) {
	ask := fourQuestionAsk()
	picks := pickFirsts(4)
	var pairs []string
	for _, q := range ask.Questions {
		pairs = append(pairs, fmt.Sprintf(`"%s"="%s"`, q.Question, q.Options[0].Label))
	}
	content, _ := json.Marshal("User has answered your questions: " + strings.Join(pairs, ", "))
	receipt := fmt.Sprintf(`{"type":"user","isSidechain":false,"message":{"content":[{"type":"tool_result","tool_use_id":%q,"is_error":false,"content":%s}]}}`, ask.ToolUseID, content)
	if !ask.matchesResult([]byte(receipt), picks) {
		t.Fatal("missed matching text-only result")
	}
	for _, bad := range []string{
		strings.Replace(receipt, ask.ToolUseID, "another-call", 1),
		strings.Replace(receipt, `"isSidechain":false`, `"isSidechain":true`, 1),
		strings.Replace(receipt, `"is_error":false`, `"is_error":true`, 1),
		strings.Replace(receipt, "Alpha 4", "Beta 4", 1),
	} {
		if ask.matchesResult([]byte(bad), picks) {
			t.Errorf("accepted unrelated, failed or mismatched result: %s", bad)
		}
	}
}
