package main

import (
	"slices"
	"testing"
)

func TestServiceEnvironmentCarriesTheExtendedConnectSetting(t *testing.T) {
	cases := []struct {
		in, want []string
	}{
		{nil, []string{"GODEBUG=http2xconnect=1"}},
		{[]string{"TZ=UTC"}, []string{"TZ=UTC", "GODEBUG=http2xconnect=1"}},
		{[]string{"GODEBUG=madvdontneed=1"}, []string{"GODEBUG=madvdontneed=1,http2xconnect=1"}},
		{[]string{"GODEBUG=http2xconnect=1", "A=b"}, []string{"GODEBUG=http2xconnect=1", "A=b"}},
	}
	for _, c := range cases {
		if got := serviceEnvironment(c.in); !slices.Equal(got, c.want) {
			t.Errorf("serviceEnvironment(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
