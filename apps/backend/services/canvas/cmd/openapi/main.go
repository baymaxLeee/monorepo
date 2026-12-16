package main

import (
	"encoding/json"
	"os"

	"github.com/example/monorepo/canvas/internal/api/openapi"
)

func main() {
	encoder := json.NewEncoder(os.Stdout)
	encoder.SetIndent("", "  ")
	document, err := os.ReadFile("../../../../schemas/openapi/runtime-server.json")
	if err != nil {
		panic(err)
	}
	spec := openapi.Spec()
	if err := openapi.AddAssistant(spec, document); err != nil {
		panic(err)
	}
	if err := encoder.Encode(spec); err != nil {
		panic(err)
	}
}
