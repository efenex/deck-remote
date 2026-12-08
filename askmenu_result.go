package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"strings"
)

// Follow only records appended to the transcript that supplied the card.
// Leave a partial JSONL record at its offset for the next poll.
func (ask pendingAsk) recordedAnswers(picks []askPick) func() bool {
	offset := ask.offset
	return func() bool {
		f, err := os.Open(ask.transcript)
		if err != nil {
			return false
		}
		defer f.Close()
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return false
		}
		r := bufio.NewReader(f)
		for {
			line, err := r.ReadBytes('\n')
			if bytes.Contains(line, toolResult) && ask.matchesResult(line, picks) {
				return true
			}
			if err != nil {
				return false
			}
			offset += int64(len(line))
		}
	}
}

func (ask pendingAsk) matchesResult(line []byte, picks []askPick) bool {
	var rec struct {
		askRecord
		Result json.RawMessage `json:"toolUseResult"`
	}
	if json.Unmarshal(line, &rec) != nil || rec.Type != "user" || rec.IsSidechain {
		return false
	}
	var blocks []struct {
		Type    string          `json:"type"`
		ID      string          `json:"tool_use_id"`
		Error   bool            `json:"is_error"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(rec.Message.Content, &blocks) != nil {
		return false
	}
	for _, block := range blocks {
		if block.Type != "tool_result" || block.ID != ask.ToolUseID || block.Error {
			continue
		}
		var result struct {
			Answers map[string]string `json:"answers"`
		}
		_ = json.Unmarshal(rec.Result, &result)
		var receipt string
		if result.Answers == nil {
			if json.Unmarshal(block.Content, &receipt) != nil {
				receipt = assistantText(block.Content)
			}
			if !strings.HasPrefix(receipt, "The user answered:") && !strings.HasPrefix(receipt, "User has answered your questions:") {
				continue
			}
		}
		for i, q := range ask.Questions {
			if !picks[i].matchesRecorded(q, result.Answers, receipt) {
				return false
			}
		}
		return true
	}
	return false
}

func (p askPick) matchesRecorded(q askQuestion, answers map[string]string, receipt string) bool {
	want := strings.Join(p.labels(q), ", ")
	if answers != nil {
		got, ok := answers[q.Question]
		return ok && (got == want || (q.MultiSelect && multiReviewMatches(got, q, p)))
	}
	// Text-only receipts quote each question (or header) and answer. A
	// permutation of the multi-select labels has the same byte length.
	for _, key := range []string{q.Question, q.Header} {
		_, rest, found := strings.Cut(receipt, `"`+key+`"="`)
		if found && len(rest) > len(want) && rest[len(want)] == '"' {
			got := rest[:len(want)]
			if got == want || (q.MultiSelect && multiReviewMatches(got, q, p)) {
				return true
			}
		}
	}
	return false
}
