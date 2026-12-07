package main

import (
	"encoding/json"
	"os"

	"github.com/example/monorepo/ai-gateway/internal/api/openapi"
)

func main() {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(openapi.Document()); err != nil {
		panic(err)
	}
}
