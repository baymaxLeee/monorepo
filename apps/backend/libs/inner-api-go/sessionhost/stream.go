package sessionhost

import (
	"io"
	"mime"
	"net/http"
	"strings"
	"time"
)

const streamHeartbeatInterval = 15 * time.Second

func WriteUpstream(writer http.ResponseWriter, response *http.Response) {
	response.Header.Del("X-Agent-Run-Started-At")
	if response.Body != nil {
		defer response.Body.Close()
	}
	for name, values := range response.Header {
		for _, value := range values {
			writer.Header().Add(name, value)
		}
	}
	writer.WriteHeader(response.StatusCode)
	if response.Body == nil {
		return
	}
	mediaType, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if mediaType == "text/event-stream" || mediaType == "application/x-ndjson" {
		CopyStreaming(writer, response.Body, mediaType, streamHeartbeatInterval)
		return
	}
	_, _ = io.Copy(writer, response.Body)
}

type streamRead struct {
	data     []byte
	err      error
	consumed chan struct{}
}

type flushingWriter struct {
	writer     io.Writer
	controller *http.ResponseController
}

func (w flushingWriter) Write(data []byte) (int, error) {
	n, err := w.writer.Write(data)
	if err == nil {
		err = w.controller.Flush()
	}
	return n, err
}

func CopyStreaming(writer http.ResponseWriter, body io.Reader, mediaType string, heartbeatInterval time.Duration) {
	if mediaType == "application/x-ndjson" {
		// Runtime owns NDJSON framing and heartbeats. An HTTP read can end anywhere in a record.
		_, _ = io.Copy(flushingWriter{writer, http.NewResponseController(writer)}, body)
		return
	}
	reads := make(chan streamRead)
	done := make(chan struct{})
	defer close(done)
	go func() {
		buffer := make([]byte, 32*1024)
		for {
			read, readErr := body.Read(buffer)
			result := streamRead{data: buffer[:read], err: readErr, consumed: make(chan struct{})}
			select {
			case reads <- result:
			case <-done:
				return
			}
			if read > 0 {
				select {
				case <-result.consumed:
				case <-done:
					return
				}
			}
			if readErr != nil {
				return
			}
		}
	}()

	// Preserve up to three trailing bytes so a split CRLF event delimiter is recognized.
	eventTail := ""
	betweenEvents := true
	heartbeat := []byte(": ping\n\n")
	timer := time.NewTimer(heartbeatInterval)
	defer timer.Stop()
	controller := http.NewResponseController(writer)
	for {
		select {
		case result := <-reads:
			if len(result.data) > 0 {
				if _, err := writer.Write(result.data); err != nil {
					close(result.consumed)
					return
				}
				data := result.data
				if len(data) >= 3 {
					eventTail = string(data[len(data)-3:])
				} else {
					eventTail += string(data)
					if len(eventTail) > 3 {
						eventTail = eventTail[len(eventTail)-3:]
					}
				}
				betweenEvents = strings.HasSuffix(eventTail, "\n\n") || strings.HasSuffix(eventTail, "\n\r\n")
				close(result.consumed)
				_ = controller.Flush()
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(heartbeatInterval)
			}
			if result.err != nil {
				return
			}
		case <-timer.C:
			if betweenEvents {
				if _, err := writer.Write(heartbeat); err != nil {
					return
				}
				_ = controller.Flush()
			}
			timer.Reset(heartbeatInterval)
		}
	}
}
