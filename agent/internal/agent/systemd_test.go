package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestSystemdHTTPSQueryBoundaryAndLinuxGuard(t *testing.T) {
	f := newServerFixture(t)
	for _, body := range []string{
		`{"method":"shell.exec","params":{"script":"id"}}`,
		`{"method":"systemd.action","params":{"name":"nginx.service","action":"restart"}}`,
		`{"method":"systemd.list"} {}`,
	} {
		response := f.request(t, "POST", "/v1/systemd/query", strings.NewReader(body))
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("systemd query accepted invalid method/body %s: %d", body, response.StatusCode)
		}
	}
	for _, body := range []string{
		`{"method":"systemd.inspect","params":{"name":"--invalid"}}`,
		`{"method":"systemd.logs","params":{"name":"../bad","tail":100}}`,
		`{"method":"systemd.logs","params":{"name":"nginx.service","tail":99999}}`,
	} {
		response := f.request(t, "POST", "/v1/systemd/query", strings.NewReader(body))
		if response.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("systemd query accepted invalid params %s: %d", body, response.StatusCode)
		}
	}
	if runtime.GOOS != "linux" {
		response := f.request(t, "POST", "/v1/systemd/query", strings.NewReader(`{"method":"systemd.list","params":{}}`))
		if response.StatusCode != http.StatusUnprocessableEntity {
			t.Fatalf("expected non-Linux rejection, got %d", response.StatusCode)
		}
		var payload map[string]string
		if err := json.NewDecoder(response.Body).Decode(&payload); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(payload["error"], "requires Linux") {
			t.Fatalf("expected Linux guard error, got %q", payload["error"])
		}
	}
	response, err := f.http.Post(f.server.URL+"/v1/systemd/query", "application/json", strings.NewReader(`{"method":"systemd.list"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("systemd endpoint accepted missing key: %d", response.StatusCode)
	}
}

func TestSystemdOperationsValidationIdempotencyAndReplay(t *testing.T) {
	f := newServerFixture(t)
	id := "6f9d2c7a-8e34-4a5b-9f2c-1e74a5c1d0b2"
	for _, bad := range []string{
		`{"id":"` + id + `","method":"docker.action","params":{"id":"x","action":"start"}}`,
		`{"id":"` + id + `","method":"systemd.action","params":{"name":"--bad","action":"restart"}}`,
		`{"id":"` + id + `","method":"systemd.action","params":{"name":"nginx.service","action":"destroy"}}`,
		`{"id":"not-a-uuid","method":"systemd.action","params":{"name":"nginx.service","action":"restart"}}`,
	} {
		response := f.request(t, "POST", "/v1/systemd/operations", strings.NewReader(bad))
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("systemd operation accepted invalid payload %s: %d", bad, response.StatusCode)
		}
	}

	dir := t.TempDir()
	trace := filepath.Join(dir, "systemctl.trace")
	t.Setenv("PKO_SYSTEMD_TRACE", trace)
	systemctlMock := `#!/bin/sh
printf '%s\n' "$*" >> "$PKO_SYSTEMD_TRACE"
printf 'restarted ok\n'
`
	if err := os.WriteFile(filepath.Join(dir, "systemctl"), []byte(systemctlMock), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	body := `{"id":"` + id + `","method":"systemd.action","params":{"name":"nginx.service","action":"restart"}}`
	response := f.request(t, "POST", "/v1/systemd/operations", strings.NewReader(body))
	if response.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", response.StatusCode)
	}
	var snapshot dockerSnapshot
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var err error
		snapshot, err = f.client.docker.snapshot(id)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.Status != "RUNNING" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if runtime.GOOS == "linux" {
		if snapshot.Status != "SUCCEEDED" {
			t.Fatalf("expected SUCCEEDED on Linux, got %#v", snapshot)
		}
	} else {
		if snapshot.Status != "FAILED" || !strings.Contains(snapshot.Error, "requires Linux") {
			t.Fatalf("expected non-Linux FAILED snapshot, got %#v", snapshot)
		}
	}

	// Idempotent repeat returns stored snapshot without re-executing
	finished := snapshot.FinishedAt
	response = f.request(t, "POST", "/v1/systemd/operations", strings.NewReader(body))
	if response.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on idempotent repeat, got %d", response.StatusCode)
	}
	var repeated dockerSnapshot
	if err := json.NewDecoder(response.Body).Decode(&repeated); err != nil {
		t.Fatal(err)
	}
	if repeated.Status != snapshot.Status || repeated.FinishedAt == nil || !finished.Equal(*repeated.FinishedAt) {
		t.Fatalf("idempotent replay altered snapshot: %#v", repeated)
	}

	// Parameter mismatch with same operation id returns 409 Conflict
	response = f.request(t, "POST", "/v1/systemd/operations", strings.NewReader(strings.Replace(body, `"restart"`, `"stop"`, 1)))
	if response.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 on reused id with changed action, got %d", response.StatusCode)
	}

	// GET reconciliation endpoint returns snapshot
	response = f.request(t, "GET", "/v1/systemd/operations/"+id, nil)
	if response.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on GET operation, got %d", response.StatusCode)
	}

	// Journal replay & ack works for systemd.action
	replayDir := filepath.Join(t.TempDir(), "docker-operations")
	j, err := newDockerJournal(replayDir)
	if err != nil {
		t.Fatal(err)
	}
	replayID := "a2c53087-d2e7-4c32-a54b-2745661f0e3a"
	if err = j.save(dockerRecord{RequestHash: "h1", Snapshot: dockerSnapshot{
		ID: replayID, Method: "systemd.action", Status: "RUNNING", StartedAt: time.Now().UTC(), Result: map[string]any{},
		Logs: []dockerLog{{Sequence: 1, Stream: "stdout", Message: "restarting"}},
	}}); err != nil {
		t.Fatal(err)
	}
	var replayed []Message
	if err = j.replay(func(message Message) error { replayed = append(replayed, message); return nil }); err != nil {
		t.Fatal(err)
	}
	if len(replayed) != 1 || replayed[0].Type != "docker.operation.result" {
		t.Fatalf("systemd operation was not reconciled: %#v", replayed)
	}
	replayedSnapshot := replayed[0].Payload.(dockerSnapshot)
	if replayedSnapshot.Status != "UNKNOWN" || replayedSnapshot.Method != "systemd.action" {
		t.Fatalf("unexpected reconciled snapshot: %#v", replayedSnapshot)
	}
}

func TestSystemdParsersWithMockCommands(t *testing.T) {
	dir := t.TempDir()
	systemctlMock := `#!/bin/sh
if [ "$1" = "list-units" ]; then
  printf '%s\n' '[{"unit":"nginx.service","load":"loaded","active":"active","sub":"running","description":"A high performance web server"},{"unit":"worker@1.service","load":"loaded","active":"failed","sub":"failed","description":"Worker 1"}]'
elif [ "$1" = "list-unit-files" ]; then
  printf '%s\n' '[{"unit_file":"nginx.service","state":"enabled"},{"unit_file":"redis-server.service","state":"disabled"}]'
elif [ "$1" = "show" ]; then
  printf 'Id=nginx.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nMainPID=1234\nExecMainStatus=0\nResult=success\nDescription=Web Server = Nginx\nFragmentPath=/lib/systemd/system/nginx.service\n'
else
  exit 2
fi
`
	journalctlMock := `#!/bin/sh
printf '2026-11-29T10:00:00+0800 host nginx[1234]: started\n'
`
	if err := os.WriteFile(filepath.Join(dir, "systemctl"), []byte(systemctlMock), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "journalctl"), []byte(journalctlMock), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	listed, err := querySystemdList(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	services := listed.(map[string]any)["services"].([]SystemdService)
	if len(services) != 3 {
		t.Fatalf("expected 3 merged services, got %#v", services)
	}
	if services[0].Name != "nginx.service" || services[0].UnitFileState != "enabled" || services[0].ActiveState != "active" {
		t.Fatalf("unexpected nginx merged entry: %#v", services[0])
	}
	if services[1].Name != "redis-server.service" || services[1].UnitFileState != "disabled" || services[1].LoadState != "unloaded" {
		t.Fatalf("unexpected disabled unit-file entry: %#v", services[1])
	}
	if services[2].Name != "worker@1.service" || services[2].ActiveState != "failed" {
		t.Fatalf("unexpected worker entry: %#v", services[2])
	}

	inspected, err := querySystemdInspect(context.Background(), "nginx.service")
	if err != nil {
		t.Fatal(err)
	}
	unit := inspected.(map[string]any)["unit"].(SystemdService)
	if unit.Name != "nginx.service" || unit.Description != "Web Server = Nginx" || unit.MainPID == nil || *unit.MainPID != 1234 || unit.ExitCode == nil || *unit.ExitCode != 0 || unit.FragmentPath != "/lib/systemd/system/nginx.service" {
		t.Fatalf("unexpected inspected unit: %#v", unit)
	}

	logs, err := querySystemdLogs(context.Background(), "nginx.service", 50)
	if err != nil {
		t.Fatal(err)
	}
	logMap := logs.(map[string]any)
	if !strings.Contains(logMap["output"].(string), "nginx[1234]: started") || logMap["truncated"].(bool) {
		t.Fatalf("unexpected logs result: %#v", logMap)
	}

	// Verify /v1/info advertises systemd-direct-v1
	f := newServerFixture(t)
	infoResp := f.request(t, "GET", "/v1/info", nil)
	if infoResp.StatusCode != http.StatusOK {
		t.Fatalf("info status: %d", infoResp.StatusCode)
	}
	var info struct {
		Capabilities []string `json:"capabilities"`
	}
	if err := json.NewDecoder(infoResp.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	foundCap := false
	for _, cap := range info.Capabilities {
		if cap == "systemd-direct-v1" {
			foundCap = true
		}
	}
	if !foundCap {
		t.Fatalf("missing systemd-direct-v1 capability: %v", info.Capabilities)
	}
}
