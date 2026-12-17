package application

import "github.com/example/monorepo/inner-api-go/sessionhost"

type Error = sessionhost.Error

func BadRequest(message string) error {
	return &Error{Status: 400, Code: "bad_request", Message: message}
}

func Conflict(code, message string) error {
	return &Error{Status: 409, Code: code, Message: message}
}

func NotFound(message string) error {
	return &Error{Status: 404, Code: "not_found", Message: message}
}
