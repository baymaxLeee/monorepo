package application

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"

	"github.com/example/monorepo/ai-gateway/internal/domain"
)

// Frame a complete event before writing so heartbeats cannot split a JSON value.
func forwardResponses(r io.Reader, w io.Writer) (domain.Usage, bool, error) {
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
