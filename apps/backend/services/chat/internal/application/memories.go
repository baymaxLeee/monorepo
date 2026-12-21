package application

import (
	"context"
	"strings"
	"unicode"

	"github.com/example/monorepo/inner-api-go/sessionhost"
)

// Content is opaque to Chat. The host owns the indexed document format.
type MemoryDocument struct {
	Slot    string `json:"slot"`
	Version string `json:"version"`
	Content string `json:"content"`
}

type MemoryRepository interface {
	RecallMemory(context.Context, AuthContext) (*sessionhost.MemoryContext, error)
	ListMemoryDocuments(context.Context, AuthContext) ([]MemoryDocument, error)
	ReadMemoryDocument(context.Context, AuthContext, string) (*MemoryDocument, error)
	WriteMemoryDocument(context.Context, AuthContext, MemoryDocument) (string, error)
	DeleteMemoryDocument(context.Context, AuthContext, string) (bool, error)
}

func (service *Service) ListMemoryDocuments(ctx context.Context, scope AuthContext) ([]MemoryDocument, error) {
	return service.repository.ListMemoryDocuments(ctx, scope)
}

func (service *Service) DeleteMemoryDocument(ctx context.Context, scope AuthContext, version string) (bool, error) {
	return service.repository.DeleteMemoryDocument(ctx, scope, version)
}

func validSlot(slot string) bool {
	return slot != "" && len(slot) <= 128 && strings.TrimSpace(slot) == slot && strings.IndexFunc(slot, func(r rune) bool { return unicode.IsControl(r) || r == '\u2028' || r == '\u2029' }) < 0
}

func (service *Service) ReadSessionMemory(ctx context.Context, sessionID, slot string) (*MemoryDocument, error) {
	if sessionID == "" || !validSlot(slot) {
		return nil, BadRequest("invalid memory scope")
	}
	scope, err := service.renewSessionOwner(ctx, sessionID)
	if err != nil {
		return nil, err
	}
	return service.repository.ReadMemoryDocument(ctx, scope, slot)
}

// An empty result means the version changed. The caller must reread before editing.
func (service *Service) WriteSessionMemory(ctx context.Context, sessionID string, document MemoryDocument) (string, error) {
	if sessionID == "" || !validSlot(document.Slot) || (document.Content == "" && document.Version == "") || len(document.Content) > 65536 || strings.ContainsRune(document.Content, 0) {
		return "", BadRequest("invalid memory document")
	}
	scope, err := service.renewSessionOwner(ctx, sessionID)
	if err != nil {
		return "", err
	}
	return service.repository.WriteMemoryDocument(ctx, scope, document)
}
