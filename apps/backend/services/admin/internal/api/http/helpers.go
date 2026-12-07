package httpapi

import (
	"net/http"

	"github.com/example/monorepo/admin/internal/application"
)

const timeLayout = "2006-01-02T15:04:05.999999Z"

func actor(r *http.Request) (application.Actor, error) { return application.ActorFromRequest(r) }

func pointer[T any](value T) *T { return &value }
