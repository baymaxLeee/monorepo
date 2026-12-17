package middleware

import (
	"encoding/json"

	"github.com/gin-gonic/gin"
)

func abortProblem(c *gin.Context, status int, title, detail string) {
	c.Abort()
	w := c.Writer
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type":   "about:blank",
		"title":  title,
		"detail": detail,
		"status": status,
	})
}
