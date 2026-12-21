// pa-tsnet — Rex-style embedded Tailscale for PA (no Funnel).
//
// Joins the user's tailnet as its own node (no system Tailscale install),
// serves HTTPS on the tailnet via ListenTLS, and reverse-proxies to pa-server
// on localhost. A loopback control API exposes auth URL + status for PA Host.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"crypto/tls"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/tsnet"
)

const defaultControlAddr = "127.0.0.1:8793"

type Status struct {
	OK              bool   `json:"ok"`
	Installed       bool   `json:"installed"` // always true once this process runs
	Running         bool   `json:"running"`
	BackendState    string `json:"backendState,omitempty"`
	DNSName         string `json:"dnsName,omitempty"`
	IPv4            string `json:"ipv4,omitempty"`
	HTTPSAvailable  bool   `json:"httpsAvailable"`
	Serving         bool   `json:"serving"`
	Ready           bool   `json:"ready"`
	AuthURL         string `json:"authUrl,omitempty"`
	PublicURL       string `json:"publicUrl,omitempty"`
	Hostname        string `json:"hostname"`
	Target          string `json:"target"`
	Error           string `json:"error,omitempty"`
	NeedsLogin      bool   `json:"needsLogin"`
	NeedsHTTPS      bool   `json:"needsHttps"`
	NeedsMagicDNS   bool   `json:"needsMagicDns"`
}

type app struct {
	hostname string
	target   string
	stateDir string
	statusPath string

	mu     sync.RWMutex
	status Status
}

func main() {
	hostname := flag.String("hostname", envOr("PA_TSNET_HOSTNAME", defaultHostname()), "tailnet hostname for this PA node")
	target := flag.String("target", envOr("PA_TSNET_TARGET", "http://127.0.0.1:8788"), "local PA origin to proxy")
	control := flag.String("control", envOr("PA_TSNET_CONTROL", defaultControlAddr), "loopback control listen addr")
	stateDir := flag.String("state-dir", envOr("PA_TSNET_STATE_DIR", defaultStateDir()), "tsnet state directory")
	verbose := flag.Bool("v", false, "verbose tsnet logs")
	flag.Parse()

	if err := os.MkdirAll(*stateDir, 0o700); err != nil {
		log.Fatalf("state dir: %v", err)
	}

	a := &app{
		hostname:   *hostname,
		target:     *target,
		stateDir:   *stateDir,
		statusPath: filepath.Join(filepath.Dir(*stateDir), "tsnet-status.json"),
	}
	a.setStatus(Status{
		OK:        true,
		Installed: true,
		Hostname:  *hostname,
		Target:    *target,
		BackendState: "Starting",
	})

	mux := http.NewServeMux()
	mux.HandleFunc("/status", a.handleStatus)
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	if err := rejectNonLoopbackControl(*control); err != nil {
		log.Fatalf("%v", err)
	}
	controlLn, err := net.Listen("tcp", *control)
	if err != nil {
		log.Fatalf("control listen %s: %v", *control, err)
	}
	log.Printf("pa-tsnet control on http://%s", *control)

	go func() {
		if err := http.Serve(controlLn, mux); err != nil {
			log.Printf("control server: %v", err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := a.runTailnet(ctx, *verbose); err != nil && ctx.Err() == nil {
		a.setStatus(Status{
			OK:           false,
			Installed:    true,
			Hostname:     *hostname,
			Target:       *target,
			Error:        err.Error(),
			BackendState: "Error",
		})
		log.Fatalf("tailnet: %v", err)
	}
}

func (a *app) runTailnet(ctx context.Context, verbose bool) error {
	srv := &tsnet.Server{
		Hostname: a.hostname,
		Dir:      a.stateDir,
	}
	// Auth URL is exposed on /status for Host; avoid flooding the journal.
	srv.Logf = func(format string, args ...any) {
		msg := fmt.Sprintf(format, args...)
		if !verbose && (strings.Contains(msg, "login.tailscale.com") ||
			strings.Contains(msg, "TS_AUTHKEY") ||
			strings.Contains(msg, "AuthURL")) {
			return
		}
		if verbose {
			log.Print(msg)
		}
	}
	defer srv.Close()

	if err := srv.Start(); err != nil {
		return fmt.Errorf("tsnet start: %w", err)
	}

	lc, err := srv.LocalClient()
	if err != nil {
		return fmt.Errorf("local client: %w", err)
	}

	// Poll until Running (and surface AuthURL for Host).
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		st, err := lc.Status(ctx)
		if err != nil {
			a.patchStatus(func(s *Status) {
				s.Error = err.Error()
			})
			time.Sleep(800 * time.Millisecond)
			continue
		}

		dns := ""
		ipv4 := ""
		httpsCap := false
		if st.Self != nil {
			dns = strings.TrimSuffix(st.Self.DNSName, ".")
			for _, ip := range st.Self.TailscaleIPs {
				if ip.Is4() {
					ipv4 = ip.String()
					break
				}
			}
			if st.Self.CapMap != nil {
				_, httpsCap = st.Self.CapMap["https"]
			}
		}

		backend := string(st.BackendState)
		running := backend == "Running"
		needsLogin := backend == "NeedsLogin" || (st.AuthURL != "" && !running)
		magicOK := dns != ""
		// Require CapMap "https" so Host can prompt for the DNS admin toggle
		// before ListenTLS (same one-time MagicDNS/HTTPS setup as Rex).
		httpsOK := httpsCap

		a.setStatus(Status{
			OK:             true,
			Installed:      true,
			Running:        running,
			BackendState:   backend,
			DNSName:        dns,
			IPv4:           ipv4,
			HTTPSAvailable: httpsOK,
			Serving:        false,
			Ready:          false, // flipped once ListenTLS is up
			AuthURL:        st.AuthURL,
			PublicURL:      publicURL(dns),
			Hostname:       a.hostname,
			Target:         a.target,
			NeedsLogin:     needsLogin,
			NeedsHTTPS:     running && magicOK && !httpsCap,
			NeedsMagicDNS:  running && !magicOK,
		})

		if running && magicOK && httpsOK {
			break
		}
		time.Sleep(800 * time.Millisecond)
	}

	targetURL, err := url.Parse(a.target)
	if err != nil {
		return fmt.Errorf("parse target: %w", err)
	}

	ln, err := srv.ListenTLS("tcp", ":443")
	if err != nil {
		a.patchStatus(func(s *Status) {
			s.Error = err.Error()
			s.NeedsHTTPS = true
			s.Ready = false
		})
		return fmt.Errorf("ListenTLS: %w", err)
	}
	defer ln.Close()

	a.patchStatus(func(s *Status) {
		s.Serving = true
		s.Ready = s.Running && s.DNSName != "" && s.HTTPSAvailable
		s.Error = ""
		s.NeedsHTTPS = false
		s.NeedsLogin = false
	})
	log.Printf("pa-tsnet serving https://%s → %s (tailnet only, no Funnel)", a.currentDNS(), a.target)

	proxy := &httputil.ReverseProxy{
		Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(targetURL)
			// Preserve the inbound (MagicDNS) Host: pa-server decides the
			// device-cookie `Secure` flag from it, and pairing/SSE behaviour
			// must see the HTTPS origin the phone actually used, not the
			// loopback backend. SetXForwarded already records the original
			// Host in X-Forwarded-Host / X-Forwarded-Proto.
			r.Out.Host = r.In.Host
			r.SetXForwarded()
		},
		// SSE: flush every write immediately instead of buffering. Without
		// this the phone's /events feed stalls behind proxy buffers and
		// the PWA sits on "Reconnecting…" despite a healthy backend.
		FlushInterval: -1,
	}

	// Edge request log: shows exactly what each client (e.g. the phone) asks
	// for — method, Host, path, and user agent — so delivery problems at the
	// tailnet edge are visible without request logging inside pa-server.
	logged := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.Printf("pa-tsnet %s %s%s from %s ua=%q", r.Method, r.Host, r.URL.RequestURI(), r.RemoteAddr, r.UserAgent())
		proxy.ServeHTTP(w, r)
	})

	// Disable HTTP/2 on this hop: tsnet's ListenTLS negotiates HTTP/1.1
	// framing for the tailnet listener, and iOS Home Screen PWAs are
	// unreliable with HTTP/2 SSE through proxies. TLSNextProto empty
	// keeps the hop HTTP/1.1 end to end.
	server := &http.Server{Handler: logged, TLSNextProto: make(map[string]func(*http.Server, *tls.Conn, http.Handler))}
	errCh := make(chan error, 1)
	go func() {
		errCh <- server.Serve(ln)
	}()

	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdownCtx)
		return ctx.Err()
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			return err
		}
		return nil
	}
}

func (a *app) handleStatus(w http.ResponseWriter, _ *http.Request) {
	a.mu.RLock()
	st := a.status
	a.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(st)
}

func (a *app) setStatus(st Status) {
	a.mu.Lock()
	a.status = st
	a.mu.Unlock()
	a.writeStatusFile(st)
}

func (a *app) patchStatus(fn func(*Status)) {
	a.mu.Lock()
	fn(&a.status)
	st := a.status
	a.mu.Unlock()
	a.writeStatusFile(st)
}

func (a *app) currentDNS() string {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.status.DNSName
}

func (a *app) writeStatusFile(st Status) {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	tmp := a.statusPath + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return
	}
	_ = os.Rename(tmp, a.statusPath)
}

func publicURL(dns string) string {
	dns = strings.TrimSuffix(strings.TrimSpace(dns), ".")
	if dns == "" {
		return ""
	}
	return "https://" + dns
}

func defaultHostname() string {
	h, err := os.Hostname()
	if err != nil || h == "" {
		return "pa"
	}
	if i := strings.IndexByte(h, '.'); i > 0 {
		h = h[:i]
	}
	h = strings.ToLower(h)
	var b strings.Builder
	for _, r := range h {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	short := strings.Trim(b.String(), "-")
	if short == "" {
		return "pa"
	}
	return "pa-" + short
}

func defaultStateDir() string {
	if xdg := os.Getenv("XDG_STATE_HOME"); xdg != "" {
		return filepath.Join(xdg, "pa", "tsnet")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", "pa-tsnet-state")
	}
	return filepath.Join(home, ".local", "state", "pa", "tsnet")
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

// Control API exposes Tailscale AuthURL; refuse WAN binds unless explicitly opted in.
func rejectNonLoopbackControl(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	host = strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	switch host {
	case "", "localhost", "127.0.0.1", "::1":
		return nil
	}
	if os.Getenv("PA_ALLOW_REMOTE_BIND") == "1" {
		log.Printf("warning: pa-tsnet control on non-loopback %s (PA_ALLOW_REMOTE_BIND=1)", addr)
		return nil
	}
	return fmt.Errorf(
		"refusing non-loopback control listen %q: use 127.0.0.1:8793 or set PA_ALLOW_REMOTE_BIND=1",
		addr,
	)
}
