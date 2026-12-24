package main

// Where agent-deck keeps its data: $XDG_DATA_HOME/agent-deck (default
// ~/.local/share/agent-deck) or the older ~/.agent-deck. This mirrors
// agent-deck's internal/agentpaths/paths.go and internal/session/store_root.go.
// It has two rules, and on one host they can name different folders: one for
// hooks/, one for profiles/.
//
// Only agent-deck's data is looked up here. deck-remote's own files (stateDir,
// web-token) stay in ~/.agent-deck.

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// storeRootRetry is how long a root picked while a store could not be read
// stands before the rows are counted again.
const storeRootRetry = time.Minute

// rootPick is the root the row counts picked. A zero retryAt is final.
type rootPick struct {
	root    string
	retryAt time.Time
}

func agentDeckRoots(home string) (xdg, legacy string) {
	legacy = filepath.Join(home, ".agent-deck")
	if v := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); filepath.IsAbs(v) {
		return filepath.Join(v, "agent-deck"), legacy
	}
	return filepath.Join(home, ".local", "share", "agent-deck"), legacy
}

func pathExists(path string) (bool, error) {
	_, err := os.Stat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

// agentDeckHooksDir: the XDG folder if it has hooks/, else ~/.agent-deck if
// that has it, else XDG.
func agentDeckHooksDir(home string) (string, error) {
	xdg, legacy := agentDeckRoots(home)
	for _, root := range []string{xdg, legacy} {
		dir := filepath.Join(root, "hooks")
		if ok, err := pathExists(dir); ok || err != nil {
			return dir, err
		}
	}
	return filepath.Join(xdg, "hooks"), nil
}

// storeRoot returns the data folder that holds profiles/. Called with st.mu held.
//
//	one folder holds profiles/ (or a pre-SQLite sessions.json) -> that one
//	neither                                                    -> XDG
//	both -> XDG if profiles/.active-root is there (`agent-deck migrate-paths`),
//	        else decided by the session rows, ~/.agent-deck when they do not
//	        settle it
//
// Folders and marker are looked at on every read. The row counts are taken once
// per process, as agent-deck does. Except when a root counts as unknown (no rows
// seen and a store unreadable, e.g. locked by a writer for longer than our
// timeout): then the pick only stands for storeRootRetry.
func (st *statuslineStore) storeRoot(ctx context.Context) (string, error) {
	xdg, legacy := agentDeckRoots(st.home)
	holds := func(root string) (bool, error) {
		if ok, err := pathExists(filepath.Join(root, "profiles")); ok || err != nil {
			return ok, err
		}
		return pathExists(filepath.Join(root, "sessions.json"))
	}
	inXDG, err := holds(xdg)
	if err != nil {
		return "", err
	}
	inLegacy, err := holds(legacy)
	if err != nil {
		return "", err
	}
	if inLegacy && !inXDG {
		return legacy, nil
	}
	if !inLegacy {
		return xdg, nil
	}
	if ok, err := pathExists(filepath.Join(xdg, "profiles", ".active-root")); ok || err != nil {
		return xdg, err
	}
	key := xdg + "\x00" + legacy
	if p, ok := st.roots[key]; ok && (p.retryAt.IsZero() || time.Now().Before(p.retryAt)) {
		return p.root, nil
	}
	x, err := st.countSessions(ctx, xdg)
	if err != nil {
		return "", err
	}
	l, err := st.countSessions(ctx, legacy)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err // a count cut short says nothing: decide on a later read
	}
	root := legacy
	switch { // order as in agent-deck
	case x.empty() && !l.empty():
	case l.empty() && !x.empty():
		root = xdg
	case x.unknown() && !l.unknown():
	case l.unknown() && !x.unknown():
		root = xdg
	}
	pick := rootPick{root: root}
	if x.unknown() || l.unknown() {
		pick.retryAt = time.Now().Add(storeRootRetry)
	}
	st.roots[key] = pick
	return root, nil
}

type storeRows struct{ sessions, unreadable int }

func (r storeRows) empty() bool   { return r.sessions == 0 && r.unreadable == 0 }
func (r storeRows) unknown() bool { return r.sessions == 0 && r.unreadable > 0 }

// countSessions sums the session rows of every profile store under root.
func (st *statuslineStore) countSessions(ctx context.Context, root string) (storeRows, error) {
	var rows storeRows
	profiles := filepath.Join(root, "profiles")
	entries, err := os.ReadDir(profiles)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return rows, err
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		db := filepath.Join(profiles, e.Name(), "state.db")
		if _, err := os.Stat(db); err == nil {
			out, err := st.sqlite(ctx, "-list", "-noheader", db, "select count(*) from instances") // a sqliterc may set headers or a mode
			n, convErr := strconv.Atoi(strings.TrimSpace(string(out)))
			if err != nil || convErr != nil {
				rows.unreadable++
				continue
			}
			rows.sessions += n
		} else if fi, err := os.Stat(filepath.Join(profiles, e.Name(), "sessions.json")); err == nil && fi.Size() >= 3 {
			rows.sessions++ // not yet migrated to SQLite: agent-deck counts it as populated
		}
	}
	return rows, nil
}
