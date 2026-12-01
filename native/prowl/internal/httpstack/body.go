package httpstack

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"io"
	"mime"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/andybalholm/brotli"
	"golang.org/x/text/encoding/htmlindex"
)

// Body decoding for the rule engine. A rule matches a body's text, so the text
// has to be the one the reference engine (src/main/network/body.ts) would read:
// Content-Encoding layers removed in reverse order, the result judged textual
// by its type and then its bytes, and decoded with its charset. The bytes the
// history keeps are not decoded here — the control plane decodes those for
// reading, the same way it decodes its own proxy's captures.

var (
	textTypes = []*regexp.Regexp{
		regexp.MustCompile(`(?i)^text/`),
		regexp.MustCompile(`(?i)^application/(json|ld\+json|xml|xhtml\+xml|javascript|ecmascript|x-javascript|graphql|x-www-form-urlencoded|yaml|x-yaml|csv|ndjson|x-ndjson|sql|event-stream|problem\+json|merge-patch\+json|json-patch\+json)$`),
		regexp.MustCompile(`(?i)^application/[^;]+\+(json|xml)$`),
		regexp.MustCompile(`(?i)^application/vnd\.[^;]+\+(json|xml)$`),
	}
	binaryTypes  = regexp.MustCompile(`(?i)^(image|audio|video|font)/|^application/(octet-stream|pdf|zip|gzip|x-gzip|x-tar|wasm|protobuf|x-protobuf|grpc|vnd\.ms-|x-7z|x-rar|x-bzip2|x-xz|x-font)`)
	charsetParam = regexp.MustCompile(`(?i);\s*charset\s*=\s*"?([^";\s]+)"?`)
)

// charsetOf is the charset a Content-Type names, lowercased, or "".
func charsetOf(contentType string) string {
	match := charsetParam.FindStringSubmatch(contentType)
	if match == nil {
		return ""
	}
	return strings.ToLower(match[1])
}

func mimeOf(contentType string) string {
	return strings.ToLower(strings.TrimSpace(strings.SplitN(contentType, ";", 2)[0]))
}

// isTextual judges bytes text by their type, and by their content when the type
// does not decide.
func isTextual(contentType string, sample []byte) bool {
	if mime := mimeOf(contentType); mime != "" {
		if binaryTypes.MatchString(mime) {
			return false
		}
		for _, pattern := range textTypes {
			if pattern.MatchString(mime) {
				return true
			}
		}
	}
	if len(sample) == 0 {
		return true
	}
	head := sample
	if len(head) > 4096 {
		head = head[:4096]
	}
	if bytes.IndexByte(head, 0) >= 0 {
		return false
	}
	// The reference decodes the first 4 KiB strictly, so a multi-byte sequence
	// cut at that boundary reads as binary there too.
	return utf8.Valid(head)
}

// textOf decodes bytes with a charset, replacing malformed sequences; an
// unknown label reads as UTF-8.
func textOf(data []byte, charset string) string {
	if charset != "" && charset != "utf-8" && charset != "utf8" {
		if encoding, err := htmlindex.Get(charset); err == nil {
			if decoded, err := encoding.NewDecoder().Bytes(data); err == nil {
				return string(decoded)
			}
		}
	}
	return strings.ToValidUTF8(string(data), "�")
}

// decodeContent removes Content-Encoding layers in reverse order, keeping at
// most limit bytes. ok is false for an encoding it cannot read.
func decodeContent(data []byte, encoding string, limit int) (out []byte, truncated, ok bool) {
	var layers []string
	for _, part := range strings.Split(encoding, ",") {
		if part = strings.ToLower(strings.TrimSpace(part)); part != "" {
			layers = append(layers, part)
		}
	}
	current := data
	for i := len(layers) - 1; i >= 0; i-- {
		var reader io.Reader
		var err error
		switch layers[i] {
		case "gzip", "x-gzip":
			reader, err = gzip.NewReader(bytes.NewReader(current))
		case "deflate":
			reader, err = zlib.NewReader(bytes.NewReader(current))
		case "br":
			reader = brotli.NewReader(bytes.NewReader(current))
		case "identity":
			continue
		default:
			return data, false, false
		}
		if err != nil {
			return data, false, false
		}
		decoded, readErr := io.ReadAll(io.LimitReader(reader, int64(limit)+1))
		if len(decoded) > limit {
			decoded = decoded[:limit]
			truncated = true
		}
		if readErr != nil {
			if len(decoded) == 0 {
				return data, false, false
			}
			// A stream that failed after producing bytes still has a usable
			// prefix; it is marked cut.
			truncated = true
		}
		current = decoded
	}
	return current, truncated, true
}

// BodyText is the text a rule sees for a body: nil when the body is binary, was
// cut while still compressed, or uses an encoding that cannot be read.
func BodyText(raw []byte, contentType, contentEncoding string, truncated bool, limit int) *string {
	if limit < 1 {
		limit = 1
	}
	data := raw
	if len(data) > limit {
		data = data[:limit]
		truncated = true
	}
	encoding := strings.ToLower(strings.TrimSpace(contentEncoding))
	decoded := true
	if encoding != "" && !truncated {
		out, cut, ok := decodeContent(data, encoding, limit)
		if ok {
			data = out
			truncated = truncated || cut
		} else {
			decoded = false
		}
	} else if encoding != "" {
		decoded = false
	}
	if !decoded || !isTextual(contentType, data) {
		return nil
	}
	text := textOf(data, charsetOf(contentType))
	return &text
}

// mediaType is the type of a Content-Type without parameters, for the history.
func mediaType(contentType string) string {
	if contentType == "" {
		return ""
	}
	parsed, _, err := mime.ParseMediaType(contentType)
	if err != nil {
		return mimeOf(contentType)
	}
	return parsed
}
