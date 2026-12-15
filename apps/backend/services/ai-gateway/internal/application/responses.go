package application

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"

	"github.com/example/monorepo/ai-gateway/internal/domain"
)

// First model output can precede the first visible assistant text.
func responseOutput(kind string, event object) (output, text bool) {
	nonempty := func(value any) bool {
		s, _ := value.(string)
		return s != ""
	}
	switch kind {
	case "response.output_text.delta", "response.output_text.done":
		present := nonempty(event["delta"]) || nonempty(event["text"])
		return present, present
	case "response.reasoning_text.delta", "response.reasoning_summary_text.delta":
		return nonempty(event["delta"]), false
	case "response.reasoning_text.done", "response.reasoning_summary_text.done":
		return nonempty(event["text"]), false
	case "response.output_item.added", "response.output_item.done":
		item, _ := event["item"].(object)
		switch item["type"] {
		case "function_call", "custom_tool_call":
			return true, false
		case "message", "reasoning":
			for _, field := range []string{"content", "summary"} {
				parts, _ := item[field].([]any)
				for _, raw := range parts {
					part, _ := raw.(object)
					if nonempty(part["text"]) {
						return true, item["type"] == "message" && part["type"] == "output_text"
					}
				}
			}
		}
	}
	return false, false
}

// Frame a complete event before writing so heartbeats cannot split a JSON value.
func forwardResponses(r io.Reader, w io.Writer, firstOutput, firstText func()) (domain.Usage, bool, error) {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(nil, ModelEventMaxBytes)
	var data []byte
	var usage domain.Usage
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) > 0 {
			if payload, ok := bytes.CutPrefix(line, []byte("data:")); ok {
				if len(data)+len(payload)+1 > ModelEventMaxBytes {
					return usage, false, io.ErrShortBuffer
				}
				data = append(data, payload...)
				data = append(data, '\n')
			}
			continue
		}
		if len(data) == 0 {
			continue
		}
		var event object
		if json.Unmarshal(data, &event) != nil {
			return usage, false, io.ErrUnexpectedEOF
		}
		kind, _ := event["type"].(string)
		done := kind == "response.completed" || kind == "response.incomplete"
		if kind == "" || kind == "error" || kind == "response.failed" {
			return usage, false, io.ErrUnexpectedEOF
		}
		exact := false
		if response, ok := event["response"].(object); ok {
			if done {
				usage, exact = parseUsage(data)
			}
			for k := range response {
				switch k {
				case "id", "created_at", "model", "status", "usage", "incomplete_details":
				default:
					delete(response, k)
				}
			}
		} else if done {
			return usage, false, io.ErrUnexpectedEOF
		}
		delete(event, "error")
		if item, ok := event["item"].(object); ok {
			switch item["type"] {
			case "function_call", "custom_tool_call", "message", "reasoning":
			default:
				return usage, false, io.ErrUnexpectedEOF
			}
			delete(item, "encrypted_content")
		}
		clean, err := json.Marshal(event)
		if err != nil || len(clean) > ModelEventMaxBytes {
			return usage, exact, io.ErrShortBuffer
		}
		if firstOutput != nil || firstText != nil {
			output, text := responseOutput(kind, event)
			if output && firstOutput != nil {
				firstOutput()
				firstOutput = nil
			}
			if text && firstText != nil {
				firstText()
				firstText = nil
			}
		}
		if _, err = w.Write(append(append([]byte("data: "), clean...), '\n', '\n')); err != nil {
			return usage, exact, err
		}
		if done {
			return usage, exact, nil
		}
		data = data[:0]
	}
	if err := scanner.Err(); err != nil {
		return usage, false, err
	}
	return usage, false, io.ErrUnexpectedEOF
}
