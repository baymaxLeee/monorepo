package application

import (
	"context"
	"testing"
	"time"
)

type userDirectoryStub struct {
	users []User
	err   error
}

func (stub userDirectoryStub) ListUsers(context.Context) ([]User, error) {
	return stub.users, stub.err
}

func TestUserDirectoryProjectsOnlyOperatorSafeIdentity(t *testing.T) {
	created := time.Date(2026, time.December, 7, 9, 30, 0, 0, time.FixedZone("CST", 8*60*60))
	service := NewUserDirectoryService(userDirectoryStub{users: []User{{
		ID: "user-1", Account: "alice", Email: "alice@example.com", DisplayName: "Alice", Phone: "secret", CreatedAt: created,
	}}})

	users, err := service.List(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(users) != 1 || users[0].ID != "user-1" || users[0].CreatedAt != "2026-12-07T01:30:00Z" {
		t.Fatalf("unexpected platform users: %#v", users)
	}
}
