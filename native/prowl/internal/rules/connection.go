package rules

import (
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"roar.app/prowl/internal/ipc"
)

// Connection rules.
//
// A rule whose protocols are all connection protocols — tcp, udp, quic, dns —
// decides what happens to a connection or a DNS query before any HTTP exists:
// relay it blind (passthrough), refuse it (block, abort), send it elsewhere
// (redirect), or for DNS answer it (mock). HTTP rules never see these
// connections and connection rules never see HTTP exchanges; a rule that
// mixed the two would mean different things in each place, so it is refused.
//
// What a connection rule can match on is what a connection exposes: the host
// (the TLS or QUIC server name, the DNS question's name, or the address) and
// an address of the form `<protocol>://<host>:<port>/` — for DNS
// `dns://<name>/<type>` — so a URL glob can select a port or a record type.

// Connection protocols.
const (
	ConnTCP  = "tcp"
	ConnUDP  = "udp"
	ConnQUIC = "quic"
	ConnDNS  = "dns"
)

var connectionProtocols = map[string]bool{ConnTCP: true, ConnUDP: true, ConnQUIC: true, ConnDNS: true}

// httpProtocols are the protocols an HTTP rule may name.
var httpProtocols = map[string]bool{ipc.ProtoHTTP1: true, ipc.ProtoHTTP2: true, ipc.ProtoHTTP3: true}

// IsConnectionRule reports a rule that applies to connections, not exchanges.
func IsConnectionRule(protocols []string) bool {
	if len(protocols) == 0 {
		return false
	}
	for _, protocol := range protocols {
		if !connectionProtocols[protocol] {
			return false
		}
	}
	return true
}

// checkProtocols refuses an unknown protocol and a rule that mixes HTTP and
// connection protocols.
func checkProtocols(protocols []string) error {
	var connection, http bool
	for _, protocol := range protocols {
		switch {
		case connectionProtocols[protocol]:
			connection = true
		case httpProtocols[protocol]:
			http = true
		default:
			return ruleErrorf("%q is not a protocol a rule can match.", protocol)
		}
	}
	if connection && http {
		return ruleErrorf("A rule matches either HTTP exchanges (http/1.1, http/2, http/3) or connections (tcp, udp, quic, dns), not both. Split it into two rules.")
	}
	return nil
}

// checkConnectionRule refuses what a connection rule cannot do.
func checkConnectionRule(rule ipc.Rule) error {
	if rule.Stage != StageRequest {
		return ruleErrorf("A connection rule (tcp, udp, quic, dns) runs when the connection opens, so it belongs to the request stage.")
	}
	match := rule.Match
	if len(match.Methods) > 0 || match.Header != nil || len(match.Status) > 0 || match.BodyContains != nil {
		return ruleErrorf("A connection rule can match only hosts and the address; methods, headers, statuses and bodies belong to HTTP rules.")
	}
	dns := false
	for _, protocol := range match.Protocols {
		if protocol == ConnDNS {
			dns = true
		}
	}
	for _, action := range rule.Actions {
		switch action.Type {
		case "passthrough", "block", "abort":
		case "redirect":
			if _, err := ParseConnectionTarget(action.To); err != nil {
				return err
			}
		case "mock":
			if !dns {
				return ruleErrorf("A mock answer applies to DNS; add dns to the rule's protocols.")
			}
			if _, err := ParseDNSAnswers(derefString(action.Body)); err != nil {
				return err
			}
		default:
			return ruleErrorf("A connection rule can pass a connection through, block or abort it, redirect it, or (for DNS) answer it; %s belongs to HTTP rules.", strings.Replace(action.Type, "_", " ", 1))
		}
	}
	return nil
}

// ParseConnectionTarget reads a connection redirect's destination: an
// address and port, optionally written as `udp://`, `tcp://` or `dns://`. A
// DNS target without a port means port 53.
func ParseConnectionTarget(to string) (netip.AddrPort, error) {
	text := strings.TrimSpace(to)
	scheme := ""
	if index := strings.Index(text, "://"); index >= 0 {
		scheme = strings.ToLower(text[:index])
		text = strings.TrimSuffix(text[index+3:], "/")
	}
	if addr, err := netip.ParseAddr(strings.Trim(text, "[]")); err == nil && scheme == "dns" {
		return netip.AddrPortFrom(addr.Unmap(), 53), nil
	}
	if target, err := netip.ParseAddrPort(text); err == nil && target.Port() != 0 {
		return netip.AddrPortFrom(target.Addr().Unmap(), target.Port()), nil
	}
	if addr, err := netip.ParseAddr(strings.Trim(text, "[]")); err == nil {
		return netip.AddrPortFrom(addr.Unmap(), 53), nil
	}
	return netip.AddrPort{}, ruleErrorf("The connection redirect target %q must be an IP address and port, such as 192.0.2.10:5353 or dns://9.9.9.9.", to)
}

// ParseDNSAnswers reads a DNS mock's answers: IP addresses separated by
// commas, spaces or lines. An empty list answers with no records (NOERROR).
func ParseDNSAnswers(body string) ([]netip.Addr, error) {
	var out []netip.Addr
	for _, field := range strings.FieldsFunc(body, func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\r' || r == '\t' }) {
		addr, err := netip.ParseAddr(field)
		if err != nil {
			return nil, ruleErrorf("A DNS mock answer lists IP addresses; %q is not one.", field)
		}
		out = append(out, addr.Unmap())
	}
	return out, nil
}

func derefString(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

// ConnectionQuery is a connection or a DNS question a rule may decide.
type ConnectionQuery struct {
	// Protocol is ConnTCP, ConnUDP, ConnQUIC or ConnDNS.
	Protocol string
	// Host is the server name or the DNS question's name; empty means the
	// destination's address.
	Host string
	// Destination is where the connection was going.
	Destination netip.AddrPort
	// QType is the DNS question's type, for ConnDNS.
	QType string
}

// URL is the address a connection rule's URL pattern is matched against.
func (q ConnectionQuery) URL() string {
	host := strings.TrimSuffix(strings.ToLower(q.Host), ".")
	if host == "" {
		host = q.Destination.Addr().Unmap().String()
	}
	if q.Protocol == ConnDNS {
		return "dns://" + host + "/" + strings.ToUpper(q.QType)
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	return q.Protocol + "://" + host + ":" + strconv.Itoa(int(q.Destination.Port())) + "/"
}

// Connection verdicts.
const (
	VerdictNone        = ""
	VerdictPassthrough = "passthrough"
	VerdictBlock       = "block"
	VerdictRedirect    = "redirect"
	VerdictMock        = "mock"
)

// ConnectionVerdict is what the connection rules decided.
type ConnectionVerdict struct {
	Action   string
	Reason   string
	Redirect netip.AddrPort
	Answers  []netip.Addr
	Trace    []ipc.RuleTraceEntry
	Matched  []string
}

// Connection evaluates the connection rules for one connection or question.
// The first rule that matches and acts decides; `stop` ends evaluation as it
// does for HTTP rules.
func (e *Engine) Connection(query ConnectionQuery) ConnectionVerdict {
	e.mu.RLock()
	snapshot := e.rules
	e.mu.RUnlock()
	verdict := ConnectionVerdict{Trace: []ipc.RuleTraceEntry{}, Matched: []string{}}
	host := strings.TrimSuffix(strings.ToLower(query.Host), ".")
	if host == "" {
		host = query.Destination.Addr().Unmap().String()
	}
	address := query.URL()
	for _, rule := range snapshot {
		if rule.Stage != StageRequest || !IsConnectionRule(rule.protocols) || !containsString(rule.protocols, query.Protocol) {
			continue
		}
		entry := ipc.RuleTraceEntry{RuleID: rule.ID, Name: rule.Name, Reasons: []string{}, Actions: []string{}}
		if !rule.IsEnabled() {
			entry.Reasons = append(entry.Reasons, "Rule is disabled.")
			verdict.Trace = append(verdict.Trace, entry)
			continue
		}
		matches := true
		if rule.url != nil {
			ok := rule.url.test(address)
			entry.Reasons = append(entry.Reasons, fmt.Sprintf("Address %s %s %s.", address, matchesOrNot(ok), rule.url.describe))
			matches = matches && ok
		}
		if len(rule.hosts) > 0 {
			ok := false
			described := make([]string, 0, len(rule.hosts))
			for _, candidate := range rule.hosts {
				described = append(described, candidate.describe)
				if candidate.test(host) {
					ok = true
				}
			}
			entry.Reasons = append(entry.Reasons, fmt.Sprintf("Host %s %s %s.", host, matchesOrNot(ok), strings.Join(described, " or ")))
			matches = matches && ok
		}
		entry.Reasons = append(entry.Reasons, fmt.Sprintf("Protocol %s is one of %s.", query.Protocol, strings.Join(rule.protocols, ", ")))
		if !matches {
			verdict.Trace = append(verdict.Trace, entry)
			continue
		}
		entry.Matched = true
		for _, action := range rule.Actions {
			switch action.Type {
			case "passthrough":
				verdict.Action = VerdictPassthrough
				entry.Actions = append(entry.Actions, "Relayed without decryption or inspection.")
			case "block", "abort":
				verdict.Action = VerdictBlock
				verdict.Reason = derefString(action.Reason)
				if verdict.Reason == "" {
					verdict.Reason = "Blocked by the network rule " + rule.Name + "."
				}
				entry.Actions = append(entry.Actions, "Blocked the "+query.Protocol+" connection.")
				if query.Protocol == ConnDNS {
					entry.Actions[len(entry.Actions)-1] = "Answered the DNS query with NXDOMAIN."
				}
			case "redirect":
				target, err := ParseConnectionTarget(action.To)
				if err != nil {
					entry.Actions = append(entry.Actions, "Skipped the redirect: "+err.Error())
					continue
				}
				verdict.Action = VerdictRedirect
				verdict.Redirect = target
				entry.Actions = append(entry.Actions, "Redirected to "+target.String()+".")
			case "mock":
				answers, err := ParseDNSAnswers(derefString(action.Body))
				if err != nil {
					entry.Actions = append(entry.Actions, "Skipped the mock: "+err.Error())
					continue
				}
				verdict.Action = VerdictMock
				verdict.Answers = answers
				entry.Actions = append(entry.Actions, fmt.Sprintf("Answered the DNS query with %d mocked address(es).", len(answers)))
			}
			if verdict.Action != VerdictNone {
				break
			}
		}
		verdict.Trace = append(verdict.Trace, entry)
		if verdict.Action != VerdictNone {
			verdict.Matched = append(verdict.Matched, rule.Name)
			break
		}
		if rule.Stop {
			break
		}
	}
	return verdict
}

// HostOf returns host without a port, for a Host-like value.
func HostOf(value string) string {
	if host, _, err := net.SplitHostPort(value); err == nil {
		return host
	}
	return value
}
