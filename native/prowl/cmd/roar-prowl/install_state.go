package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"roar.app/prowl/internal/control"
)

// recordName is the install record in the state directory.
const recordName = "install.json"

// installRecord is what an install wrote, kept beside the token so a later
// install — an upgrade, a repair, or another account's setup — extends the
// install instead of replacing it. Without it, the second account to run the
// app's setup would silently remove the first one's access, because the
// service definition is rewritten from the flags of whoever ran last.
type installRecord struct {
	Version       string   `json:"version"`
	Binary        string   `json:"binary"`
	Endpoint      string   `json:"endpoint"`
	PeerUIDs      []uint32 `json:"peerUids,omitempty"`
	PeerGIDs      []uint32 `json:"peerGids,omitempty"`
	PeerAccounts  []string `json:"peerAccounts,omitempty"`
	InstallGroup  bool     `json:"installGroup,omitempty"`
	Signature     policy   `json:"peerSignature"`
	InstalledAt   string   `json:"installedAt"`
	UpdatedAt     string   `json:"updatedAt"`
	PriorVersions []string `json:"priorVersions,omitempty"`
}

// policy is the release signing gate as a file: the identity that signed this
// build, written at packaging time so every installer — NSIS, the macOS
// package, the Linux packages and the app's own setup — passes the same policy
// without each one learning a set of flags.
type policy struct {
	RequirePeerSignature bool     `json:"requirePeerSignature"`
	Thumbprints          []string `json:"thumbprints,omitempty"`
	TeamIDs              []string `json:"teamIds,omitempty"`
}

func (p policy) signature() control.SignaturePolicy {
	return control.SignaturePolicy{
		Require:     p.RequirePeerSignature,
		Thumbprints: append([]string(nil), p.Thumbprints...),
		TeamIDs:     append([]string(nil), p.TeamIDs...),
	}
}

func policyOf(signature control.SignaturePolicy) policy {
	return policy{
		RequirePeerSignature: signature.Require,
		Thumbprints:          append([]string(nil), signature.Thumbprints...),
		TeamIDs:              append([]string(nil), signature.TeamIDs...),
	}
}

// maxPolicyFile bounds the policy file, which is a few lines of JSON.
const maxPolicyFile = 16 << 10

// loadPolicyFile reads the packaging-time policy. A policy that requires a
// signature names at least one identity, or it is refused: an install that
// admitted nothing would be a broken install, not a secure one.
func loadPolicyFile(path string) (policy, error) {
	info, err := os.Stat(path)
	if err != nil {
		return policy{}, fmt.Errorf("reading the policy file: %w", err)
	}
	if info.Size() > maxPolicyFile {
		return policy{}, fmt.Errorf("the policy file %s is larger than %d bytes", path, maxPolicyFile)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return policy{}, fmt.Errorf("reading the policy file: %w", err)
	}
	decoder := json.NewDecoder(strings.NewReader(string(data)))
	decoder.DisallowUnknownFields()
	var loaded policy
	if err := decoder.Decode(&loaded); err != nil {
		return policy{}, fmt.Errorf("the policy file %s is not valid: %w", path, err)
	}
	loaded.Thumbprints = normalizeIdentities(loaded.Thumbprints, strings.ToUpper)
	loaded.TeamIDs = normalizeIdentities(loaded.TeamIDs, func(s string) string { return s })
	if loaded.RequirePeerSignature && len(loaded.Thumbprints) == 0 && len(loaded.TeamIDs) == 0 {
		return policy{}, fmt.Errorf("the policy file %s requires a peer signature but names no identity", path)
	}
	return loaded, nil
}

// normalizeIdentities trims, transforms and de-duplicates identities.
func normalizeIdentities(values []string, transform func(string) string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(values))
	for _, value := range values {
		trimmed := transform(strings.TrimSpace(value))
		if trimmed == "" || seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		out = append(out, trimmed)
	}
	return out
}

// recordPath is where an install's record lives.
func recordPath(stateDir string) string { return filepath.Join(stateDir, recordName) }

// loadRecord reads an install's record. No record is not an error: it is a
// fresh machine, or an install made before records existed.
func loadRecord(stateDir string) (installRecord, bool, error) {
	data, err := os.ReadFile(recordPath(stateDir))
	if errors.Is(err, os.ErrNotExist) {
		return installRecord{}, false, nil
	}
	if err != nil {
		return installRecord{}, false, fmt.Errorf("reading %s: %w", recordPath(stateDir), err)
	}
	var record installRecord
	if err := json.Unmarshal(data, &record); err != nil {
		return installRecord{}, false, fmt.Errorf("%s is not a valid install record: %w", recordPath(stateDir), err)
	}
	return record, true, nil
}

// saveRecord writes the record atomically, readable by every account: it names
// who is admitted, which is what the service definition already shows.
func saveRecord(stateDir string, record installRecord) error {
	data, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return err
	}
	path := recordPath(stateDir)
	temp := path + ".tmp"
	if err := os.WriteFile(temp, append(data, '\n'), 0o644); err != nil {
		return fmt.Errorf("writing %s: %w", temp, err)
	}
	if err := os.Rename(temp, path); err != nil {
		_ = os.Remove(temp)
		return fmt.Errorf("replacing %s: %w", path, err)
	}
	return nil
}

// mergePeers widens an install with the peers a previous install admitted. A
// peer is never dropped by a reinstall; removing access is an uninstall.
func mergePeers(install *Install, record installRecord) {
	install.PeerUIDs = unionUint32(install.PeerUIDs, record.PeerUIDs)
	install.PeerGroups = unionUint32(install.PeerGroups, record.PeerGIDs)
	install.PeerAccounts = unionStrings(install.PeerAccounts, record.PeerAccounts)
	install.AdmitInstallGroup = install.AdmitInstallGroup || record.InstallGroup
}

// recordFor is the record an install writes, carrying forward when it was
// first made and which versions it replaced.
func recordFor(install Install, previous installRecord, existed bool, now time.Time) installRecord {
	stamp := now.UTC().Format(time.RFC3339)
	record := installRecord{
		Version:      install.Version,
		Binary:       install.Binary,
		Endpoint:     install.Endpoint,
		PeerUIDs:     append([]uint32(nil), install.PeerUIDs...),
		PeerGIDs:     append([]uint32(nil), install.PeerGroups...),
		PeerAccounts: append([]string(nil), install.PeerAccounts...),
		InstallGroup: install.AdmitInstallGroup,
		Signature:    policyOf(install.PeerSignature),
		InstalledAt:  stamp,
		UpdatedAt:    stamp,
	}
	if existed {
		if previous.InstalledAt != "" {
			record.InstalledAt = previous.InstalledAt
		}
		record.PriorVersions = append([]string(nil), previous.PriorVersions...)
		if previous.Version != "" && previous.Version != install.Version {
			record.PriorVersions = append(record.PriorVersions, previous.Version)
		}
		// Ten is enough history for a support report and keeps the file small.
		if len(record.PriorVersions) > 10 {
			record.PriorVersions = record.PriorVersions[len(record.PriorVersions)-10:]
		}
	}
	return record
}

func unionUint32(a, b []uint32) []uint32 {
	seen := map[uint32]bool{}
	out := make([]uint32, 0, len(a)+len(b))
	for _, list := range [][]uint32{a, b} {
		for _, value := range list {
			if !seen[value] {
				seen[value] = true
				out = append(out, value)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

func unionStrings(a, b []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(a)+len(b))
	for _, list := range [][]string{a, b} {
		for _, value := range list {
			key := strings.ToLower(value)
			if !seen[key] {
				seen[key] = true
				out = append(out, value)
			}
		}
	}
	return out
}
