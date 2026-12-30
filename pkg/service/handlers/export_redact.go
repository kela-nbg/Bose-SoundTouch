package handlers

import (
	"bytes"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"encoding/xml"
	"html"
	"io"
	"io/fs"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const diagnosticRedaction = "[REDACTED]"

var (
	diagnosticKeySeparators = strings.NewReplacer("-", "", "_", "", ".", "", " ", "", "\t", "")
	diagnosticSecretKey     = regexp.MustCompile(`password|passwd|passphrase|credential|secret|token|apikey|accesskey|privatekey|sharedkey|signingkey|authorization|authentication|authenticate|authheader|authblob|authdata|authmaterial|cookie|clientassertion|oauthcode|authcode|sessionkey|sessionid`)
	diagnosticEncodedChar   = regexp.MustCompile(`(?i)%[0-9a-f]{2}|\\x[0-9a-f]{2}|\\u[0-9a-f]{4}`)
	diagnosticInlineSecret  = regexp.MustCompile(`(?i)(?:^|[^[:alnum:]])(?:bearer|basic|digest|negotiate|ntlm)[[:space:]]+[[:alnum:]+/_=".-]+|` +
		`//[^/[:space:]<>"']+@|[?&#;](?:key|code|sig|signature|login)=[^[:space:]]*|` +
		`\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|-----BEGIN [^-]*PRIVATE KEY-----`)

	diagnosticFieldAssignment = regexp.MustCompile(`(?i)([[:alnum:]_.-]+(?:[ \t]+(?:key|token|secret|password|code|id))?)[ \t"']*[:=]`)
	diagnosticXMLLabel        = regexp.MustCompile(`(?i)<[!?/]?([[:alnum:]_.:-]+)`)

	// Service logs can contain provider errors, proxy body dumps and messages
	// such as "Found account for secret ...", with no key/value delimiter.
	diagnosticLogSecret = regexp.MustCompile(`(?i)\b(?:token|secret|credentials?|pass(?:word|wd|phrase)?|api[-_ ]?key|access[-_ ]?key|authorization|[a-z_-]*cookie)\b|\b(?:body|headers)\s*:`)
	diagnosticLogStart  = regexp.MustCompile(`^(?:\d{4}-\d\d-\d\dT[^ ]+ )?(?:\d{4}/\d\d/\d\d \d\d:\d\d:\d\d |(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d )`)
)

func diagnosticSecretField(name string) bool {
	if strings.ContainsAny(name, "%\\&") {
		name = diagnosticDecode(name)
	}

	name = diagnosticKeySeparators.Replace(strings.ToLower(name))
	switch name {
	case "secrettype", "tokentype", "credentialtype":
		return false
	case "pass", "pwd", "passcode", "auth", "xauth", "boseauth", "proxyauth", "xboseauth", "appkey", "ttsappkey", "clientkey",
		"code", "session", "signature", "sourcesettings":
		return true
	default:
		return diagnosticSecretKey.MatchString(name)
	}
}

// Decode for detection only, leaving unaffected values in their original form.
func diagnosticDecode(s string) string {
	for range 4 {
		decoded := diagnosticEncodedChar.ReplaceAllStringFunc(html.UnescapeString(s), func(escape string) string {
			if escape[0] == '%' {
				char, _ := url.PathUnescape(escape)
				return char
			}

			code, _ := strconv.ParseUint(escape[2:], 16, 16)
			return string(rune(code))
		})
		if decoded == s {
			break
		}

		s = decoded
	}

	return s
}

func diagnosticContainsSecret(s string) bool {
	s = diagnosticDecode(s)
	if diagnosticInlineSecret.MatchString(s) {
		return true
	}

	for _, label := range diagnosticFieldAssignment.FindAllStringSubmatch(s, -1) {
		if diagnosticSecretField(label[1]) {
			return true
		}
	}

	for _, label := range diagnosticXMLLabel.FindAllStringSubmatch(s, -1) {
		_, local, found := strings.Cut(label[1], ":")
		if !found {
			local = label[1]
		}

		if diagnosticSecretField(local) {
			return true
		}
	}

	return false
}

func redactDiagnosticValue(value string) string {
	if diagnosticContainsSecret(value) || strings.Contains(value, "-----BEGIN ") {
		return diagnosticRedaction
	}

	return value
}

// redactDiagnosticEntry gates both names and contents before writing tar
// headers. A malformed structured document never falls back to raw text.
func redactDiagnosticEntry(name string, data []byte) ([]byte, bool) {
	if name == "." || !fs.ValidPath(name) ||
		strings.ContainsRune(name, '\\') || strings.ContainsFunc(name, unicode.IsControl) ||
		diagnosticContainsSecret(name) || !utf8.Valid(data) {
		return nil, false
	}

	lower := strings.TrimSuffix(strings.ToLower(name), ".original")
	switch path.Ext(lower) {
	case ".xml":
		return redactDiagnosticXML(data)
	case ".json":
		return redactDiagnosticJSON(data)
	case ".pem", ".crt":
		var out bytes.Buffer
		for {
			block, rest := pem.Decode(data)
			if block == nil {
				break
			}
			data = rest
			if block.Type != "CERTIFICATE" || len(block.Headers) != 0 {
				continue
			}

			if _, err := x509.ParseCertificate(block.Bytes); err == nil {
				_ = pem.Encode(&out, block)
			}
		}

		return out.Bytes(), out.Len() != 0
	}

	return redactDiagnosticText(data, name == "logs/service.txt" || path.Base(name) == "logread.txt")
}

func redactDiagnosticText(data []byte, logStream bool) ([]byte, bool) {
	if strings.ContainsFunc(string(data), func(r rune) bool {
		return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t'
	}) {
		return nil, false
	}

	var out strings.Builder
	redacting := logStream
	for _, line := range strings.SplitAfter(string(data), "\n") {
		if diagnosticContainsSecret(line) || diagnosticLogSecret.MatchString(diagnosticDecode(line)) ||
			strings.Contains(line, "-----BEGIN ") {
			if !redacting {
				out.WriteString(diagnosticRedaction + "\n")
			}
			redacting = true
			continue
		}

		// A continuation may carry an unlabeled credential. Resume at the
		// next independently framed log message.
		if redacting && !diagnosticLogStart.MatchString(line) {
			continue
		}

		redacting = false
		out.WriteString(line)
	}

	return []byte(out.String()), true
}

func redactDiagnosticJSON(data []byte) ([]byte, bool) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()

	var value, trailing any
	if decoder.Decode(&value) != nil || decoder.Decode(&trailing) != io.EOF {
		return nil, false
	}

	out, err := json.MarshalIndent(redactDiagnosticJSONValue(value), "", "  ")

	return out, err == nil
}

func diagnosticLabelField(name string) bool {
	switch strings.ToLower(name) {
	case "name", "key", "field", "label", "type", "id":
		return true
	default:
		return false
	}
}

func redactDiagnosticJSONValue(value any) any {
	switch v := value.(type) {
	case map[string]any:
		hasValue, hasSecretLabel := false, false
		for k, child := range v {
			hasValue = hasValue || strings.EqualFold(k, "value")
			if label, ok := child.(string); ok && diagnosticLabelField(k) && diagnosticSecretField(label) {
				hasSecretLabel = true
			}
		}

		for k, child := range v {
			switch {
			case diagnosticContainsSecret(k):
				delete(v, k)
			case diagnosticSecretField(k), hasValue && hasSecretLabel && !diagnosticLabelField(k) && !diagnosticHandleField(k):
				v[k] = diagnosticRedaction
			default:
				v[k] = redactDiagnosticJSONValue(child)
			}
		}
	case []any:
		for i, child := range v {
			v[i] = redactDiagnosticJSONValue(child)
		}
	case string:
		return redactDiagnosticValue(v)
	}

	return value
}

// RawToken preserves XML prefixes. The stack checks matching tags even in
// redacted subtrees. Comments and processing instructions can carry opaque data.
func redactDiagnosticXML(data []byte) ([]byte, bool) {
	var out bytes.Buffer
	decoder := xml.NewDecoder(bytes.NewReader(data))
	writer := diagnosticXMLWriter{encoder: xml.NewEncoder(&out)}

	for {
		token, err := decoder.RawToken()
		if err == io.EOF {
			break
		}

		if err != nil || !writer.writeToken(token) {
			return nil, false
		}
	}

	if !writer.rootSeen || len(writer.names) != 0 || writer.encoder.Flush() != nil {
		return nil, false
	}

	return out.Bytes(), true
}

type diagnosticXMLWriter struct {
	encoder  *xml.Encoder
	names    []xml.Name
	content  strings.Builder
	rootSeen bool
	hiddenAt int
}

func (w *diagnosticXMLWriter) writeToken(token xml.Token) bool {
	switch t := token.(type) {
	case xml.CharData:
		if len(w.names) == 0 {
			return len(bytes.TrimSpace(t)) == 0
		}

		if w.hiddenAt == 0 {
			_, _ = w.content.Write(t)
		}

		return true
	case xml.StartElement:
		return w.flushContent() && w.startElement(t)
	case xml.EndElement:
		return w.flushContent() && w.endElement(t)
	default:
		return true
	}
}

func (w *diagnosticXMLWriter) flushContent() bool {
	if w.content.Len() == 0 {
		return true
	}

	text := redactDiagnosticValue(w.content.String())
	w.content.Reset()
	if diagnosticXMLCredentialContainer(w.names[len(w.names)-1].Local) && strings.TrimSpace(text) != "" {
		text = diagnosticRedaction
	}

	return w.encoder.EncodeToken(xml.CharData(text)) == nil
}

func (w *diagnosticXMLWriter) startElement(t xml.StartElement) bool {
	if len(w.names) == 0 {
		if w.rootSeen {
			return false
		}

		w.rootSeen = true
	}

	w.names = append(w.names, t.Name)
	if w.hiddenAt != 0 {
		return true
	}

	inCredentials := len(w.names) > 1 && diagnosticXMLCredentialContainer(w.names[len(w.names)-2].Local)
	start, secret := redactDiagnosticXMLStart(t, inCredentials)
	if w.encoder.EncodeToken(start) != nil {
		return false
	}

	if secret {
		w.hiddenAt = len(w.names)
		return w.encoder.EncodeToken(xml.CharData(diagnosticRedaction)) == nil
	}

	return true
}

func (w *diagnosticXMLWriter) endElement(t xml.EndElement) bool {
	depth := len(w.names)
	if depth == 0 || w.names[depth-1] != t.Name {
		return false
	}

	w.names = w.names[:depth-1]
	if w.hiddenAt != 0 && depth != w.hiddenAt {
		return true
	}

	w.hiddenAt = 0
	t.Name = diagnosticXMLName(t.Name)

	return w.encoder.EncodeToken(t) == nil
}

func diagnosticXMLCredentialContainer(name string) bool {
	return strings.EqualFold(name, "credentials") || strings.EqualFold(name, "oauthcredentials")
}

func diagnosticHandleField(name string) bool {
	switch strings.ToLower(name) {
	case "user", "username", "handle", "account", "serial", "serialnumber":
		return true
	default:
		return false
	}
}

func redactDiagnosticXMLStart(start xml.StartElement, inCredentials bool) (xml.StartElement, bool) {
	secret := diagnosticSecretField(start.Name.Local)
	container := diagnosticXMLCredentialContainer(start.Name.Local)
	if container {
		// These known containers keep their source metadata and user handles.
		secret = false
	} else if inCredentials {
		secret = !diagnosticHandleField(start.Name.Local) && !strings.EqualFold(start.Name.Local, "version")
	}

	switch strings.ToLower(start.Name.Local) {
	case "entry", "parameter", "param", "field", "option", "property", "setting":
		hasLabel := false
		for _, attr := range start.Attr {
			if diagnosticLabelField(attr.Name.Local) && attr.Value != "" {
				hasLabel = true
				secret = secret || diagnosticSecretField(attr.Value)
			}
		}

		secret = secret || !hasLabel
	}

	for i := range start.Attr {
		attr := &start.Attr[i]
		attr.Value = redactDiagnosticXMLAttr(*attr, secret, container)
		attr.Name = diagnosticXMLName(attr.Name)
	}

	start.Name = diagnosticXMLName(start.Name)

	return start, secret
}

func redactDiagnosticXMLAttr(attr xml.Attr, secret, container bool) string {
	field := strings.ToLower(attr.Name.Local)
	if field == "xmlns" || attr.Name.Space == "xmlns" {
		return redactDiagnosticValue(attr.Value)
	}

	if diagnosticSecretField(field) || secret && !diagnosticLabelField(field) && !diagnosticHandleField(field) {
		return diagnosticRedaction
	}

	if container && !diagnosticHandleField(field) {
		switch field {
		case "source", "displayname", "version":
		default:
			return diagnosticRedaction
		}
	}

	return redactDiagnosticValue(attr.Value)
}

func diagnosticXMLName(name xml.Name) xml.Name {
	if name.Space != "" {
		return xml.Name{Local: name.Space + ":" + name.Local}
	}
	return name
}
