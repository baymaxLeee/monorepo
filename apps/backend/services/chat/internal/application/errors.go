package application

import (
	"net/http"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

type Error = sessionhost.Error
type RuntimeResponseError = sessionhost.RuntimeResponseError

func BadRequest(message string) error {
	return &Error{Status: http.StatusBadRequest, Code: "bad_request", Message: message}
}

func Conflict(code, message string) error {
	return &Error{Status: http.StatusConflict, Code: code, Message: message}
}

func NotFound(message string) error {
	return &Error{Status: http.StatusNotFound, Code: "not_found", Message: message}
}
