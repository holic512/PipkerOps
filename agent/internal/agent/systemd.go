// @file systemd.go
// @project PipkerOps
// @module agent/systemd-direct
// @description systemd HTTPS 查询、即时生命周期控制及受审计操作日志。
// @logic 查询合并 list-units 与 list-unit-files；写操作校验白名单并复用持久化操作 journal，确保断线可对账。
// @dependencies HTTPS, systemctl, journalctl, private journal
// @index_tags systemd, direct, service, operation-log
// @author holic512
package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

type SystemdService struct {
	Name          string `json:"name"`
	LoadState     string `json:"loadState"`
	ActiveState   string `json:"activeState"`
	SubState      string `json:"subState"`
	UnitFileState string `json:"unitFileState"`
	Description   string `json:"description"`
	MainPID       *int   `json:"mainPid,omitempty"`
	ExitCode      *int   `json:"exitCode,omitempty"`
	Result        string `json:"result,omitempty"`
	FragmentPath  string `json:"fragmentPath,omitempty"`
}

type systemdQueryParams struct {
	Name string `json:"name"`
	Tail int    `json:"tail"`
}

type systemdActionParams struct {
	Name   string `json:"name"`
	Action string `json:"action"`
}

func systemdReadMethod(method string) bool {
	switch method {
	case "systemd.list", "systemd.inspect", "systemd.logs":
		return true
	}
	return false
}

func systemdWriteMethod(method string) bool {
	return method == "systemd.action"
}

func validSystemdAction(action string) bool {
	switch action {
	case "start", "stop", "restart", "reload", "enable", "disable":
		return true
	}
	return false
}

func (c *Client) handleSystemd(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/v1/systemd/operations/") {
		c.handleDirectOperationGet(w, r, "/v1/systemd/operations/")
		return
	}
	if r.Method != http.MethodPost || (r.URL.Path != "/v1/systemd/query" && r.URL.Path != "/v1/systemd/operations") {
		http.NotFound(w, r)
		return
	}
	input, ok := decodeDirectRequest(w, r)
	if !ok {
		return
	}
	if r.URL.Path == "/v1/systemd/query" {
		if !systemdReadMethod(input.Method) {
			dockerError(w, 400, errors.New("unsupported systemd query"))
			return
		}
		c.runDirectQuery(w, r, func(queryCtx context.Context) (any, error) {
			return c.executor.querySystemd(queryCtx, input.Method, input.Params)
		})
		return
	}
	if !systemdWriteMethod(input.Method) || !dockerOperationID.MatchString(input.ID) {
		dockerError(w, 400, errors.New("invalid systemd operation"))
		return
	}
	var p systemdActionParams
	if err := json.Unmarshal(input.Params, &p); err != nil {
		dockerError(w, 400, err)
		return
	}
	if !serviceName.MatchString(p.Name) {
		dockerError(w, 400, errors.New("invalid systemd service name"))
		return
	}
	if !validSystemdAction(p.Action) {
		dockerError(w, 400, errors.New("unsupported systemd action"))
		return
	}
	c.startDirectOperation(ctx, w, input)
}

func (e *Executor) querySystemd(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var p systemdQueryParams
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &p); err != nil {
			return nil, err
		}
	}
	switch method {
	case "systemd.inspect":
		if !serviceName.MatchString(p.Name) {
			return nil, errors.New("invalid systemd service name")
		}
	case "systemd.logs":
		if !serviceName.MatchString(p.Name) {
			return nil, errors.New("invalid systemd service name")
		}
		if p.Tail == 0 {
			p.Tail = 200
		}
		if p.Tail < 1 || p.Tail > 5000 {
			return nil, errors.New("tail must be between 1 and 5000")
		}
	case "systemd.list":
	default:
		return nil, fmt.Errorf("unsupported systemd query: %s", method)
	}
	if runtime.GOOS != "linux" {
		return nil, fmt.Errorf("%s requires Linux; this agent runs %s", method, runtime.GOOS)
	}
	switch method {
	case "systemd.list":
		return querySystemdList(ctx)
	case "systemd.inspect":
		return querySystemdInspect(ctx, p.Name)
	case "systemd.logs":
		return querySystemdLogs(ctx, p.Name, p.Tail)
	default:
		return nil, fmt.Errorf("unsupported systemd query: %s", method)
	}
}

func querySystemdList(ctx context.Context) (any, error) {
	unitsOut, unitsErrOut, err := runCommandOutput(ctx, nil, "systemctl", "list-units", "--type=service", "--all", "--no-pager", "--output=json")
	if err != nil {
		return nil, fmt.Errorf("%w: %s", err, strings.TrimSpace(unitsOut+"\n"+unitsErrOut))
	}
	var units []struct {
		Unit        string `json:"unit"`
		Load        string `json:"load"`
		Active      string `json:"active"`
		Sub         string `json:"sub"`
		Description string `json:"description"`
	}
	if err := json.Unmarshal([]byte(unitsOut), &units); err != nil {
		return nil, fmt.Errorf("systemd list-units JSON output could not be decoded: %w", err)
	}
	filesOut, filesErrOut, err := runCommandOutput(ctx, nil, "systemctl", "list-unit-files", "--type=service", "--no-pager", "--output=json")
	if err != nil {
		return nil, fmt.Errorf("%w: %s", err, strings.TrimSpace(filesOut+"\n"+filesErrOut))
	}
	var unitFiles []struct {
		UnitFile string `json:"unit_file"`
		Unit     string `json:"unit"`
		State    string `json:"state"`
	}
	if err := json.Unmarshal([]byte(filesOut), &unitFiles); err != nil {
		return nil, fmt.Errorf("systemd list-unit-files JSON output could not be decoded: %w", err)
	}
	byName := map[string]*SystemdService{}
	for _, u := range units {
		if u.Unit == "" {
			continue
		}
		byName[u.Unit] = &SystemdService{
			Name:        u.Unit,
			LoadState:   u.Load,
			ActiveState: u.Active,
			SubState:    u.Sub,
			Description: u.Description,
		}
	}
	for _, f := range unitFiles {
		name := f.UnitFile
		if name == "" {
			name = f.Unit
		}
		if name == "" {
			continue
		}
		if existing, ok := byName[name]; ok {
			existing.UnitFileState = f.State
			continue
		}
		byName[name] = &SystemdService{
			Name:          name,
			LoadState:     "unloaded",
			ActiveState:   "inactive",
			SubState:      "dead",
			UnitFileState: f.State,
		}
	}
	services := make([]SystemdService, 0, len(byName))
	for _, svc := range byName {
		services = append(services, *svc)
	}
	sort.Slice(services, func(i, j int) bool {
		return services[i].Name < services[j].Name
	})
	return map[string]any{"services": services}, nil
}

func querySystemdInspect(ctx context.Context, name string) (any, error) {
	if !serviceName.MatchString(name) {
		return nil, errors.New("invalid systemd service name")
	}
	stdout, stderr, err := runCommandOutput(
		ctx,
		nil,
		"systemctl",
		"show",
		"--no-pager",
		"--property=Id,LoadState,ActiveState,SubState,UnitFileState,MainPID,ExecMainStatus,Result,Description,FragmentPath",
		"--",
		name,
	)
	if err != nil {
		return nil, fmt.Errorf("%w: %s", err, strings.TrimSpace(stdout+"\n"+stderr))
	}
	svc := SystemdService{Name: name}
	for _, rawLine := range strings.Split(stdout, "\n") {
		line := strings.TrimRight(rawLine, "\r")
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		switch key {
		case "Id":
			if value != "" {
				svc.Name = value
			}
		case "LoadState":
			svc.LoadState = value
		case "ActiveState":
			svc.ActiveState = value
		case "SubState":
			svc.SubState = value
		case "UnitFileState":
			svc.UnitFileState = value
		case "Description":
			svc.Description = value
		case "Result":
			svc.Result = value
		case "FragmentPath":
			svc.FragmentPath = value
		case "MainPID":
			if pid, convErr := strconv.Atoi(value); convErr == nil {
				svc.MainPID = &pid
			}
		case "ExecMainStatus":
			if code, convErr := strconv.Atoi(value); convErr == nil {
				svc.ExitCode = &code
			}
		}
	}
	if svc.LoadState == "" {
		return nil, errors.New("unexpected systemctl show output")
	}
	return map[string]any{"unit": svc}, nil
}

func querySystemdLogs(ctx context.Context, name string, tail int) (any, error) {
	if !serviceName.MatchString(name) {
		return nil, errors.New("invalid systemd service name")
	}
	if tail == 0 {
		tail = 200
	}
	if tail < 1 || tail > 5000 {
		return nil, errors.New("tail must be between 1 and 5000")
	}
	output, err := runCommand(ctx, nil, "journalctl", "-u", name, "-n", strconv.Itoa(tail), "--no-pager", "--output=short-iso")
	if err != nil {
		return nil, fmt.Errorf("%w: %s", err, output)
	}
	return map[string]any{"output": output, "truncated": len(output) >= maxOutput}, nil
}
