package control

import "testing"

func TestAuthorityOfReadsTheFirstAuthority(t *testing.T) {
	output := "Executable=/Applications/X.app/Contents/MacOS/X\nIdentifier=com.example.x\nAuthority=Developer ID Application: Example Inc (ABCDE12345)\nAuthority=Developer ID Certification Authority\nAuthority=Apple Root CA\nTeamIdentifier=ABCDE12345\n"
	if got := authorityOf(output); got != "Developer ID Application: Example Inc (ABCDE12345)" {
		t.Fatalf("authorityOf = %q", got)
	}
	if got := authorityOf("Identifier=x\nSignature=adhoc\n"); got != "" {
		t.Fatalf("an ad-hoc signature has authority %q", got)
	}
}

func TestSignerNameOfASystemBinary(t *testing.T) {
	if got := SignerName("/bin/ls"); got == "" {
		t.Fatal("/bin/ls has no signer")
	} else {
		t.Logf("/bin/ls is signed by %q", got)
	}
}
